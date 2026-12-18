// Deployment control plane (v3 §3): the project's managed deployment + the async action commands.
//
//   GET  /projects/:id/deployment           -> DeploymentDto | 404 when the project has none
//   POST /projects/:id/deployment/actions   -> the queued DeploymentOperationDto (owner or admin)
//
// The api never talks to Docker (§7): an action only records the intent, writes the operation row,
// audits it and hands a DeploymentJob to platform-deployer over QUEUE_DEPLOY. The deployer owns the
// container lifecycle, observed_state/health/container_* and the terminal operation states.
//
// Guards (frozen taskbook §3):
// - 409 while another operation of the same deployment is queued/running, UNLESS the request repeats
//   an idempotency key that already owns an operation (then that operation is returned unchanged).
// - 409 when the action needs a release and neither the body, the deployment, nor the project
//   supplies a deployable one (a release without a built artifact is not deployable).
import { type DeploymentAction, type DeploymentOperationDto, deploymentActionRequest } from "@nexbuild/platform-shared";
import type { ProjectRow, ReleaseRow, UserRow } from "@nexbuild/platform-shared/schema";
import type { FastifyBaseLogger, FastifyPluginAsync, FastifyRequest } from "fastify";
import type { AppDeps } from "../deps.ts";
import { writeAudit } from "../lib/audit.ts";
import { parseWith, requireUser } from "../lib/auth.ts";
import { deploymentDto, deploymentOperationDto } from "../lib/dto.ts";
import { ApiError } from "../lib/errors.ts";
import { idempotencyPreHandler } from "../lib/idempotency.ts";
import { uuidv7 } from "../lib/ids.ts";
import { parseUuidParam } from "../lib/query.ts";
import type { DeploymentWithProject } from "../repos/types.ts";
import { loadOwnedProject } from "./projects.ts";

/** Actions that cannot run without a deployable release. */
const RELEASE_REQUIRED_ACTIONS: ReadonlySet<DeploymentAction> = new Set(["deploy", "redeploy", "start", "restart"]);
/** Actions that (re)pin the deployment to a release. */
const RELEASE_PINNING_ACTIONS: ReadonlySet<DeploymentAction> = new Set(["deploy", "redeploy"]);

/**
 * Action -> desired_state. `restart`/`backup` are pure commands: they must not flip the intent, so
 * they map to null and leave nb_deployments.desired_state untouched.
 */
export function desiredStateForAction(action: DeploymentAction): "online" | "offline" | "deleted" | null {
	switch (action) {
		case "deploy":
		case "redeploy":
		case "start":
			return "online";
		case "stop":
			return "offline";
		case "remove":
			return "deleted";
		case "restart":
		case "backup":
			return null;
	}
}

/** Actions that may create the deployment row when a published project has none yet. */
const CREATING_ACTIONS: ReadonlySet<DeploymentAction> = new Set(["deploy", "redeploy", "start"]);

export interface DeploymentActionOutcome {
	operation: DeploymentOperationDto;
	/** true when the idempotency key already owned an operation and nothing new was enqueued. */
	replayed: boolean;
}

/**
 * Shared command implementation for the owner route and the admin bypass. `view` is the project's
 * deployment row, or null when a published project does not have one yet (first deploy).
 * Order of operations:
 *   repeat-key lookup -> in-flight guard -> release resolution -> row materialization ->
 *   desired_state write -> operation row -> QUEUE_DEPLOY job -> audit.
 * The release is validated BEFORE the deployment row is created, so a rejected command never leaves
 * a half-configured deployment behind.
 */
