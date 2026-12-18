// @nexbuild/platform-worker — generation worker entrypoint (ws3 spec §1).
// BullMQ consumers: nb:generation (concurrency from nb_settings, live-updated via nb:settings
// pub/sub), nb:preview (4), nb:publish (1). Plus heartbeat file, orphan recovery at startup,
// idle-preview reaper, and graceful shutdown that kills every child process we started.
//
// Published-app hosting is selected by RUNTIME_MODE (taskbook §2.4/§2.7):
//   docker (default): the publish pipeline upserts nb_deployments and produces QUEUE_DEPLOY jobs for
//     platform-deployer; this process supervises no app runtime at all (no spawn, no port, no
//     nb_releases.runtime_* writes).
//   process (fallback): the v2 behaviour — published node runtime supervision (boot self-heal +
//     periodic reconcile) runs here.
import { writeFile } from "node:fs/promises";
import {
	type GenerationJob,
	type PreviewJob,
	type PublishJob,
	previewQueueName,
	QUEUE_GENERATION,
	QUEUE_PREVIEW,
	QUEUE_PUBLISH,
	QUEUE_RSI,
	QUEUE_SNAPSHOT,
	RELEASE_ACTION_JOB_NAME,
	type ReleaseActionJob,
	type RsiJob,
	SETTINGS_CHANNEL,
	type SnapshotRestoreJob,
	splitQueueName,
} from "@nexbuild/platform-shared";
import { type Job, Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import type { TurnRunDeps } from "./engine/turn-runner.ts";
import { reviewBuiltApp } from "./engine/visual-review.ts";
import { recoverOrphanTurns } from "./generation/orphan.ts";
import { createGenerationProcessor } from "./generation/processor.ts";
import { createDb, waitForSchema } from "./lib/db.ts";
import { hostsNodeRuntimes, loadWorkerEnv } from "./lib/env.ts";
import { DbEventSink } from "./lib/events.ts";
import { createLogger } from "./lib/log.ts";
import { netBindProbe, PortAllocator, resolvePortRange } from "./lib/ports.ts";
import { createRedis } from "./lib/redis.ts";
import { ShutdownRegistry } from "./lib/registry.ts";
import { loadSettings } from "./lib/settings.ts";
import { createBackendRestartCoordinator } from "./preview/backend-restart.ts";
import {
	failOrphanedPreviewsOnBoot,
	handlePreviewJob,
	type PreviewDeps,
	PreviewManager,
	reapIdlePreviews,
	restartPreviewBackend,
} from "./preview/processor.ts";
import { recoverOrphanReleases } from "./publish/orphan.ts";
import { handlePublishJob, type PublishDeps } from "./publish/processor.ts";
import { handleRsiJob, type RsiDeps } from "./rsi/processor.ts";
import {
	createRuntimeControl,
	DbRuntimeReporter,
	handleReleaseActionJob,
	type RuntimeDeps,
	reconcileRuntimes,
} from "./runtime/processor.ts";
import { createRuntimeSpawner, ReleaseRuntimeSupervisor, type RuntimePortBroker } from "./runtime/supervisor.ts";
import { handleSnapshotRestoreJob, type SnapshotDeps } from "./snapshot/processor.ts";

const HEARTBEAT_INTERVAL_MS = 30_000;
const REAPER_INTERVAL_MS = 60_000;
/** Rollback/offline switch the runtime without a queue job; the query is a single indexed join. */
const RUNTIME_RECONCILE_INTERVAL_MS = 5_000;
const SHUTDOWN_FORCE_EXIT_MS = 20_000;
const PREVIEW_CONCURRENCY = 4;
const PUBLISH_CONCURRENCY = 1;

async function main(): Promise<void> {
	const env = loadWorkerEnv();
	const log = createLogger("worker");
	const { db, pool } = createDb(env.databaseUrl, {
		max: env.dbPoolMax,
		statementTimeoutMs: env.dbStatementTimeoutMs,
	});
	// The schema is owned by the api container's migrations; poll nb_settings up to 30s so a
	// worker that boots first waits instead of crash-looping on missing tables (taskbook §1).
	try {
		await waitForSchema(pool);
	} catch (error) {
		log.error("database schema not ready; exiting for container restart", { error: String(error) });
		throw error;
	}
	const redis = createRedis(env.redisUrl);
	const publisher = createRedis(env.redisUrl);
	const settingsSub = createRedis(env.redisUrl);
	const connections: Redis[] = [redis, publisher, settingsSub];
	const makeConnection = (): Redis => {
		const connection = createRedis(env.redisUrl);
		connections.push(connection);
		return connection;
	};
	const registry = new ShutdownRegistry();
	const events = new DbEventSink(db, publisher, log);
	// docker = declare deployment intent for platform-deployer; process = host node runtimes here.
	const processRuntime = hostsNodeRuntimes(env);

	log.info("starting", {
		piCliPath: env.piCliPath,
		platformExtPath: env.platformExtPath,
		workspacesDir: env.workspacesDir,
		releasesDir: env.releasesDir,
		publicBaseUrl: env.publicBaseUrl,
		runtimeMode: env.runtimeMode,
	});

	// Queue names carry the frozen "nb:" namespace via BullMQ's native prefix option, so redis
	// keys stay "nb:generation:*" — splitQueueName is the canonical split shared with platform-server.
	const generationSplit = splitQueueName(QUEUE_GENERATION);
	const publishSplit = splitQueueName(QUEUE_PUBLISH);
	const snapshotSplit = splitQueueName(QUEUE_SNAPSHOT);
	const rsiSplit = splitQueueName(QUEUE_RSI);
	const generationQueue = new Queue<GenerationJob>(generationSplit.name, {
		connection: makeConnection(),
		prefix: generationSplit.prefix,
	});
	// Producer handle for the publish queue. The worker only consumes it (publishWorker below), but the
	// orphan sweep needs to ask "does a job for this release still exist?" before failing the row.
	const publishQueue = new Queue<PublishJob | ReleaseActionJob>(publishSplit.name, {
		connection: makeConnection(),
		prefix: publishSplit.prefix,
	});

	const settings = await loadSettings(db);
	/**
	 * Effective generation lanes for THIS replica: the admin's platform-wide setting clamped by the
	 * operator's per-instance ceiling. WORKER_CONCURRENCY used to be parsed into env.workerConcurrency
	 * and then never read, so the compose knob did nothing and N replicas silently multiplied the
	 * admin's number by N on hardware sized for one. Note the multiplication is still there — this
	 * caps each replica, it does not make the setting cluster-wide; the platform-wide bound on
	 * in-flight turns is max_active_turns_per_user x users, enforced by the api's quota gate.
	 */
	const generationLanes = (wanted: number): number => Math.max(1, Math.min(env.workerConcurrency, wanted));
	// Previews (4100-4199) and published runtimes (4300-4399) share one allocator so a port handed
	// out to a starting child is never handed out twice before it binds.
	const allocator = new PortAllocator(netBindProbe("0.0.0.0"));
	const previewDeps: PreviewDeps = { env, db, redis, events, log: createLogger("preview"), registry, allocator };
	const runtimeLog = createLogger("runtime");
	// previewHost is WORKER_HOST: the address the api's /preview and (process-mode) /apps proxies
	// target. It is published as the deployment row's network_alias so the admin resources view can
	// show where a process-mode app actually runs.
	const runtimeReporter = new DbRuntimeReporter({ db, events, log: runtimeLog, workerHost: env.previewHost });
	const runtimePorts: RuntimePortBroker = {
		// process-mode publishes only; settings are re-read per allocation so admin range changes take
		// effect without a restart (explicit RELEASE_PORT_* env remains the operator override).
		allocate: async () => {
			const current = await loadSettings(db);
			const range = resolvePortRange(
				env.releasePortMin,
				env.releasePortMax,
				current.release_port_min,
				current.release_port_max,
			);
			return allocator.allocate(range.min, range.max);
		},
		release: (port) => allocator.release(port),
	};
	const runtimeSupervisor = new ReleaseRuntimeSupervisor({
		spawn: createRuntimeSpawner(),
		report: runtimeReporter,
		ports: runtimePorts,
		log: runtimeLog,
		register: (releaseId, kill) => registry.register({ kind: "runtime", id: releaseId, stop: () => kill("SIGKILL") }),
		// Graceful shutdown kills runtime children through the registry (not through stop()), so their
		// exit must not be reported as a crash or self-healed while the worker is exiting.
		isShuttingDown: () => registry.state.shuttingDown,
	});
	const runtimeDeps: RuntimeDeps = {
		env,
		db,
		events,
		log: runtimeLog,
		allocator,
		supervisor: runtimeSupervisor,
		reporter: runtimeReporter,
	};
	const publishDeps: PublishDeps = {
		env,
		db,
		redis,
		events,
		log: createLogger("publish"),
		runtime: createRuntimeControl(runtimeDeps),
	};
	const snapshotDeps: SnapshotDeps = {
		env,
		db,
		redis,
		events,
		log: createLogger("snapshot"),
	};
	const previewManager = new PreviewManager();
	// Preview backend hot-restart coordinator (fix item 1, 2026-09): turn-runner funnels backend/
	// file writes (debounce) and turn settlements (safety net) into restartPreviewBackend calls,
	// sharing the same manager/ports as the preview queue processor. Built BEFORE generationDeps so
	// the runner holds the hooks; a restart borrows the live TrackedPreview entry and re-checks the
	// row itself (race guards live in processor.ts).
	const backendRestarts = createBackendRestartCoordinator({
		preview: previewDeps,
		manager: previewManager,
		restart: restartPreviewBackend,
	});
	const generationDeps: TurnRunDeps = {
		env,
		db,
		redis,
		events,
		generationQueue,
		log: createLogger("generation"),
		registry,
		previewRestarts: backendRestarts,
		reviewVisual: reviewBuiltApp,
	};

	const generationWorker = new Worker<GenerationJob>(generationSplit.name, createGenerationProcessor(generationDeps), {
		connection: makeConnection(),
		concurrency: generationLanes(settings.generation_concurrency),
		prefix: generationSplit.prefix,
	});
	// Two preview queues, one processor (mirrors the deployer): the intake queue carries new starts
	// (the claiming worker hosts the preview and stamps nb_previews.node_id), while this node's own
	// queue carries the stop/client-log jobs the api routes here because the row's children run in
	// THIS process tree. On a single node the node queue stays empty.
	const previewQueueNames = [...new Set([QUEUE_PREVIEW, previewQueueName(env.nodeId)])];
	const previewWorkers = previewQueueNames.map((fullName) => {
		const split = splitQueueName(fullName);
		return new Worker<PreviewJob>(
			split.name,
			async (job: Job<PreviewJob>) => {
				await handlePreviewJob(previewDeps, previewManager, job.data);
			},
			{ connection: makeConnection(), concurrency: PREVIEW_CONCURRENCY, prefix: split.prefix },
		);
	});
	const publishWorker = new Worker<PublishJob | ReleaseActionJob>(
		publishSplit.name,
		async (job: Job<PublishJob | ReleaseActionJob>) => {
			// QUEUE_PUBLISH carries two frozen contracts: PublishJob (job name "publish") and the F7
			// runtime command ReleaseActionJob ("release-action", ratified 2026-09-15 with L2).
			if (job.name === RELEASE_ACTION_JOB_NAME) {
				await handleReleaseActionJob(runtimeDeps, job.data as ReleaseActionJob);
				return;
			}
			await handlePublishJob(publishDeps, job.data as PublishJob);
		},
		{ connection: makeConnection(), concurrency: PUBLISH_CONCURRENCY, prefix: publishSplit.prefix },
	);
	const rsiQueue = new Queue<RsiJob>(rsiSplit.name, { connection: makeConnection(), prefix: rsiSplit.prefix });
	const snapshotWorker = new Worker<SnapshotRestoreJob>(
		snapshotSplit.name,
		async (job: Job<SnapshotRestoreJob>) => {
			await handleSnapshotRestoreJob(snapshotDeps, job.data);
		},
		// 1: a restore wipes and re-extracts the workspace, which must never overlap another restore.
		// The handler itself acquires the per-project workspace lock, so a turn (which holds that
		// lock) can never race the swap even if the api's busy check passed at enqueue time.
		{ connection: makeConnection(), concurrency: 1, prefix: snapshotSplit.prefix },
	);
	const rsiDeps: RsiDeps = { env, db, log: createLogger("rsi"), rsiQueue };
	const rsiWorker = new Worker<RsiJob>(
		rsiSplit.name,
		async (job: Job<RsiJob>) => {
			await handleRsiJob(rsiDeps, job.data);
		},
		// 1: RSI 评估是重任务（引擎+构建），不能并行压垮 worker。
		{ connection: makeConnection(), concurrency: 1, prefix: rsiSplit.prefix },
	);
	for (const worker of [generationWorker, ...previewWorkers, publishWorker, snapshotWorker, rsiWorker]) {
		worker.on("error", (error: unknown) => log.error("bullmq worker error", { error: String(error) }));
		worker.on("failed", (job: Job | undefined, error: Error) =>
			log.warn("job failed", { queue: job?.queueName, jobId: job?.id, error: error.message }),
		);
	}
	log.info("workers running", {
		generation: generationLanes(settings.generation_concurrency),
		generationRequested: settings.generation_concurrency,
		generationCeiling: env.workerConcurrency,
		preview: PREVIEW_CONCURRENCY,
		publish: PUBLISH_CONCURRENCY,
	});

	// Heartbeat file for the docker healthcheck.
	const touchHeartbeat = (): void => {
		writeFile(env.heartbeatFile, `${new Date().toISOString()}\n`).catch((error: unknown) =>
			log.warn("heartbeat write failed", { error: String(error) }),
		);
	};
	touchHeartbeat();
	const heartbeatTimer = setInterval(touchHeartbeat, HEARTBEAT_INTERVAL_MS);

	// Admin console changes to nb_settings take effect without a restart (architecture §9).
	await settingsSub.subscribe(SETTINGS_CHANNEL);
	settingsSub.on("message", () => {
		loadSettings(db)
			.then((fresh) => {
				const lanes = generationLanes(fresh.generation_concurrency);
				if (lanes !== generationWorker.concurrency) {
					generationWorker.concurrency = lanes;
					log.info("generation concurrency updated", {
						concurrency: lanes,
						requested: fresh.generation_concurrency,
						ceiling: env.workerConcurrency,
					});
				}
			})
			.catch((error: unknown) => log.warn("settings reload failed", { error: String(error) }));
	});

	// Periodic durability sweep (every 60s): idle-preview reaper + orphan-turn recovery. Orphan
	// recovery must run periodically, not only at startup: stale QUEUED turns (BullMQ job lost to a
	// ghost consumer on shared redis, flush, or removal) are otherwise a black hole. Both scans are
	// safe under multiple worker replicas (sweep NX lock + recovery-jobId dedupe, see
	// generation/orphan.ts header; preview stale-starting uses the per-process tracked map + row age).
	let sweepInFlight = false;
	const runSweep = async (): Promise<void> => {
		if (sweepInFlight) return; // never overlap sweeps
		sweepInFlight = true;
		try {
			await reapIdlePreviews(previewDeps, previewManager);
			const orphan = await recoverOrphanTurns({ db, redis, events, generationQueue, log });
			if (orphan.scanned > 0) log.info("periodic orphan sweep", orphan);
			const orphanReleases = await recoverOrphanReleases({ ...publishDeps, publishQueue });
			if (orphanReleases.scanned > 0) log.info("periodic publish orphan sweep", orphanReleases);
		} catch (error) {
			log.warn("periodic sweep failed", { error: String(error) });
		} finally {
			sweepInFlight = false;
		}
	};
	// B15: previews from a previous worker process are dead on arrival — fail their rows before
	// serving anything so users see 重新启动预览 instead of proxy 502s.
	const orphanedPreviews = await failOrphanedPreviewsOnBoot(previewDeps);
	if (orphanedPreviews > 0) log.warn("failed orphaned previews from previous worker life", { orphanedPreviews });
	const reaperTimer = setInterval(() => void runSweep(), REAPER_INTERVAL_MS);

	// Immediate orphan recovery at startup for turns stranded by a previous crash (ws3 spec §1).
	recoverOrphanTurns({ db, redis, events, generationQueue, log })
		.then((result) => log.info("startup orphan recovery done", result))
		.catch((error: unknown) => log.error("startup orphan recovery failed", { error: String(error) }));

	// Runtime self-heal at startup (taskbook §4): active node releases whose row still claims a live
	// runtime are re-started. Never blocks startup — a failing app must not keep the worker down.
	// docker mode has no process runtime to heal: the deployer's own 30s reconciler converges on
	// nb_deployments, so neither the boot pass nor the periodic sweep is scheduled here.
	let runtimeReconcileTimer: NodeJS.Timeout | null = null;
	if (processRuntime) {
		void reconcileRuntimes(runtimeDeps, "boot")
			.then((summary) => log.info("startup runtime reconcile done", summary))
			.catch((error: unknown) => log.error("startup runtime reconcile failed", { error: String(error) }));

		// Periodic runtime reconcile (rollback switch, offline stop, stale row cleanup, missing process).
		let reconcileInFlight = false;
		runtimeReconcileTimer = setInterval(() => {
			if (reconcileInFlight) return;
			reconcileInFlight = true;
			reconcileRuntimes(runtimeDeps, "periodic")
				.catch((error: unknown) => log.warn("periodic runtime reconcile failed", { error: String(error) }))
				.finally(() => {
					reconcileInFlight = false;
				});
		}, RUNTIME_RECONCILE_INTERVAL_MS);
	} else {
		log.info("process runtime supervision disabled: deployments are reconciled by the deployer", {
			runtimeMode: env.runtimeMode,
		});
	}

	let closed = false;
	const shutdown = async (signal: string): Promise<void> => {
		if (closed) return;
		closed = true;
		log.info(`shutting down (${signal})`);
		registry.state.shuttingDown = true;
		const forceTimer = setTimeout(() => {
			log.error("graceful shutdown timed out; forcing exit");
			process.exit(1);
		}, SHUTDOWN_FORCE_EXIT_MS);
		clearInterval(heartbeatTimer);
		clearInterval(reaperTimer);
		if (runtimeReconcileTimer !== null) clearInterval(runtimeReconcileTimer);
		try {
			// kill engines/previews/runtimes first so active processors return quickly; running turns
			// stay in running/waiting_user with an expiring lease and get requeued by orphan recovery.
			// Runtime rows are intentionally left at their last state: the next worker boot treats
			// them as rebuildable state and restarts the active node releases (taskbook §4).
			await registry.stopAll();
			await Promise.allSettled([
				generationWorker.close(),
				...previewWorkers.map((worker) => worker.close()),
				publishWorker.close(),
				snapshotWorker.close(),
				rsiWorker.close(),
				rsiQueue.close(),
			]);
			settingsSub.removeAllListeners();
			await pool.end();
		} catch (error) {
			log.error("shutdown error", { error: String(error) });
		}
		for (const connection of connections) {
			try {
				connection.disconnect();
			} catch {
				// best effort
			}
		}
		clearTimeout(forceTimer);
		log.info("shutdown complete");
		process.exit(0);
	};
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
	process.on("unhandledRejection", (reason: unknown) => {
		log.error("unhandled rejection", { reason: String(reason) });
	});
}

main().catch((error: unknown) => {
	console.error("[worker] fatal startup error:", error);
	process.exit(1);
});
