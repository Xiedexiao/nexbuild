// /releases routes: create (enqueue publish), list per project, get, rollback, offline,
// restart-runtime (F7). The worker owns building/active transitions for fresh publishes;
// rollback/offline are transactional api-side switches (repos.releases.rollbackTo/takeOffline)
// with audit + timeline events. Frozen semantics:
// - create: no active turn (409), version defaults to r{release_seq}, state=building,
//   QUEUE_PUBLISH jobId=releaseId, event release.started, visibility snapshotted (F4).
// - rollback: target must be superseded|offline WITH an artifact_path; states swap and the
//   project repoints to the target.
// - offline: only the active release; project.status stays, active_release_id clears.
// - restart-runtime: active node release only; enqueues a worker command (QUEUE_PUBLISH,
//   name "release-action"), the worker owns runtime_state/pid and the release.runtime.* events.
// - rollback/offline ALSO drive the deployment control plane in RUNTIME_MODE=docker (v3 bridge:
//   nb_deployments.desired_state + a QUEUE_DEPLOY job), best-effort after the bookkeeping commit;
//   see lib/release-deployment-bridge.ts. RUNTIME_MODE=process keeps the v2 behaviour exactly.
import { createReleaseRequest, type ReleaseDto, updateVisibilityRequest } from "@nexbuild/platform-shared";
import type { ProjectRow, UserRow } from "@nexbuild/platform-shared/schema";
import type { FastifyBaseLogger, FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { invalidateAppSlugCache } from "../apps/serve.ts";
import type { AppDeps } from "../deps.ts";
import { writeAudit } from "../lib/audit.ts";
import { assertProjectAccess, parseWith, requireUser } from "../lib/auth.ts";
import { notifyDesktopAppsChanged } from "../lib/desktop-webhook.ts";
import { releaseDto } from "../lib/dto.ts";
import { ApiError } from "../lib/errors.ts";
import { appendEvents } from "../lib/events.ts";
import { idempotencyPreHandler } from "../lib/idempotency.ts";
import { parseUuidParam } from "../lib/query.ts";
import { bridgeReleaseOffline, bridgeReleaseOnline } from "../lib/release-deployment-bridge.ts";
import type { ReleaseWithProject } from "../repos/types.ts";
import { loadOwnedProject } from "./projects.ts";

/**
 * POST /projects/:id/releases body. The frozen createReleaseRequest predates F4, so the release
 * visibility snapshot is composed from the frozen updateVisibilityRequest shape (contract request
 * L2-CR2). Without an explicit value the release inherits the project's current visibility.
 */
const publishReleaseRequest = createReleaseRequest
	.merge(updateVisibilityRequest.partial())
	.extend({ snapshotId: z.string().uuid().nullish() });

function loadReleaseOr404(
	found: ReleaseWithProject | undefined,
	user: { id: string; role: string },
): ReleaseWithProject {
	if (found === undefined) throw ApiError.notFound("release not found");
	// Frozen contract: data-level access violations answer 404, never 403.
	if (user.role !== "admin" && found.projectOwnerId !== user.id) throw ApiError.notFound("release not found");
	return found;
}

async function loadOwnedRelease(deps: AppDeps, request: FastifyRequest): Promise<ReleaseWithProject> {
	const user = requireUser(request);
	const params = request.params as Record<string, string>;
	const releaseId = parseUuidParam(params.id ?? "", "release id");
	const found = await deps.repos.releases.findWithProject(releaseId);
	return loadReleaseOr404(found, user);
}

/**
 * F7: enqueue a runtime restart for a release. Shared by the owner route and the admin bypass.
 * The api never touches the runtime directly: the worker owns ports, pids and health probes, so
 * this only validates the release is a live node artifact and hands the command over.
 */
export async function restartReleaseRuntime(
	deps: AppDeps,
	found: ReleaseWithProject,
	actor: UserRow,
	log: FastifyBaseLogger,
): Promise<ReleaseDto> {
	const release = found.release;
	if (release.artifactKind !== "node") {
		throw ApiError.conflict(
			`only node artifacts have a supervised runtime (artifact kind=${release.artifactKind ?? "null"})`,
		);
	}
	if (release.state !== "active") {
		throw ApiError.conflict(`only the active release has a runtime to restart (state=${release.state})`);
	}
	try {
		await deps.queues.addReleaseAction({
			releaseId: release.id,
			projectId: release.projectId,
			action: "restart-runtime",
		});
	} catch (error) {
		log.error({ err: error, releaseId: release.id }, "failed to enqueue runtime restart");
		throw ApiError.upstream("failed to enqueue the runtime restart command; retry");
	}
	await writeAudit(deps.repos.audits, {
		actorId: actor.id,
		action: "release.restart_runtime",
		resourceType: "release",
		resourceId: release.id,
		payload: {
			projectId: release.projectId,
			version: release.version,
			runtimePort: release.runtimePort,
			byAdmin: actor.role === "admin",
		},
	});
	return releaseDto(
		release,
		{ name: found.projectName, slug: found.projectSlug },
		found.createdByUsername ?? release.createdBy,
	);
}

export function releaseRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.post(
			"/projects/:id/releases",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				const user = requireUser(request);
				const project: ProjectRow = await loadOwnedProject(deps, request);
				if (project.status === "archived") throw ApiError.conflict("project is archived");
				const body = parseWith(publishReleaseRequest, request.body ?? {});

				// 发布来源：默认实时工作区；指定 snapshotId 时从该代码快照解包构建（发布任意历史版本）。
				let sourceSnapshotId: string | null = null;
				if (body.snapshotId !== undefined && body.snapshotId !== null) {
					const snapshot = await deps.repos.codeSnapshots.findById(body.snapshotId);
					if (snapshot === undefined || snapshot.projectId !== project.id) {
						throw ApiError.notFound("snapshot not found for this project");
					}
					sourceSnapshotId = snapshot.id;
				}

				const conversation = await deps.repos.conversations.findByProjectId(project.id);
				if (conversation !== undefined) {
					const busy = await deps.repos.turns.findActiveByConversation(conversation.id);
					if (busy !== undefined) {
						throw ApiError.conflict(`cannot publish while a generation turn is active (${busy.state})`, {
							turnId: busy.id,
						});
					}
				}

				const created = await deps.repos.releases.createNextVersion({
					projectId: project.id,
					version: body.version,
					// F4: the release snapshots visibility at publish time (explicit body wins).
					visibility: body.visibility ?? (project.visibility === "public" ? "public" : "private"),
					notes: body.notes ?? null,
					createdBy: user.id,
					sourceSnapshotId,
				});
				if (!created.ok) {
					throw ApiError.conflict(`version ${created.version} already exists for this project`);
				}

				if (conversation !== undefined) {
					await appendEvents(deps, conversation.id, [
						{
							type: "release.started",
							payload: { releaseId: created.release.id, version: created.release.version },
						},
					]);
				}
				try {
					await deps.queues.addPublish({ releaseId: created.release.id, projectId: project.id });
				} catch (error) {
					request.log.error({ err: error }, "failed to enqueue publish job");
					throw ApiError.upstream("failed to enqueue publish job; retry");
				}
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "release.create",
					resourceType: "release",
					resourceId: created.release.id,
					payload: { projectId: project.id, version: created.release.version },
				});
				return reply.code(202).send(releaseDto(created.release, project, user.username));
			},
		);

		app.get("/projects/:id/releases", async (request) => {
			const params = request.params as { id: string };
			const project = await deps.repos.projects.findById(parseUuidParam(params.id, "project id"));
			if (project === undefined) throw ApiError.notFound("project not found");
			assertProjectAccess(requireUser(request), project);
			const rows = await deps.repos.releases.listByProjectId(project.id);
			return rows.map((row) =>
				releaseDto(
					row.release,
					{ name: row.projectName, slug: row.projectSlug },
					row.createdByUsername ?? row.release.createdBy,
				),
			);
		});

		app.get("/releases/:id", async (request) => {
			const found = await loadOwnedRelease(deps, request);
			return releaseDto(
				found.release,
				{ name: found.projectName, slug: found.projectSlug },
				found.createdByUsername ?? found.release.createdBy,
			);
		});

		app.post(
			"/releases/:id/rollback",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request) => {
				const user = requireUser(request);
				const found = await loadOwnedRelease(deps, request);
				const result = await deps.repos.releases.rollbackTo(found.release.id);
				if (!result.ok) {
					if (result.reason === "not_found") throw ApiError.notFound("release not found");
					throw ApiError.conflict(
						"only superseded or offline releases with a built artifact can be rolled back " +
							`(state=${found.release.state})`,
					);
				}
				// The active release changed and nb_projects.active_release_id is part of the cached
				// row, so this replica must stop answering /apps/{slug} from cache.
				invalidateAppSlugCache(deps, found.projectSlug);
				// v1 gap: node-kind artifacts keep running on the worker until it re-reads the
				// active release (logged for integration; static artifacts switch immediately).
				if (result.release.artifactKind === "node") {
					request.log.warn(
						{ releaseId: result.release.id },
						"node-kind rollback: worker runtime restart required (v1 gap)",
					);
				}
				const conversation = await deps.repos.conversations.findByProjectId(found.release.projectId);
				if (conversation !== undefined) {
					await appendEvents(deps, conversation.id, [
						{
							type: "release.succeeded",
							payload: {
								releaseId: result.release.id,
								version: result.release.version,
								url: `/apps/${found.projectSlug}`,
							},
						},
					]);
				}
				// v3 bridge: in docker mode the container must follow the release switch. Best-effort —
				// the rollback itself already committed, so a queue failure must not fail the response.
				const bridge = await bridgeReleaseOnline(
					deps,
					{ projectId: result.release.projectId, releaseId: result.release.id },
					request.log,
				);
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "release.rollback",
					resourceType: "release",
					resourceId: result.release.id,
					payload: {
						projectId: found.release.projectId,
						version: result.release.version,
						deploymentBridged: bridge.bridged,
						...(bridge.deploymentId !== null ? { deploymentId: bridge.deploymentId } : {}),
						...(bridge.error !== null ? { deploymentBridgeError: bridge.error } : {}),
					},
				});
				return releaseDto(
					result.release,
					{ name: found.projectName, slug: found.projectSlug },
					found.createdByUsername ?? result.release.createdBy,
				);
			},
		);

		app.post(
			"/releases/:id/restart-runtime",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request): Promise<ReleaseDto> => {
				const user = requireUser(request);
				const found = await loadOwnedRelease(deps, request);
				return restartReleaseRuntime(deps, found, user, request.log);
			},
		);

		app.post(
			"/releases/:id/offline",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request) => {
				const user = requireUser(request);
				// 下架收归管理员：用户不可自行下架（网页管理后台 / 桌面管理后台两途径）
				if (user.role !== "admin") {
					throw ApiError.forbidden("仅管理员可下架应用（请在管理后台操作）");
				}
				const found = await loadOwnedRelease(deps, request);
				const result = await deps.repos.releases.takeOffline(found.release.id);
				if (!result.ok) {
					if (result.reason === "not_found") throw ApiError.notFound("release not found");
					throw ApiError.conflict(`only the active release can be taken offline (state=${found.release.state})`);
				}
				// The app stops serving, so the cached project row must go with it.
				invalidateAppSlugCache(deps, found.projectSlug);
				notifyDesktopAppsChanged("offline");
				// v3 bridge: stop the published container (no-op in process mode / without a row).
				const bridge = await bridgeReleaseOffline(deps, { projectId: result.release.projectId }, request.log);
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "release.offline",
					resourceType: "release",
					resourceId: result.release.id,
					payload: {
						projectId: found.release.projectId,
						version: result.release.version,
						deploymentBridged: bridge.bridged,
						...(bridge.deploymentId !== null ? { deploymentId: bridge.deploymentId } : {}),
						...(bridge.error !== null ? { deploymentBridgeError: bridge.error } : {}),
					},
				});
				return releaseDto(
					result.release,
					{ name: found.projectName, slug: found.projectSlug },
					found.createdByUsername ?? result.release.createdBy,
				);
			},
		);
	};
}
