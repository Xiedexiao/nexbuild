// Real-infrastructure assembly: pg pool + drizzle, ioredis, BullMQ producers, repositories,
// flows, settings store and the api-key vault — everything AppDeps needs at runtime.
// Route-level tests build AppDeps from fakes instead (test/helpers/fakes.ts).

import { PLATFORM_SHARED_VERSION, SETTINGS_CHANNEL } from "@nexbuild/platform-shared";
import type { ProjectRow } from "@nexbuild/platform-shared/schema";
import { Redis as IORedis } from "ioredis";
import { APP_SLUG_CACHE_MAX_ENTRIES, APP_SLUG_CACHE_TTL_MS } from "../apps/serve.ts";
import type { ServerConfig } from "../config.ts";
import { createDbHandle, type DbHandle } from "../db.ts";
import type { AppDeps } from "../deps.ts";
import { createTtlCache } from "../lib/cache.ts";
import { createApiKeyVault } from "../lib/crypto.ts";
import { createDeployerClient } from "../lib/deployer.ts";
import { createRedisIdempotencyStore } from "../lib/idempotency.ts";
import { createMetrics } from "../lib/metrics.ts";
import { createQueueHub } from "../lib/queues.ts";
import { parseRedisUrl, type RedisSubscriberHandle, wrapRedis } from "../lib/redis.ts";
import { createSettingsStore } from "../lib/settings.ts";
import { createSseRegistry } from "../lib/sse.ts";
import { createUsageRecorder } from "../lib/usage-recorder.ts";
import { createPgRepositories } from "../repos/pg.ts";
import { createPgFlows } from "../repos/pg-flows.ts";

export interface ServerRuntime {
	deps: AppDeps;
	handle: DbHandle;
	redisClient: IORedis;
	/** Boot-time infrastructure check: throws when pg or redis is unreachable. */
	healthFailFast(): Promise<void>;
	close(): Promise<void>;
}

/** How long boot waits for Redis to become ready before giving up (docker restart retries). */
export const REDIS_BOOT_TIMEOUT_MS = 30_000;
const REDIS_BOOT_PROBE_INTERVAL_MS = 500;
/** How often the pg-pool and SSE gauges are sampled for /metrics. */
const GAUGE_SAMPLE_INTERVAL_MS = 10_000;