export async function runDeploymentAction(
	deps: AppDeps,
	view: DeploymentWithProject | null,
	project: ProjectRow,
	input: {
		action: DeploymentAction;
		releaseId?: string;
		purgeVolume?: boolean;
		idempotencyKey: string | null;
		actor: UserRow;
		byAdmin: boolean;
	},
	log: FastifyBaseLogger,
): Promise<DeploymentActionOutcome> {
	const { action } = input;
	let current = view;

	// 1. Same idempotency key = the same command: return its operation instead of queueing a second
	//    job (this is also the documented carve-out from the in-flight 409 below).
	if (current !== null && input.idempotencyKey !== null) {
		const existing = await deps.repos.deploymentOperations.findByIdempotencyKey(
			current.deployment.id,
			input.idempotencyKey,
		);
		if (existing !== undefined) {
			return {
				operation: deploymentOperationDto(existing, input.actor.username),
				replayed: true,
			};
		}
	}

	// 2. One command per deployment at a time (the container is a single mutable resource).
	if (current !== null) {
		const inflight = await deps.repos.deploymentOperations.findInflightByDeploymentId(current.deployment.id);
		if (inflight !== undefined) {
			throw ApiError.conflict(
				`another deployment operation is already ${inflight.state} for this deployment ` +
					`(action=${inflight.action}, id=${inflight.id}); wait for it to finish`,
				{ operationId: inflight.id, operation: inflight.action, state: inflight.state },
			);
		}
	}

	// 3. Resolve the release the command runs against.
	let release: ReleaseRow | null = null;
	if (input.releaseId !== undefined) {
		const found = await deps.repos.releases.findWithProject(parseUuidParam(input.releaseId, "release id"));
		if (found === undefined || found.release.projectId !== project.id) {
			throw ApiError.notFound("release not found for this project");
		}
		if (found.release.artifactPath === null) {
			throw ApiError.conflict(
				`release ${found.release.version} has no built artifact yet (state=${found.release.state})`,
			);
		}
		release = found.release;
	} else {
		const pinnedId = current?.deployment.activeReleaseId ?? project.activeReleaseId;
		if (pinnedId !== null) {
			release = (await deps.repos.releases.findWithProject(pinnedId))?.release ?? null;
		}
		if (release === null && RELEASE_REQUIRED_ACTIONS.has(action)) {
			throw ApiError.conflict(
				`no release is available to ${action}: the project has no active deployment release and none was supplied`,
			);
		}
		if (release !== null && release.artifactPath === null && RELEASE_REQUIRED_ACTIONS.has(action)) {
			throw ApiError.conflict(
				`release ${release.version} has no built artifact yet (state=${release.state}); publish first`,
			);
		}
	}
	if (release === null && RELEASE_REQUIRED_ACTIONS.has(action)) {
		throw ApiError.conflict(`no release is available to ${action}; publish the project first`);
	}
	// 3b. Online actions must also hold at the RELEASE layer: /apps/{slug} serves only the project's
	// active release, and the reconciler's route safety net flips desired=online back to offline when
	// the project has no active release — silently undoing this command ~30s later ("点了上线没效果").
	// Re-activate the target release first (same transaction as rollback) so both layers agree.
	if (release !== null && desiredStateForAction(action) === "online" && project.activeReleaseId !== release.id) {
		const activated = await deps.repos.releases.rollbackTo(release.id);
		if (!activated.ok) {
			throw ApiError.conflict(
				activated.reason === "not_found"
					? "release not found"
					: `release ${release.version} (state=${release.state}) cannot be activated; ` +
							`only superseded/offline releases with a built artifact can go online`,
			);
		}
		log.info({ releaseId: release.id, action }, "release re-activated to satisfy deployment online action");
	}
	const releaseId = release?.id ?? current?.deployment.activeReleaseId ?? null;

	// 4. First deploy of a published project: materialize the row now that the command is valid.
	//    ensureForProject is idempotent, so racing the worker publish path is safe.
	if (current === null) {
		if (!CREATING_ACTIONS.has(action)) {
			throw ApiError.notFound("project has no deployment");
		}
		await deps.repos.deployments.ensureForProject({
			id: uuidv7(),
			projectId: project.id,
			desiredState: "offline",
			activeReleaseId: releaseId,
		});
		const created = await deps.repos.deployments.findByProjectId(project.id);
		if (created === undefined) throw ApiError.internal("failed to create the deployment row");
		current = created;
	}
	const deployment = current.deployment;

	// 5. Control-plane intent. Only written when it actually changes (avoids a needless row_version
	//    bump, which the deployer treats as a concurrent edit).
	const desiredState = desiredStateForAction(action);
	const pinRelease =
		RELEASE_PINNING_ACTIONS.has(action) && release !== null && release.id !== deployment.activeReleaseId;
	const desiredChanged = desiredState !== null && desiredState !== deployment.desiredState;
	if (desiredChanged || pinRelease) {
		const updated = await deps.repos.deployments.setDesiredState(deployment.id, {
			desiredState: desiredState ?? deployment.desiredState,
			...(pinRelease ? { activeReleaseId: releaseId } : {}),
		});
		if (updated === undefined) throw ApiError.notFound("deployment not found");
	}

	// 6. Operation row (queued) -> job -> audit.
	const operation = await deps.repos.deploymentOperations.create({
		id: uuidv7(),
		deploymentId: deployment.id,
		projectId: project.id,
		releaseId,
		action,
		idempotencyKey: input.idempotencyKey,
		requestedBy: input.actor.id,
		payload: {
			byAdmin: input.byAdmin,
			...(input.purgeVolume !== undefined ? { purgeVolume: input.purgeVolume } : {}),
		},
	});
	try {
		await deps.queues.addDeployment({
			deploymentId: deployment.id,
			projectId: project.id,
			releaseId,
			action,
			operationId: operation.id,
		});
	} catch (error) {
		log.error(
			{ err: error, deploymentId: deployment.id, operationId: operation.id },
			"failed to enqueue deployment job",
		);
		// Do not leave a queued operation behind: it would block every later command.
		await deps.repos.deploymentOperations.markFailed(operation.id, "failed to enqueue the deployment job; retry");
		throw ApiError.upstream("failed to enqueue the deployment job; retry");
	}
	await writeAudit(deps.repos.audits, {
		actorId: input.actor.id,
		action: `deployment.${action}`,
		resourceType: "deployment",
		resourceId: deployment.id,
		payload: {
			projectId: project.id,
			releaseId,
			operationId: operation.id,
			byAdmin: input.byAdmin,
			...(input.purgeVolume !== undefined ? { purgeVolume: input.purgeVolume } : {}),
		},
	});
	return { operation: deploymentOperationDto(operation, input.actor.username), replayed: false };
}

