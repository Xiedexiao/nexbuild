// Docker-mode publish hand-off (v3 taskbook §2.4). After the activation transaction the worker's
// remaining work is declaration only:
//   1. nb_deployments: desired_state='online' + active_release_id=<release> (row_version+1)
//   2. exactly one QUEUE_DEPLOY DeploymentJob{action:"deploy", operationId:null} for platform-deployer
// Everything Docker-shaped (image build, container lifecycle, ports, networks, observed_state/health)
// belongs to the deployer; in this mode the worker never touches a node runtime process.
//
// Rendezvous with the two other lanes (neither is a frozen constant, so keep them in lockstep):
//   redis keys  nb:deploy:*  (Queue("deploy", {prefix:"nb"}), same splitQueueName convention)
//   job name    "deployment" (same as platform-server's queue hub; the deployer reads job.data)
//   job payload DeploymentJob; operationId=null means "publish-triggered", and the deployer then
//               creates the nb_deployment_operations row itself before marking it running
//
// Row ownership on nb_deployments is split so every field has exactly one writer:
//   control plane (worker publish / server operator actions): desired_state, active_release_id,
//     row_version, last_error
//   deployer: observed_state, observed_release_id, container_*, image_*, network_*, volume_*,
//     health, restart_count, last_reconciled_at
// RUNTIME_MODE=process never calls into this module (the worker hosts the runtime itself).
import { randomUUID } from "node:crypto";
import {
	type DeploymentJob,
	type EventPayloadMap,
	type PlatformEventType,
	QUEUE_DEPLOY,
	QUEUE_JOB_OPTIONS,
	splitQueueName,
	truncateSummary,
} from "@nexbuild/platform-shared";
import { deployments } from "@nexbuild/platform-shared/schema";
import { Queue } from "bullmq";
import { eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Db } from "../lib/db.ts";
import type { Logger } from "../lib/log.ts";

/** Read-only view of a queued job needed for the terminal-state probe (a BullMQ Job satisfies it). */
export interface DeployQueueJob {
	getState(): Promise<string>;
}

/**
 * Producer seam for QUEUE_DEPLOY: `add` plus the `getJob` probe the terminal-state guard needs, so
 * tests hand in a recorder and the worker wiring stays the only place a real BullMQ queue exists.
 */
export interface DeployQueue {
	add(name: string, data: DeploymentJob, options: { jobId: string }): Promise<unknown>;
	getJob(jobId: string): Promise<DeployQueueJob | undefined>;
}

/** BullMQ identity of QUEUE_DEPLOY: constructor name "deploy" + prefix "nb" → redis keys nb:deploy:*. */
export function deployQueueIdentity(): { prefix: string; name: string } {
	return splitQueueName(QUEUE_DEPLOY);
}

/** Real QUEUE_DEPLOY producer (same prefix convention as the generation/preview/publish queues). */
export function createDeployQueue(connection: Redis): Queue<DeploymentJob> {
	const identity = deployQueueIdentity();
	return new Queue<DeploymentJob>(identity.name, { connection, prefix: identity.prefix });
}

/**
 * BullMQ job name for every QUEUE_DEPLOY entry. Not part of the frozen contract (the deployer reads
 * `job.data`, a DeploymentJob, and switches on `data.action`), but platform-server's queue hub names
 * its deployment jobs "deployment" too — both producers must not drift on a detail a future
 * name-based consumer would trip over.
 */
export const DEPLOYMENT_JOB_NAME = "deployment";

/** The one job name used for DeploymentJob entries (see DEPLOYMENT_JOB_NAME). */
export function deploymentJobName(_job: DeploymentJob): string {
	return DEPLOYMENT_JOB_NAME;
}

/**
 * Deterministic BullMQ jobId, so a duplicate delivery of one publish cannot queue two deploys of the
 * same release. A publish always allocates a fresh release row, so the id stays unique per publish
 * while being stable per (deployment, action, release) — which is exactly what BullMQ dedupes.
 * Operator actions are enqueued by the API with the operation id as jobId (see platform-server's
 * queue hub); publish-triggered deploys have no operation row, hence the derived id here.
 */
export function deploymentJobId(job: DeploymentJob): string {
	return [job.deploymentId, job.action, job.releaseId ?? "none"].join("-");
}

/**
 * Enqueue one deployment command and return the jobId it went out with.
 *
 * BullMQ silently DROPS an `add` whose jobId still exists in a TERMINAL state, and those rows are
 * retained (removeOnComplete keeps a completed job for an hour, removeOnFail for a day). A publish
 * deploy that failed would therefore swallow every later republish/redeploy of the same release —
 * the deployment would only ever converge through the deployer's reconcile loop. So: probe the
 * stable id first and, only when the retained job is completed/failed, add a timestamped suffix.
 * waiting/active/delayed collisions keep the stable id, which is the duplicate-delivery dedupe we
 * want. Same guard as platform-server's queue hub addDeployment (both producers must agree); a failed
 * probe degrades to the stable id instead of failing the hand-off.
 */
export async function enqueueDeployment(queue: DeployQueue, job: DeploymentJob): Promise<string> {
	const stableId = deploymentJobId(job);
	const existing = await queue.getJob(stableId).catch(() => undefined);
	const state = existing === undefined ? "unknown" : await existing.getState().catch(() => "unknown");
	const jobId = state === "completed" || state === "failed" ? await freeRetryJobId(queue, stableId) : stableId;
	await queue.add(deploymentJobName(job), job, { ...QUEUE_JOB_OPTIONS, jobId });
	return jobId;
}

