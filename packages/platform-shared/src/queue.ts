// Queue job payload contracts. FROZEN — server (producer) and worker (consumer) must agree.
// Queues are BullMQ (Redis). Postgres stays the source of truth; a job only carries ids needed to
// re-read facts from the DB. Keep payloads small and stable.

import type { DeploymentAction } from "./constants.ts";

/** Job for QUEUE_GENERATION: run one assistant turn for a conversation. */
export interface GenerationJob {
	conversationId: string;
	turnId: string;
	projectId: string;
	/** monotonic attempt counter for this turn (1-based); increments on orphan-recovery requeue. */
	attempt: number;
}

/**
 * One browser-side diagnostic reported from the previewed app (shim -> preview-tab -> api ->
 * worker): script errors, failed resource loads, unhandled rejections and failed app API calls.
 * The worker appends batches to the workspace preview log (.nb-preview.log).
 */
export interface PreviewClientErrorEntry {
	kind: "error" | "elerr" | "reject" | "http";
	message: string;
	/** stack / file:line detail; "" when unavailable */
	detail: string;
	/** browser capture time (epoch ms); informational only */
	at: number;
}

/** Job for QUEUE_PREVIEW: start/refresh a preview lease for a project. */
export interface PreviewJob {
	previewId: string;
	projectId: string;
	conversationId: string;
	/** "start" spins up dev servers; "stop" tears them down; "client-log" appends browser errors. */
	action: "start" | "stop" | "client-log";
	/** client-log only: the reported batch (≤10 entries). */
	entries?: PreviewClientErrorEntry[];
}

/** Job for QUEUE_SNAPSHOT: replace the live workspace with a code snapshot's contents. */
export interface SnapshotRestoreJob {
	snapshotId: string;
	projectId: string;
	/** Unique per request so BullMQ's completed-set dedup never swallows a retry. */
	requestId: string;
	/**
	 * Fork seed (F5 复刻)：the snapshot belongs to the SOURCE project, so the same-project
	 * ownership check is skipped, and the seed only fills an EMPTY workspace — content written
	 * by a first turn that won the race is never overwritten.
	 */
	crossProjectSeed?: boolean;
}

/** Job for QUEUE_PUBLISH: build + activate a release. */
export interface PublishJob {
	releaseId: string;
	projectId: string;
}

/**
 * Job for QUEUE_PUBLISH with BullMQ job name "release-action" (ratified 2026-09-15, L2-CR1):
 * a command against an existing release's runtime rather than a fresh build.
 * Producers use a unique jobId per request (e.g. `<releaseId>-restart-runtime-<epochMs>`) because a
 * stable id would be swallowed by BullMQ's completed-set dedup.
 */
export interface ReleaseActionJob {
	releaseId: string;
	projectId: string;
	action: "restart-runtime";
}

/**
 * Job for QUEUE_DEPLOY (v3 部署管理): one Docker deployment command executed by platform-deployer.
 * The deployer is the only component with Docker Engine access; it records desired/observed state
 * in nb_deployments and the operation outcome in nb_deployment_operations.
 */
export interface DeploymentJob {
	deploymentId: string;
	projectId: string;
	releaseId: string | null;
	action: DeploymentAction;
	/** nb_deployment_operations.id this job fulfils (progress/result are written there). */
	operationId: string | null;
}

/** BullMQ job name used for ReleaseActionJob entries on QUEUE_PUBLISH. */
export const RELEASE_ACTION_JOB_NAME = "release-action";

/** RSI 飞轮动作：挖掘失败簇并提案 / 配对评估候选 / 晋升候选 / 回滚某个制品的灰度候选。 */
export type RsiJobAction = "mine" | "evaluate" | "promote" | "rollback";

/** Job for QUEUE_RSI: one self-improvement step executed by platform-worker. */
export interface RsiJob {
	action: RsiJobAction;
	/** mine 新建的 run 记录 id；evaluate/promote 必填。 */
	runId?: string;
	/** rollback 目标 artifact kind。 */
	kind?: string;
	/** mine 回看天数（默认 7）。 */
	days?: number;
	requestedBy?: string | null;
}

/**
 * BullMQ job options shared by all queues (attempts + retention).
 *
 * `attempts: 1` is deliberate: generation/preview/publish are NOT blindly retried, because re-running
 * a turn can double-execute the engine against the same workspace. Recovery is explicit instead — a
 * DB scan re-queues what is provably orphaned (see platform-worker's generation/orphan.ts).
 *
 * BullMQ has no separate dead-letter queue; the per-queue `failed` set IS the DLQ. Retention is
 * therefore long enough for an operator to inspect a failure after the fact (a weekend), which the
 * previous 24h was not. `getJobCounts().failed` is surfaced in /admin/overview and /metrics so a
 * growing number is alertable rather than silently pruned.
 */
export const QUEUE_JOB_OPTIONS = {
	attempts: 1,
	removeOnComplete: { age: 3600, count: 1000 },
	removeOnFail: { age: 7 * 24 * 3600 },
} as const;

/**
 * BullMQ 6 rejects queue names containing ":" (colon is its internal redis-key separator).
 * CANONICAL convention (ratified 2026-09-15; BOTH platform-server and platform-worker MUST use
 * this helper for every new Queue()/new Worker()/QueueEvents construction): split the contract
 * name at the LAST colon into BullMQ's {prefix, name} pair and pass `name` plus the `prefix`
 * connection option. BullMQ then builds redis keys as `<prefix>:<name>:...`, i.e. exactly
 * "nb:generation:*" — producers and consumers rendezvous on identical keys and the frozen
 * constants keep their colon namespacing. Do NOT sanitize names with replaceAll(":", "-").
 */
export function splitQueueName(fullName: string): { prefix: string; name: string } {
	const idx = fullName.lastIndexOf(":");
	if (idx <= 0 || idx === fullName.length - 1) {
		return { prefix: "bull", name: fullName };
	}
	return { prefix: fullName.slice(0, idx), name: fullName.slice(idx + 1) };
}

/**
 * Redis key holding a per-project generation lock so only one turn mutates a workspace at a time.
 * Value = turnId; SET NX with TTL, refreshed by the worker heartbeat.
 */
export function workspaceLockKey(projectId: string): string {
	return `nb:wslock:${projectId}`;
}

export const WORKSPACE_LOCK_TTL_SECONDS = 900;
export const WORKSPACE_LOCK_HEARTBEAT_SECONDS = 30;

/** Redis key prefix tracking a running turn's liveness; worker renews, orphan scanner reaps. */
export function turnLeaseKey(turnId: string): string {
	return `nb:turnlease:${turnId}`;
}
export const TURN_LEASE_TTL_SECONDS = 120;