export function deploymentRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/projects/:id/deployment", async (request: FastifyRequest) => {
			const project = await loadOwnedProject(deps, request);
			const view = await deps.repos.deployments.findByProjectId(project.id);
			if (view === undefined) throw ApiError.notFound("project has no deployment");
			return deploymentDto(view);
		});

		app.post(
			"/projects/:id/deployment/actions",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				const user = requireUser(request);
				const project = await loadOwnedProject(deps, request);
				const body = parseWith(deploymentActionRequest, request.body ?? {});
				// 409 (not 400): an archived project is a state conflict, matching the release routes.
				if (project.status === "archived") throw ApiError.conflict("project is archived");
				// A project may not have a deployment row yet; runDeploymentAction creates it on a
				// first deploy AFTER the release check, so a rejected command leaves nothing behind.
				const view = (await deps.repos.deployments.findByProjectId(project.id)) ?? null;
				const outcome = await runDeploymentAction(
					deps,
					view,
					project,
					{
						action: body.action,
						releaseId: body.releaseId,
						purgeVolume: body.purgeVolume,
						idempotencyKey: request.idempotency?.claim.key ?? null,
						actor: user,
						byAdmin: user.role === "admin",
					},
					request.log,
				);
				return reply.code(outcome.replayed ? 200 : 202).send(outcome.operation);
			},
		);
	};
}