/**
 * A retry id that is not itself taken: two terminal collisions inside the same millisecond would
 * otherwise produce one id twice and the second retry would be dropped again. Bounded, with a random
 * tail as the last resort, so a pathological queue can never turn this into an infinite probe loop.
 */
async function freeRetryJobId(queue: DeployQueue, stableId: string): Promise<string> {
	const candidate = `${stableId}-${Date.now()}`;
	for (let attempt = 0; attempt <= RETRY_ID_PROBES; attempt++) {
		const id = attempt === 0 ? candidate : `${candidate}-${attempt}`;
		const taken = await queue.getJob(id).catch(() => undefined);
		if (taken === undefined) return id;
	}
	return `${candidate}-${randomUUID().slice(0, 8)}`;
}

const RETRY_ID_PROBES = 8;

export interface DeploymentDesiredInput {
	projectId: string;
	releaseId: string;
}

export interface DeploymentUpsertResult {
	deploymentId: string;
	rowVersion: number;
}

/**
 * Upsert the project's nb_deployments row to desired_state='online' for this release. Postgres
 * ON CONFLICT keeps this safe next to the server's own create path (nb_deployments.project_id is
 * unique): a concurrent insert never fails the hand-off and never forks the row. Only control-plane
 * fields are written — the deployer's inventory fields survive untouched.
 */
export async function upsertDeploymentOnline(db: Db, input: DeploymentDesiredInput): Promise<DeploymentUpsertResult> {
	const rows = await db
		.insert(deployments)
		.values({
			id: randomUUID(),
			projectId: input.projectId,
			desiredState: "online",
			activeReleaseId: input.releaseId,
			rowVersion: 1,
			lastError: null,
		})
		.onConflictDoUpdate({
			target: deployments.projectId,
			set: {
				desiredState: "online",
				activeReleaseId: input.releaseId,
				// row_version is the control plane's monotonic "desired state changed" marker: the
				// deployer's reconciler may use it to notice a new intent without diffing every column.
				rowVersion: sql`${deployments.rowVersion} + 1`,
				lastError: null,
				updatedAt: new Date(),
			},
		})
		.returning({ id: deployments.id, rowVersion: deployments.rowVersion });
	const row = rows[0];
	if (row === undefined) throw new Error("nb_deployments upsert returned no row");
	return { deploymentId: row.id, rowVersion: row.rowVersion };
}

/**
 * Post-activation failure bookkeeping (taskbook §6 D3 item 4). The desired state already written stays
 * as-is so the deployer's 30s reconciler still converges on it; only the reason is recorded. Never
 * throws — it runs on an error path where the publish must not fail.
 */
export async function recordDeploymentError(db: Db, projectId: string, error: string, log?: Logger): Promise<void> {
	try {
		await db
			.update(deployments)
			.set({ lastError: truncateSummary(error, 1000), updatedAt: new Date() })
			.where(eq(deployments.projectId, projectId));
	} catch (failure) {
		log?.warn("deployment last_error write failed", { projectId, error: String(failure) });
	}
}

export interface DeploymentHandoffDeps {
	db: Db;
	deployQueue: DeployQueue;
	log: Logger;
}

export interface DeploymentHandoffInput {
	projectId: string;
	releaseId: string;
	releaseVersion: string;
}

/** Same shape as the publish pipeline's event emitter (release.* events on the project timeline). */
export type DeploymentEmit = <T extends PlatformEventType>(type: T, payload: EventPayloadMap[T]) => Promise<void>;

export interface DeploymentHandoffOutcome {
	/** nb_deployments.id once the row exists (null when even the upsert failed) */
	deploymentId: string | null;
	enqueued: boolean;
	error: string | null;
}

/**
 * Declare desired_state='online' and queue the deploy. Both steps run inside one guard: after this
 * point the release is already active, so a hand-off failure must never fail the publish — it is
 * recorded on the deployment row (last_error) and re-emitted as a release.progress step, and the
 * deployer's reconcile converges from the row once the queue hiccup clears.
 */
export async function scheduleDeployment(
	deps: DeploymentHandoffDeps,
	input: DeploymentHandoffInput,
	emit: DeploymentEmit,
): Promise<DeploymentHandoffOutcome> {
	let deploymentId: string | null = null;
	try {
		const deployment = await upsertDeploymentOnline(deps.db, input);
		deploymentId = deployment.deploymentId;
		const job: DeploymentJob = {
			deploymentId,
			projectId: input.projectId,
			releaseId: input.releaseId,
			action: "deploy",
			operationId: null,
		};
		const jobId = await enqueueDeployment(deps.deployQueue, job);
		deps.log.info("deployment scheduled", {
			deploymentId,
			projectId: input.projectId,
			releaseId: input.releaseId,
			version: input.releaseVersion,
			rowVersion: deployment.rowVersion,
			jobId,
		});
		return { deploymentId, enqueued: true, error: null };
	} catch (error) {
		const readable = truncateSummary(error instanceof Error ? error.message : String(error), 1000);
		await recordDeploymentError(deps.db, input.projectId, readable, deps.log);
		await emit("release.progress", {
			releaseId: input.releaseId,
			step: "deploy",
			message: `部署任务提交失败：${readable}`,
		});
		deps.log.error("deployment hand-off failed", {
			projectId: input.projectId,
			releaseId: input.releaseId,
			deploymentId,
			error: readable,
		});
		return { deploymentId, enqueued: false, error: readable };
	}
}
