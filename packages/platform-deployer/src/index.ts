// @nexbuild/platform-deployer — entrypoint (specs/zhida/20-deployment.md §2).
//
// One process owns every Docker interaction of the platform:
//   - consumes QUEUE_DEPLOY (NB_DEPLOY_CONCURRENCY lanes) and executes the deployment commands
//   - runs a 30s reconciler (desired state in nb_deployments vs. what Docker actually reports), gated
//     on a Redis lease so a second instance on the same daemon never sweeps concurrently
//   - serves the read-only internal API used by platform-server for resources/logs/app data
//   - keeps /tmp/nb-deployer-alive fresh for the compose healthcheck
// The Docker socket is mounted here and nowhere else; privileges are dropped to the platform uid
// right after joining the socket's group.
import { randomUUID } from "node:crypto";
import { writeFile } from "node:fs/promises";
import { type DeploymentJob, deployQueueName, QUEUE_DEPLOY, splitQueueName } from "@nexbuild/platform-shared";
import { type Job, Queue, Worker } from "bullmq";
import type { Redis } from "ioredis";
import { ReconcileLeader, reconcileLeaderTtlMs } from "./deploy/leader.ts";
import { KeyedLock, Semaphore } from "./deploy/locks.ts";
import { upsertNodeHeartbeat } from "./deploy/nodes.ts";
import type { DeployerDeps } from "./deploy/operations.ts";
import { createDeploymentProcessor } from "./deploy/processor.ts";
import { Reconciler } from "./deploy/reconcile.ts";
import { countOnlineForNode } from "./deploy/state.ts";
import { DockerEngine } from "./docker/engine.ts";
import { createInternalApi } from "./http/server.ts";
import { createDb, waitForDeploySchema } from "./lib/db.ts";
import { loadDeployerEnv } from "./lib/env.ts";
import { DbEventSink } from "./lib/events.ts";
import { createLogger } from "./lib/log.ts";
import { resolveAppDataHostDir } from "./lib/paths.ts";
import { describeSocketAccess, dropPrivilegesForDockerSocket } from "./lib/privileges.ts";
import { createRedis } from "./lib/redis.ts";

const HEARTBEAT_INTERVAL_MS = 30_000;
const SHUTDOWN_FORCE_EXIT_MS = 20_000;
const ENGINE_NEGOTIATE_ATTEMPTS = 5;
const ENGINE_NEGOTIATE_DELAY_MS = 3_000;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