export function createRuntime(config: ServerConfig): ServerRuntime {
	const handle = createDbHandle(config.databaseUrl, {
		max: config.dbPoolMax,
		statementTimeoutMs: config.dbStatementTimeoutMs,
		connectionTimeoutMillis: config.dbAcquireTimeoutMs,
		idleTimeoutMillis: config.dbIdleTimeoutMs,
	});
	const redisEndpoint = parseRedisUrl(config.redisUrl);
	const redisClient = new IORedis({
		host: redisEndpoint.host,
		port: redisEndpoint.port,
		username: redisEndpoint.username,
		password: redisEndpoint.password,
		db: redisEndpoint.db,
		tls: redisEndpoint.tls,
		maxRetriesPerRequest: 3,
		// Fail fast instead of buffering: with the offline queue enabled a Redis outage makes every
		// request pile an unbounded number of commands into process memory and hang until they are
		// drained. Rejecting immediately turns the outage into 5xx responses the load balancer can
		// route around. healthFailFast below covers the boot-time connect race this creates.
		enableOfflineQueue: false,
	});
	redisClient.on("error", (error: Error) => {
		console.error("[redis] error:", error.message);
	});

	const redis = wrapRedis(redisClient);
	const repos = createPgRepositories(handle.db);
	const flows = createPgFlows(handle.db);
	const settingsStore = createSettingsStore(repos.settings, redis);
	const metrics = createMetrics();
	metrics.setReplicaInfo(PLATFORM_SHARED_VERSION, config.runtimeMode);

	const deps: AppDeps = {
		config,
		redis,
		idempotency: createRedisIdempotencyStore(redisClient),
		queues: createQueueHub(redisEndpoint),
		settingsStore,
		sseRegistry: createSseRegistry(),
		repos,
		deployer: createDeployerClient({
			baseUrl: config.deployerInternalUrl,
			timeoutMs: config.deployerTimeoutMs,
			internalToken: config.deployerInternalToken,
		}),
		flows,
		vault: createApiKeyVault(config.encryptionSecret),
		appSlugCache: createTtlCache<string, ProjectRow>({
			ttlMs: APP_SLUG_CACHE_TTL_MS,
			maxEntries: APP_SLUG_CACHE_MAX_ENTRIES,
		}),
		usage: createUsageRecorder(repos),
		metrics,
		health: {
			async db() {
				await handle.pool.query("SELECT 1");
			},
			async redis() {
				const pong = await redis.ping();
				if (pong !== "PONG") throw new Error(`unexpected redis ping reply: ${pong}`);
			},
		},
	};

	// Cross-replica settings invalidation. The store caches for 5s and `update()` clears only the
	// LOCAL cache, so a replica that did not serve the admin's PUT would keep answering stale values
	// for the rest of that window — including registration_enabled, a security switch. The workers
	// already subscribe to this channel for concurrency retuning; this makes the api replicas join.
	let settingsWatcher: RedisSubscriberHandle | null = null;
	const settingsWatchReady = (async () => {
		const subscriber = await redis.subscriber();
		subscriber.onMessage(() => settingsStore.invalidate());
		await subscriber.subscribe(SETTINGS_CHANNEL);
		settingsWatcher = subscriber;
	})().catch((error: unknown) => {
		// Not fatal: the 5s TTL still bounds staleness, so serve traffic rather than crash-loop.
		console.error("[settings watcher] subscribe failed:", error);
	});

	// Gauges are sampled rather than pushed: pool saturation and live stream count are only meaningful
	// as a time series, and a timer costs nothing on the request path.
	const gaugeTimer = setInterval(() => {
		metrics.setPool({
			total: handle.pool.totalCount,
			available: handle.pool.idleCount,
			waiting: handle.pool.waitingCount,
		});
		metrics.setSseConnections(deps.sseRegistry.size);
		// Queue depths cost four Redis round trips, so they ride the same timer instead of the request
		// path. A Redis blip must not kill the scrape loop, hence the swallowed rejection.
		void deps.queues
			.depths()
			.then((depths) => {
				for (const [queue, states] of Object.entries(depths)) {
					for (const [state, count] of Object.entries(states)) {
						if (typeof count === "number") metrics.setQueueDepth(queue, state, count);
					}
				}
			})
			.catch(() => {});
	}, GAUGE_SAMPLE_INTERVAL_MS);
	gaugeTimer.unref();

	return {
		deps,
		handle,
		redisClient,
		async healthFailFast() {
			await deps.health.db();
			await waitForRedis(deps.health.redis, REDIS_BOOT_TIMEOUT_MS);
		},
		async close() {
			clearInterval(gaugeTimer);
			await deps.usage.close();
			await settingsWatchReady;
			await settingsWatcher?.close();
			await deps.queues.close();
			await redis.closeSubscriber?.();
			try {
				await redisClient.quit();
			} catch {
				redisClient.disconnect();
			}
			await handle.close();
		},
	};
}

/**
 * Poll the redis probe until it succeeds or the budget is spent. Needed because the client is
 * created with enableOfflineQueue=false: ioredis connects lazily, so the very first ping can be
 * rejected while the socket is still handshaking even though Redis is perfectly healthy.
 */
export async function waitForRedis(probe: () => Promise<void>, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastError: unknown = null;
	for (;;) {
		try {
			await probe();
			return;
		} catch (error) {
			lastError = error;
			if (Date.now() >= deadline) break;
			await new Promise((resolve) => setTimeout(resolve, REDIS_BOOT_PROBE_INTERVAL_MS));
		}
	}
	throw new Error(`redis not reachable within ${Math.round(timeoutMs / 1000)}s: ${String(lastError)}`);
}
