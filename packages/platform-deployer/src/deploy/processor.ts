// QUEUE_DEPLOY consumer (concurrency 1): one deployment command per job, executed against the
// Docker Engine, with its progress and result recorded in nb_deployment_operations and the observed
// state written back to nb_deployments (20-deployment.md §2.4/§2.5).
import type { DeploymentAction, DeploymentJob } from "@nexbuild/platform-shared";
import type { Job } from "bullmq";
import { emitDeploymentEvent } from "../lib/events.ts";
import type { KeyedLock } from "./locks.ts";
import type { ActionOutcome, DeployerDeps } from "./operations.ts";
import { containerNameFor, runAction } from "./operations.ts";
import { mapHealth, mapObservedState } from "./plan.ts";
import {
	claimDeploymentNode,
	type DeploymentSnapshot,
	ensureOperation,
	finishOperation,
	loadDeploymentSnapshot,
	loadOperationPayload,
	loadRelease,
	markOperationRunning,
	type ObservedPatch,
	type ReleaseSnapshot,
	setDesiredState,
	writeObserved,
} from "./state.ts";

export interface ProcessorDeps extends DeployerDeps {
	locks: KeyedLock;
	/**
	 * Re-publish a job onto another node's deploy queue. A command for an already-placed deployment
	 * (restart/stop/remove/backup/redeploy) can only run where that container and its app data live,
	 * but the intake queue delivers to whichever deployer happens to be free.
	 */
	forwardToNode(nodeId: string, job: DeploymentJob): Promise<void>;
}

/** desired_state implied by an action (the API also writes it; keeping both in sync is idempotent). */
export function desiredStateForAction(action: DeploymentAction): "online" | "offline" | "deleted" {
	switch (action) {
		case "stop":
			return "offline";
		case "remove":
			return "deleted";
		default:
			return "online";
	}
}

