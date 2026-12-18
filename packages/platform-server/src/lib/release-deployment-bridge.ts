// Release -> deployment bridge (v3 RUNTIME_MODE=docker).
//
// The v2 release routes only move release rows and `nb_projects.active_release_id`. In docker mode
// the published app is a container driven by nb_deployments, so a user-facing 回滚/下线 must also
// move the control-plane intent, otherwise the deployer keeps serving the old/new version:
//   POST /releases/:id/rollback -> deployment upsert desired_state=online + active_release_id=target
//                                 + DeploymentJob{action:"deploy"} (the deployer swaps the container)
//   POST /releases/:id/offline  -> existing deployment desired_state=offline
//                                 + DeploymentJob{action:"stop"}
//
// Both run AFTER the bookkeeping transaction committed and are best-effort: a queue or DB failure
// must never turn a successful rollback/offline into an error response. The failure is logged, the
// reason is stored in nb_deployments.last_error and the deployer's reconciler converges from the
// row itself (desired_state is the source of truth).
import type { DeploymentRow } from "@nexbuild/platform-shared/schema";
import type { FastifyBaseLogger } from "fastify";
import type { AppDeps } from "../deps.ts";
import { uuidv7 } from "./ids.ts";
import { deploymentJobId } from "./queues.ts";

export interface ReleaseBridgeResult {
	/** true only when the intent was written AND the command reached QUEUE_DEPLOY. */
	bridged: boolean;
	/** Deployment the bridge touched (null when the route ran in process mode / there is no row). */
	deploymentId: string | null;
	/** Readable failure reason when bridged is false because something went wrong (null = no-op). */
	error: string | null;
}

const SKIPPED: ReleaseBridgeResult = { bridged: false, deploymentId: null, error: null };

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/**
 * Fire-and-forget ledger update for a failed bridge: the row exists, so record why the command did
 * not leave the api. Never throws (the caller is already on a best-effort path).
 */
async function recordBridgeFailure(
	deps: AppDeps,
	deploymentId: string,
	message: string,
	log: FastifyBaseLogger,
): Promise<void> {
	try {
		await deps.repos.deployments.setLastError(deploymentId, message);
	} catch (error) {
		log.warn({ err: error, deploymentId }, "failed to record the deployment bridge error");
	}
}

/**
 * Rollback/promote bridge: (re)point the project's deployment at `releaseId` and ask the deployer to
 * swap the container. Upserts the row so a project that was published before v3 still gets one.
 */
export async function bridgeReleaseOnline(
	deps: AppDeps,
	input: { projectId: string; releaseId: string },
	log: FastifyBaseLogger,
): Promise<ReleaseBridgeResult> {
	if (deps.config.runtimeMode !== "docker") return SKIPPED;
	let deployment: DeploymentRow;
	try {
		deployment = await deps.repos.deployments.upsertControlPlane({
			id: uuidv7(),
			projectId: input.projectId,
			desiredState: "online",
			activeReleaseId: input.releaseId,
		});
	} catch (error) {
		log.error(
			{ err: error, projectId: input.projectId, releaseId: input.releaseId },
			"deployment bridge failed to upsert the control-plane row",
		);
		return { bridged: false, deploymentId: null, error: describe(error) };
	}
	try {
		await deps.queues.addDeployment(
			{
				deploymentId: deployment.id,
				projectId: input.projectId,
				releaseId: input.releaseId,
				action: "deploy",
				operationId: null,
			},
			{ jobId: deploymentJobId(deployment.id, "deploy", input.releaseId) },
		);
	} catch (error) {
		const message = `failed to enqueue the rollback deploy command: ${describe(error)}`;
		log.error({ err: error, deploymentId: deployment.id, releaseId: input.releaseId }, message);
		await recordBridgeFailure(deps, deployment.id, message, log);
		return { bridged: false, deploymentId: deployment.id, error: message };
	}
	return { bridged: true, deploymentId: deployment.id, error: null };
}

/**
 * Offline bridge: stop the container of an existing deployment. A project without a deployment row
 * is a no-op (there is nothing running that the api knows about; that is exactly the v2 behaviour).
 */
export async function bridgeReleaseOffline(
	deps: AppDeps,
	input: { projectId: string },
	log: FastifyBaseLogger,
): Promise<ReleaseBridgeResult> {
	if (deps.config.runtimeMode !== "docker") return SKIPPED;
	const view = await deps.repos.deployments.findByProjectId(input.projectId);
	if (view === undefined) return SKIPPED;
	const deploymentId = view.deployment.id;
	try {
		const updated = await deps.repos.deployments.setDesiredState(deploymentId, { desiredState: "offline" });
		if (updated === undefined) return { bridged: false, deploymentId, error: "deployment disappeared" };
	} catch (error) {
		log.error({ err: error, deploymentId }, "deployment bridge failed to write desired_state=offline");
		return { bridged: false, deploymentId, error: describe(error) };
	}
	try {
		await deps.queues.addDeployment(
			{ deploymentId, projectId: input.projectId, releaseId: null, action: "stop", operationId: null },
			{ jobId: deploymentJobId(deploymentId, "stop", null) },
		);
	} catch (error) {
		const message = `failed to enqueue the offline stop command: ${describe(error)}`;
		log.error({ err: error, deploymentId }, message);
		await recordBridgeFailure(deps, deploymentId, message, log);
		return { bridged: false, deploymentId, error: message };
	}
	return { bridged: true, deploymentId, error: null };
}
