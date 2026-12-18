// BullMQ producers for the platform queues (server side only enqueues; worker/deployer consume).
// Queue identity: bullmq >= 6 forbids ":" inside queue names, so the frozen contract names
// ("nb:generation", ...) are split via the SHARED splitQueueKey helper into { prefix, name };
// the resulting redis keys are exactly "<contract-name>:*" on both server and worker.
// Job ids follow the frozen convention: generation=turnId, preview={previewId}-{action},
// publish=releaseId. NOTE: the preview id is dash-joined because bullmq 6 rejects custom job
// ids containing ":" (job.js "Custom Id cannot contain :") — flagged in the integration report.
import {
	type DeploymentAction,
	type DeploymentJob,
	deployQueueName,
	type GenerationJob,
	type PreviewJob,
	type PublishJob,
	previewQueueName,
	QUEUE_DEPLOY,
	QUEUE_GENERATION,
	QUEUE_JOB_OPTIONS,
	QUEUE_PREVIEW,
	QUEUE_PUBLISH,
	QUEUE_RSI,
	QUEUE_SNAPSHOT,
	type ReleaseActionJob,
	type RsiJob,
	type SnapshotRestoreJob,
	splitQueueKey,
} from "@nexbuild/platform-shared";
import { Queue } from "bullmq";
import type { RedisEndpoint } from "../deps.ts";

/** BullMQ forbids ":" inside custom job ids; the frozen `${previewId}:${action}` becomes dash-joined. */
export function previewJobId(previewId: string, action: PreviewJob["action"]): string {
	return `${previewId}-${action}`;
}

/**
 * Stable deployment job id shared with the worker's publish path: `<deploymentId>-<action>-<releaseId>`.
 * A stable id makes a repeated command for the same deployment+release collapse into one job while it
 * is still queued/running, and lets the worker's publish enqueue and the api's rollback bridge
 * rendezvous instead of building the same container twice.
 */
export function deploymentJobId(deploymentId: string, action: DeploymentAction, releaseId: string | null): string {
	return `${deploymentId}-${action}-${releaseId ?? "none"}`;
}

export type QueueDepthMap = Record<string, number>;

export interface QueueDepths {
	generation: QueueDepthMap;
	preview: QueueDepthMap;
	publish: QueueDepthMap;
	/** v3: nb:deploy depth, consumed by platform-deployer. */
	deploy: QueueDepthMap;
	/** nb:snapshot depth (restore jobs); a stuck restore must be visible in the admin overview. */
	snapshot: QueueDepthMap;
	/** RSI 飞轮任务深度（挖掘/评估/晋升/回滚）。 */
	rsi: QueueDepthMap;
}

/** Injectable producer surface (faked in route-level tests). */
export interface QueueHub {
	addGeneration(job: GenerationJob): Promise<void>;
	/**
	 * `options.nodeId` routes the job to the owner node's preview queue (clustering): stop /
	 * client-log must run where the preview's children live (nb_previews.node_id stamped at claim).
	 * Omit or pass null (new starts, legacy rows) to use the intake queue, which any worker claims.
	 */
	addPreview(job: PreviewJob, options?: { nodeId?: string | null }): Promise<void>;
	addSnapshotRestore(job: SnapshotRestoreJob): Promise<void>;
	addPublish(job: PublishJob): Promise<void>;
	addReleaseAction(job: ReleaseActionJob): Promise<void>;
	/**
	 * v3: hand one deployment command to platform-deployer (job name "deployment").
	 * `options.jobId` pins the stable `deploymentJobId(...)` shape; without it the operation id is
	 * used so every api-issued command gets its own job.
	 * `options.nodeId` routes the job to that node's queue: pass nb_deployments.node_id when the
	 * deployment is already placed, because its container and app data live on that node's local disk.
	 * Omit or pass null to use the intake queue, where whichever deployer is free claims it.
	 */
	addDeployment(job: DeploymentJob, options?: { jobId?: string; nodeId?: string | null }): Promise<void>;
	/** waiting/active/delayed/failed counts per queue for GET /admin/overview. */
	depths(): Promise<QueueDepths>;
	/** RSI 飞轮任务：mine / evaluate / promote / rollback。 */
	addRsi(job: RsiJob): Promise<void>;
	close(): Promise<void>;
}