export function createDeploymentProcessor(deps: ProcessorDeps) {
	return async (job: Job<DeploymentJob>): Promise<Record<string, unknown>> => {
		const data = job.data;
		const log = deps.log;
		const key = data.deploymentId !== "" ? data.deploymentId : data.projectId;
		return deps.locks.run(key, async () => {
			const snapshot = await loadDeploymentSnapshot(deps.db, data.deploymentId);
			if (snapshot === null) {
				throw new Error(`deployment ${data.deploymentId} not found (project ${data.projectId})`);
			}

			// Placement (clustering). Decided BEFORE ensureOperation so a job that belongs to another
			// node leaves no operation row here — the owner resolves the same operationId when it runs.
			// A capacity refusal is deliberately NOT handled here: it throws inside the try below so the
			// operation row records why, and the reconciler keeps retrying every pass until a node has room.
			const claim = await claimDeploymentNode(deps.db, snapshot.id, deps.env.nodeId, deps.env.nodeCapacity);
			if (claim.state === "other" && claim.ownerId !== null) {
				await deps.forwardToNode(claim.ownerId, data);
				log.info("deploy job forwarded to its owning node", {
					deploymentId: snapshot.id,
					action: data.action,
					nodeId: claim.ownerId,
				});
				return { forwarded: true, nodeId: claim.ownerId };
			}
			if (claim.state === "missing") {
				log.warn("deploy job dropped: deployment row no longer exists", {
					deploymentId: snapshot.id,
					action: data.action,
				});
				return { skipped: "missing" };
			}

			const releaseId = data.releaseId ?? snapshot.activeReleaseId;
			const release = releaseId === null ? null : await loadRelease(deps.db, releaseId);
			const operation = await ensureOperation(
				deps.db,
				{
					operationId: data.operationId,
					deploymentId: snapshot.id,
					projectId: snapshot.projectId,
					releaseId,
					action: data.action,
					jobId: job.id,
				},
				log,
			);
			const payload = await loadOperationPayload(deps.db, operation.id);
			const purgeVolume = payload.purgeVolume === true;

			await markOperationRunning(deps.db, operation.id);
			await emitDeploymentEvent(
				deps.db,
				deps.events,
				snapshot.projectId,
				"deployment.operation.started",
				{
					deploymentId: snapshot.id,
					operationId: operation.id,
					action: data.action,
				},
				log,
			);

			const desired = desiredStateForAction(data.action);
			if (snapshot.desiredState !== desired) {
				await setDesiredState(deps.db, snapshot.id, desired);
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					snapshot.projectId,
					"deployment.desired_state.changed",
					{
						deploymentId: snapshot.id,
						from: snapshot.desiredState,
						to: desired,
					},
					log,
				);
			}

			// Superseded-release guard (cross-lane note from D3): a rollback or a newer publish may switch
			// active_release_id while this job sits in the queue. Deploying the stale release then would
			// overwrite the newer one, so the job is acknowledged as a no-op instead of executed.
			if (
				(data.action === "deploy" || data.action === "redeploy" || data.action === "start") &&
				data.releaseId !== null &&
				snapshot.activeReleaseId !== null &&
				data.releaseId !== snapshot.activeReleaseId
			) {
				const detail = `release ${data.releaseId} 已被 active_release_id=${snapshot.activeReleaseId} 取代，跳过`;
				log.warn("deploy job skipped: release superseded", {
					deploymentId: snapshot.id,
					jobReleaseId: data.releaseId,
					activeReleaseId: snapshot.activeReleaseId,
				});
				await finishOperation(deps.db, operation.id, {
					ok: true,
					result: { skipped: true, reason: "superseded", detail },
				});
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					snapshot.projectId,
					"deployment.operation.succeeded",
					{
						deploymentId: snapshot.id,
						operationId: operation.id,
						action: data.action,
						result: { skipped: true, reason: "superseded", detail },
					},
					log,
				);
				return { skipped: true, reason: "superseded", detail };
			}

			log.info("deployment action started", {
				deploymentId: snapshot.id,
				project: snapshot.slug,
				action: data.action,
				releaseId,
				operationId: operation.id,
			});

			try {
				if (claim.state === "full") {
					throw new Error(
						`node ${deps.env.nodeId} is at capacity (${deps.env.nodeCapacity} online deployments) and ` +
							"this deployment is not placed on any node yet; raise NB_NODE_CAPACITY, add a node, or take " +
							"an app offline. The reconciler retries every pass, so this resolves itself once room frees up.",
					);
				}
				const outcome = await runAction(deps, {
					action: data.action,
					snapshot,
					release,
					purgeVolume,
				});
				await writeObserved(
					deps.db,
					snapshot.id,
					buildObservedPatch({ outcome, snapshot, release, nodeId: deps.env.nodeId }),
				);
				if (snapshot.observedState !== outcome.observedState) {
					await emitDeploymentEvent(
						deps.db,
						deps.events,
						snapshot.projectId,
						"deployment.observed_state.changed",
						{
							deploymentId: snapshot.id,
							from: snapshot.observedState,
							to: outcome.observedState,
							containerId: outcome.containerId ?? undefined,
						},
						log,
					);
				}
				await finishOperation(deps.db, operation.id, { ok: true, result: outcome.result });
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					snapshot.projectId,
					"deployment.operation.succeeded",
					{
						deploymentId: snapshot.id,
						operationId: operation.id,
						action: data.action,
						result: outcome.result,
					},
					log,
				);
				log.info("deployment action succeeded", {
					deploymentId: snapshot.id,
					action: data.action,
					observedState: outcome.observedState,
					health: outcome.health,
				});
				return outcome.result;
			} catch (error) {
				const message = error instanceof Error ? error.message : String(error);
				log.error("deployment action failed", { deploymentId: snapshot.id, action: data.action, error: message });
				const failureContainerName =
					snapshot.containerName ?? (release === null ? null : containerNameFor(snapshot, release));
				await recordFailure(deps, snapshot.id, snapshot.projectId, failureContainerName, message);
				await finishOperation(deps.db, operation.id, { ok: false, error: message });
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					snapshot.projectId,
					"deployment.operation.failed",
					{
						deploymentId: snapshot.id,
						operationId: operation.id,
						action: data.action,
						error: message,
					},
					log,
				);
				throw error;
			}
		});
	};
}

