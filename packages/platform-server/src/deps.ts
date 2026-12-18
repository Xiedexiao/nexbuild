// Shared application dependencies threaded through route modules. Routes depend only on
// injectable interfaces (repos/flows/queues/redis/settings); the real drizzle/pg/ioredis/bullmq
// implementations are assembled in db/connect.ts. Db/Tx types stay here for the pg layer.
import type * as schema from "@nexbuild/platform-shared/schema";
import type { ProjectRow } from "@nexbuild/platform-shared/schema";
import type { NodePgDatabase } from "drizzle-orm/node-postgres";
import type { ServerConfig } from "./config.ts";
import type { TtlCache } from "./lib/cache.ts";
import type { ApiKeyVault } from "./lib/crypto.ts";
import type { DeployerClient } from "./lib/deployer.ts";
import type { PlatformFlows } from "./lib/flows.ts";
import type { IdempotencyRedis } from "./lib/idempotency.ts";
import type { PlatformMetrics } from "./lib/metrics.ts";
import type { QueueHub } from "./lib/queues.ts";
import type { RedisLike } from "./lib/redis.ts";
import type { SettingsStore } from "./lib/settings.ts";
import type { SseRegistry } from "./lib/sse.ts";
import type { UsageRecorder } from "./lib/usage-recorder.ts";
import type { Repositories } from "./repos/types.ts";

export type Db = NodePgDatabase<typeof schema>;
/** Transaction handle type derived from Db.transaction's callback parameter. */
export type Tx = Parameters<Parameters<Db["transaction"]>[0]>[0];

export interface RedisEndpoint {
	host: string;
	port: number;
	username?: string;
	password?: string;
	db?: number;
	tls?: Record<string, never>;
}

/** Infrastructure liveness probes for GET /health/ready (throw when unavailable). */
export interface HealthProbes {
	db(): Promise<void>;
	redis(): Promise<void>;
}

export interface AppDeps {
	config: ServerConfig;
	/** General-purpose redis surface: rate limits, cancel flags, PUBLISH, SSE subscribers. */
	redis: RedisLike;
	/** Idempotency-Key store backed by the main redis connection. */
	idempotency: IdempotencyRedis;
	/** BullMQ producers for the three platform queues. */
	queues: QueueHub;
	settingsStore: SettingsStore;
	sseRegistry: SseRegistry;
	/** Single injectable data-access seam (drizzle/pg implementation in repos/). */
	repos: Repositories;
	/** Read-through client for platform-deployer's internal HTTP surface (resources/logs/data). */
	deployer: DeployerClient;
	/** Multi-row transactional flows (project creation, turn enqueue, queued-turn cancel). */
	flows: PlatformFlows;
	/** Provider api-key encrypt/decrypt/mask bound to the configured master secret. */
	vault: ApiKeyVault;
	/**
	 * slug -> project cache for /apps/{slug}/*. Per app instance, not module scope: a published app's
	 * page load issues dozens of asset requests that all resolve the same row, and that row only
	 * changes on rename/archive/publish. See apps/serve.ts for the TTL and the invalidation sites.
	 */
	appSlugCache: TtlCache<string, ProjectRow>;
	/** Buffered request counters of published apps, periodically upserted into nb_app_usage_daily. */
	usage: UsageRecorder;
	/** Prometheus counters/gauges for this replica, exposed at the internal-only GET /metrics. */
	metrics: PlatformMetrics;
	health: HealthProbes;
}