const DEPTH_STATES = ["waiting", "active", "delayed", "failed"] as const;

export function createQueueHub(connection: RedisEndpoint): QueueHub {
	const make = <T>(qualifiedName: string): Queue<T> => {
		const identity = splitQueueKey(qualifiedName);
		const queue = new Queue<T>(identity.name, {
			prefix: identity.prefix,
			connection,
			defaultJobOptions: { ...QUEUE_JOB_OPTIONS },
		});
		queue.on("error", (error: Error) => {
			console.error(`[queue:${qualifiedName}] error:`, error.message);
		});
		return queue;
	};
	const generation = make<GenerationJob>(QUEUE_GENERATION);
	const preview = make<PreviewJob>(QUEUE_PREVIEW);
	const snapshot = make<SnapshotRestoreJob>(QUEUE_SNAPSHOT);
	const publish = make<PublishJob | ReleaseActionJob>(QUEUE_PUBLISH);
	const deploy = make<DeploymentJob>(QUEUE_DEPLOY);
	const rsi = make<RsiJob>(QUEUE_RSI);
	// Per-node deploy queues, created on first use. A command for an ALREADY-PLACED deployment must
	// reach the node holding its container and app data; the intake queue above only carries work that
	// is not placed yet, which whichever deployer picks it up claims for itself.
	const nodeDeployQueues = new Map<string, Queue<DeploymentJob>>();
	const deployQueueFor = (nodeId: string | null | undefined): Queue<DeploymentJob> => {
		if (nodeId === null || nodeId === undefined || nodeId === "") return deploy;
		const existing = nodeDeployQueues.get(nodeId);
		if (existing !== undefined) return existing;
		const created = make<DeploymentJob>(deployQueueName(nodeId));
		nodeDeployQueues.set(nodeId, created);
		return created;
	};
	// Per-node preview queues (same reasoning): a stop/client-log job must run in the process tree
	// that hosts the preview's children, or the row would flip to stopped while the children leak.
	const nodePreviewQueues = new Map<string, Queue<PreviewJob>>();
	const previewQueueFor = (nodeId: string | null | undefined): Queue<PreviewJob> => {
		if (nodeId === null || nodeId === undefined || nodeId === "") return preview;
		const existing = nodePreviewQueues.get(nodeId);
		if (existing !== undefined) return existing;
		const created = make<PreviewJob>(previewQueueName(nodeId));
		nodePreviewQueues.set(nodeId, created);
		return created;
	};

	const counts = async (queue: Queue): Promise<QueueDepthMap> => {
		try {
			return await queue.getJobCounts(...DEPTH_STATES);
		} catch (error) {
			console.error("[queue] getJobCounts failed:", error instanceof Error ? error.message : String(error));
			return {};
		}
	};

	return {
		async addGeneration(job) {
			await generation.add("generation", job, { ...QUEUE_JOB_OPTIONS, jobId: job.turnId });
		},
		async addPreview(job, options) {
			// Preview start/stop are NOT idempotent over time: a fixed jobId gets swallowed by
			// BullMQ's completed/failed-set dedup (completed lingers 1h, failed 7 days with
			// removeOnFail's age) — after a worker restart killed an in-flight start (attempts: 1),
			// every later "start/stop preview" enqueue was silently dropped and the row sat in
			// "starting" until the 20-minute stale sweep (live incident 2026-09-23: previews
			// spun forever after deploys). Race protection lives in the worker's row-state claim
			// instead: a duplicate start re-claims nothing (claim only matches
			// starting/stopped/failed) and stopPreview re-checks the row, so a fresh jobId per
			// enqueue is safe. HTTP replay protection is the Idempotency-Key layer.
			await previewQueueFor(options?.nodeId).add("preview", job, {
				...QUEUE_JOB_OPTIONS,
				jobId: `${previewJobId(job.previewId, job.action)}-${Date.now()}`,
			});
		},
		async addSnapshotRestore(job) {
			// Restore is NOT idempotent over time (the same snapshot may be restored again later),
			// so the caller-supplied requestId is the jobId; BullMQ would swallow a stable repeat.
			//
			// The queue deliberately stays GLOBAL (unlike the per-node deploy queues): the worker
			// relays everything a restore needs through the object store — the target snapshot tar
			// (versioned relay object) and, when this node lacks the current tree, the workspace
			// relocation snapshot — so ANY worker node can serve the job, and a downed node never
			// strands the queue the way a per-node target would.
			await snapshot.add("snapshot", job, { ...QUEUE_JOB_OPTIONS, jobId: job.requestId });
		},
		async addPublish(job) {
			await publish.add("publish", job, { ...QUEUE_JOB_OPTIONS, jobId: job.releaseId });
		},
		async addReleaseAction(job) {
			// Restart is NOT idempotent over time: a stable jobId would be swallowed by BullMQ's
			// completed-set dedup for an hour, so the id carries the enqueue timestamp. Replay
			// protection for a retried HTTP call comes from the Idempotency-Key layer instead.
			await publish.add("release-action", job, {
				...QUEUE_JOB_OPTIONS,
				jobId: `${job.releaseId}-${job.action}-${Date.now()}`,
			});
		},
		async addDeployment(job, options) {
			// Api-issued commands: one job per nb_deployment_operations row (the operation id is the
			// natural BullMQ jobId, uuids contain no ":"), so a double enqueue of the SAME operation
			// is deduped while a repeated command (new operation, e.g. restart twice) gets a fresh job.
			// Bridge-issued commands (release rollback/offline) pass the stable deploymentJobId.
			let jobId = options?.jobId ?? job.operationId ?? `${job.deploymentId}-${job.action}-${Date.now()}`;
			const target = deployQueueFor(options?.nodeId);
			if (options?.jobId !== undefined) {
				// BullMQ silently DROPS an add whose jobId still exists in a terminal state, and
				// removeOnComplete keeps completed jobs for an hour. Without this guard a rollback to
				// a release deployed earlier in the same hour would never reach the deployer.
				// Probed on the SAME queue we are about to add to, or the guard would look at the wrong
				// queue's history once jobs are split per node.
				const existing = await target.getJob(options.jobId).catch(() => undefined);
				if (existing !== undefined) {
					const state = await existing.getState().catch(() => "unknown");
					if (state === "completed" || state === "failed") jobId = `${options.jobId}-${Date.now()}`;
				}
			}
			await target.add("deployment", job, { ...QUEUE_JOB_OPTIONS, jobId });
		},
		async depths() {
			const [generationCounts, previewCounts, publishCounts, deployCounts, snapshotCounts, rsiCounts] =
				await Promise.all([
					counts(generation),
					counts(preview),
					counts(publish),
					counts(deploy),
					counts(snapshot),
					counts(rsi),
				]);
			return {
				generation: generationCounts,
				preview: previewCounts,
				publish: publishCounts,
				deploy: deployCounts,
				snapshot: snapshotCounts,
				rsi: rsiCounts,
			};
		},
		async addRsi(job) {
			// 评估/晋升可重复触发（同一 run 多次评估），使用带时间戳的 jobId 避免 BullMQ 终态去重吞掉。
			await rsi.add("rsi", job, {
				...QUEUE_JOB_OPTIONS,
				jobId: `rsi-${job.action}-${job.runId ?? job.kind ?? "x"}-${Date.now()}`,
			});
		},
		async close() {
			await Promise.all([
				generation.close(),
				preview.close(),
				snapshot.close(),
				publish.close(),
				deploy.close(),
				rsi.close(),
				...[...nodeDeployQueues.values()].map((queue) => queue.close()),
				...[...nodePreviewQueues.values()].map((queue) => queue.close()),
			]);
		},
	};
}