/**
 * Observed-state patch for a finished action. The created container's name comes from the ACTION
 * OUTCOME, not from the row snapshot: on a project's first deploy the row has no container_name yet,
 * and writing the stale null left nb_deployments.container_name empty (every /apps/{slug} then failed
 * with 503 APP_OFFLINE and the admin log view had no container to read).
 */
export function buildObservedPatch(input: {
	outcome: ActionOutcome;
	snapshot: DeploymentSnapshot;
	release: ReleaseSnapshot | null;
	/** this deployer's node id: whichever node just acted is the node that owns the container */
	nodeId: string;
}): ObservedPatch {
	const { outcome, snapshot, release } = input;
	return {
		observedState: outcome.observedState,
		observedReleaseId:
			outcome.observedState === "missing" ? null : (release?.releaseId ?? snapshot.observedReleaseId),
		containerId: outcome.containerId,
		containerName: outcome.containerName ?? snapshot.containerName,
		imageRef: outcome.imageRef ?? snapshot.imageRef,
		imageDigest: outcome.imageDigest ?? snapshot.imageDigest,
		networkName: snapshot.networkName,
		networkAlias: outcome.networkAlias ?? snapshot.networkAlias,
		// keep the last known owner once the container is gone: its app data may still sit on that
		// node's disk, and nulling it would let a scheduler place the project on a different node
		nodeId: outcome.observedState === "missing" ? snapshot.nodeId : input.nodeId,
		volumeName: outcome.volumeName,
		health: outcome.health,
		lastError: null,
		// platform counter: never let a fresh container reset the restart history
		restartCount: Math.max(snapshot.restartCount, outcome.restartCount),
		lastReconciledAt: new Date(),
	};
}

/**
 * A failed action must still leave the row describing reality: inspect whatever container exists and
 * record its real state plus the error, never a fabricated "failed" while the app is actually up.
 */
async function recordFailure(
	deps: ProcessorDeps,
	deploymentId: string,
	projectId: string,
	containerName: string | null,
	error: string,
): Promise<void> {
	let observedState: "running" | "stopped" | "missing" | "failed" | "unknown" = "failed";
	let health: "healthy" | "unhealthy" | "starting" | "none" = "none";
	let containerId: string | null = null;
	let restartCount = 0;
	if (containerName !== null) {
		try {
			const inspect = await deps.engine.inspectContainer(containerName);
			if (inspect !== null) {
				containerId = inspect.Id;
				observedState = mapObservedState(inspect.State.Status);
				health = mapHealth(inspect.State.Health?.Status);
				restartCount = inspect.RestartCount;
			} else {
				observedState = "missing";
			}
			if (health === "unhealthy" || observedState === "failed") {
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					projectId,
					"deployment.health.degraded",
					{
						deploymentId,
						health: health === "none" ? "unhealthy" : health,
						reason: error.slice(0, 300),
					},
					deps.log,
				);
			}
		} catch (inspectError) {
			deps.log.warn("failure inspection failed", { deploymentId, error: String(inspectError) });
		}
	}
	await writeObserved(deps.db, deploymentId, {
		observedState,
		health,
		containerId,
		// record WHICH container the failure is about: without it the row keeps a stale/null name and
		// the next pass cannot find the container it should repair (the same defect class as the
		// success path).
		containerName,
		// only claim ownership when a container was actually found on this daemon; with none found the
		// previous owner stays recorded (its app data may still be on that node's disk)
		...(containerId === null ? {} : { nodeId: deps.env.nodeId }),
		lastError: error.slice(0, 1000),
		restartCount,
		lastReconciledAt: new Date(),
	});
}