async function main(): Promise<void> {
	const env = loadDeployerEnv();
	const log = createLogger("deployer");
	const privilege = dropPrivilegesForDockerSocket({ socketPath: env.dockerSocket, log });
	log.info("privileges resolved", privilege);

	const engine = new DockerEngine({ socketPath: env.dockerSocket, log: createLogger("docker") });
	const socketProblem = describeSocketAccess(env.dockerSocket);
	if (socketProblem !== null) {
		// fail fast: no heartbeat file, no queue consumer, healthcheck stays red until this is fixed
		throw new Error(socketProblem);
	}
	let negotiated = false;
	for (let attempt = 1; attempt <= ENGINE_NEGOTIATE_ATTEMPTS; attempt++) {
		try {
			const version = await engine.negotiate();
			log.info("docker engine connected", {
				socket: env.dockerSocket,
				version: version.Version,
				apiVersion: version.ApiVersion,
			});
			negotiated = true;
			break;
		} catch (error) {
			log.warn("docker engine not reachable", { attempt, error: String(error) });
			await sleep(ENGINE_NEGOTIATE_DELAY_MS);
		}
	}
	if (!negotiated) {
		throw new Error(
			`cannot reach the Docker Engine at ${env.dockerSocket} after ${ENGINE_NEGOTIATE_ATTEMPTS} attempts. ` +
				"Mount the socket into this container (compose does; DOCKER_SOCKET_HOST overrides the host path). " +
				"Compose starts this container as root so the process can join the socket's group itself " +
				"(privileges.ts); if you overrode that (NB_DEPLOYER_DROP_PRIVS=0 or a custom user), grant the " +
				"group via group_add. Otherwise stop the deployer service when the platform runs without Docker.",
		);
	}

	// App data is a HOST bind (deploy/data/apps), so the Engine needs an absolute host path. It is
	// either configured explicitly or derived from this container's own /data/apps mount — never
	// guessed from the cwd, which differs between `cd deploy && docker compose …` and the documented
	// root-level `docker compose -f deploy/docker-compose.yml …` form.
	env.appDataHostDir = await resolveAppDataHostDir(env, engine, log);
	log.info("app data host directory resolved", { hostDir: env.appDataHostDir, containerDir: env.appDataContainerDir });

	const { db, pool } = createDb(env.databaseUrl, {
		max: env.dbPoolMax,
		statementTimeoutMs: env.dbStatementTimeoutMs,
	});
	// `redis` is this process' own command connection (the reconcile lease lives on it); `publisher`
	// is kept separate because a pub/sub connection must not carry request traffic.
	const redis = createRedis(env.redisUrl);
	const publisher = createRedis(env.redisUrl);
	const connections: Redis[] = [redis, publisher];
	const locks = new KeyedLock();
	const deps: DeployerDeps = {
		env,
		db,
		engine,
		events: new DbEventSink(db, publisher, log),
		log,
		// Builds are gated separately from queue concurrency: see Semaphore and env.buildConcurrency.
		buildGate: new Semaphore(env.buildConcurrency),
	};

	const api = createInternalApi({ ...deps, locks });
	await api.start();

	const touchHeartbeat = (): void => {
		writeFile(env.heartbeatFile, `${new Date().toISOString()}\n`).catch((error: unknown) =>
			log.warn("heartbeat write failed", { error: String(error) }),
		);
	};
	touchHeartbeat();
	const heartbeatTimer = setInterval(touchHeartbeat, HEARTBEAT_INTERVAL_MS);

	// platform-server owns migrations; wait (without a deadline) for nb_deployments so commands stay
	// queued in Redis instead of failing while the schema is still missing.
	await waitForDeploySchema(pool, {
		onRetry: (attempt, error) => {
			if (attempt === 1 || attempt % 12 === 0) {
				log.warn("waiting for nb_deployments (platform-server migration 0003)", { attempt, error });
			}
		},
	});
	log.info("deployment schema ready");

	// Node registry (nb_deploy_nodes): on its OWN timer, not inside the reconcile loop, so a
	// queue-only instance (NB_RECONCILE_ENABLED=0) still stays registered and schedulable.
	const beatNode = async (): Promise<void> => {
		try {
			await upsertNodeHeartbeat(db, {
				nodeId: env.nodeId,
				apiUrl: env.nodeApiUrl,
				deployerUrl: env.nodeDeployerUrl,
				capacity: env.nodeCapacity,
				activeDeployments: await countOnlineForNode(db, env.nodeId),
			});
		} catch (error) {
			// non-fatal: nb_deploy_nodes may not exist yet while an older api is still migrating, and a
			// missed beat only makes this node look stale until the next one lands
			log.warn("node heartbeat failed", { nodeId: env.nodeId, error: String(error) });
		}
	};
	await beatNode();
	const nodeTimer = setInterval(() => void beatNode(), env.nodeHeartbeatMs);
	log.info("node registered", {
		nodeId: env.nodeId,
		apiUrl: env.nodeApiUrl,
		deployerUrl: env.nodeDeployerUrl,
		capacity: env.nodeCapacity,
		heartbeatMs: env.nodeHeartbeatMs,
	});

	// Placement needs a way to hand a job to the node that owns it: the intake queue delivers to
	// whichever deployer happens to be free, but a command for an already-placed deployment can only run
	// where that container and its app data live. One Queue per target node, created lazily.
	const forwardQueues = new Map<string, Queue<DeploymentJob>>();
	const forwardToNode = async (nodeId: string, job: DeploymentJob): Promise<void> => {
		let queue = forwardQueues.get(nodeId);
		if (queue === undefined) {
			const target = splitQueueName(deployQueueName(nodeId));
			queue = new Queue<DeploymentJob>(target.name, {
				connection: createRedis(env.redisUrl),
				prefix: target.prefix,
			});
			forwardQueues.set(nodeId, queue);
			connections.push(queue.opts.connection as Redis);
		}
		await queue.add(job.action, job);
	};

	// Two queues, one processor: the intake queue (QUEUE_DEPLOY — unplaced work, whoever picks it up
	// claims it) and this node's own queue (work that must run here). Sharing the processor means both
	// paths apply the same placement rules and the same per-deployment KeyedLock.
	//
	// env.deployConcurrency (NB_DEPLOY_CONCURRENCY) is the number of lanes per queue. The lanes are
	// CROSS-deployment: they let different projects build/restart at the same time, which is the point
	// (one 15 min image build used to park every other command behind it). Two commands for the SAME
	// deployment cannot overlap — the processor takes KeyedLock on the deployment id around the whole
	// job, and every reconciler repair takes the same lock — so opening the lanes cannot make one
	// project be deployed twice. Cross-process duplication is already handled by claimDeploymentNode's
	// atomic `UPDATE ... WHERE node_id IS NULL` plus the forward-to-owner path.
	//
	// On a single node this node's own queue stays empty: claimDeploymentNode can only return "other"
	// when some OTHER node owns the row, which cannot happen with one node. Effective concurrency there
	// is therefore env.deployConcurrency; in a cluster both queues can be busy, so the ceiling is 2x it.
	const processor = createDeploymentProcessor({ ...deps, locks, forwardToNode });
	const queueNames = [...new Set([QUEUE_DEPLOY, deployQueueName(env.nodeId)])];
	const workers = queueNames.map((fullName) => {
		const split = splitQueueName(fullName);
		const consumer = new Worker<DeploymentJob>(split.name, processor, {
			connection: createRedis(env.redisUrl),
			concurrency: env.deployConcurrency,
			prefix: split.prefix,
		});
		connections.push(consumer.opts.connection as Redis);
		consumer.on("error", (error: unknown) =>
			log.error("bullmq worker error", { queue: fullName, error: String(error) }),
		);
		consumer.on("failed", (job: Job<DeploymentJob> | undefined, error: Error) =>
			log.warn("deploy job failed", {
				queue: fullName,
				jobId: job?.id,
				action: job?.data.action,
				error: error.message,
			}),
		);
		consumer.on("completed", (job: Job<DeploymentJob>) =>
			log.info("deploy job completed", { queue: fullName, jobId: job?.id, action: job?.data.action }),
		);
		return consumer;
	});
	log.info("queue consumers running", {
		queues: queueNames,
		nodeId: env.nodeId,
		concurrency: env.deployConcurrency,
	});

	// Reconcile leader election (deploy/leader.ts). The lease is per node id because that is what
	// identifies "this Docker daemon + this app data directory"; every instance sharing one daemon
	// shares one node id and therefore one election. Only the lease holder sweeps — the others stay
	// queue consumers, which is safe without any lock because BullMQ delivers a job once and
	// claimDeploymentNode awards an unplaced deployment to exactly one node.
	const leader = new ReconcileLeader({
		redis,
		nodeId: env.nodeId,
		instanceId: randomUUID(),
		ttlMs: reconcileLeaderTtlMs(env.reconcileIntervalMs),
		log,
	});
	const reconciler = new Reconciler(
		{ ...deps, locks },
		{
			intervalMs: env.reconcileIntervalMs,
			maxFailures: env.reconcileMaxFailures,
			backoffMs: env.reconcileBackoffMs,
			leaderGate: () => leader.refresh(),
		},
	);
	if (env.reconcileEnabled) {
		// keep-alive renews the lease on its own timer: one pass can outlive the TTL when a repair
		// triggers an image build, and a lease that lapses mid-pass would let a standby sweep alongside
		leader.startKeepAlive();
		reconciler.start();
		void reconciler
			.runIfLeader("boot")
			.then((summary) => {
				if (summary !== null) log.info("boot reconcile done", summary);
			})
			.catch((error: unknown) => log.error("boot reconcile failed", { error: String(error) }));
	} else {
		// NB_RECONCILE_ENABLED=0: queue actions only, an explicit override for maintenance or for a
		// deliberately passive instance. It is no longer the switch that protects a second instance on
		// the same Docker engine — the leader lease above does that — so forgetting it now costs a
		// standby reconciler instead of the other instance's containers.
		log.warn("reconciler disabled by NB_RECONCILE_ENABLED=0 (queue consumer only)");
	}

	let closed = false;
	const shutdown = async (signal: string): Promise<void> => {
		if (closed) return;
		closed = true;
		log.info(`shutting down (${signal})`);
		const forceTimer = setTimeout(() => {
			log.error("graceful shutdown timed out; forcing exit");
			process.exit(1);
		}, SHUTDOWN_FORCE_EXIT_MS);
		clearInterval(heartbeatTimer);
		clearInterval(nodeTimer);
		reconciler.stop();
		// hand the reconcile lease back so a standby can take over immediately instead of after the TTL
		await leader.release();
		try {
			await api.stop();
			for (const consumer of workers) await consumer.close();
			for (const queue of forwardQueues.values()) await queue.close();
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
	process.on("unhandledRejection", (reason: unknown) => log.error("unhandled rejection", { reason: String(reason) }));
}

main().catch((error: unknown) => {
	console.error("[deployer] fatal startup error:", error);
	process.exit(1);
});
