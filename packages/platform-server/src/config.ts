// Environment configuration for the platform-server process.
import {
	APP_RUNTIME_PORT,
	DEFAULT_DEPLOY_NODE_ID,
	DEFAULT_RELEASES_DIR,
	DEFAULT_SETTINGS,
	DEFAULT_WORKSPACES_DIR,
} from "@nexbuild/platform-shared";
import { API_RATE_MAX_REQUESTS, LOGIN_RATE_MAX_ATTEMPTS } from "./lib/ratelimit.ts";

/**
 * How published applications are served by /apps/{slug}/*:
 * - "docker"  (default, v3): reverse-proxy the deploy-managed container `http://{containerName}:3000`
 *   on the runtime network; the app runtime image owns static files AND its own /api/*.
 * - "process" (explicit fallback for Docker-less environments/CI): keep the v1/v2 behaviour — serve
 *   the active release artifact from the releases volume and proxy node-kind backends to the worker.
 */
export type RuntimeMode = "docker" | "process";

/** Internal HTTP surface of platform-deployer (resources/logs read-through). */
export const DEFAULT_DEPLOYER_INTERNAL_URL = "http://deployer:8090";
export const DEFAULT_DEPLOYER_TIMEOUT_MS = 8000;

/**
 * Postgres pool sizing. Total server-side connections = replicas x dbPoolMax, so this must stay
 * below `max_connections` minus what the worker/deployer pools and superusers need. With the
 * default of 10 a Postgres at its stock max_connections=100 saturates at roughly 9 api replicas —
 * raise DATABASE_POOL_MAX only together with max_connections or a transaction-pooling proxy.
 */
export const DEFAULT_DB_POOL_MAX = 10;
/** Server-side statement timeout; a slow query otherwise pins a pool slot forever. 0 disables. */
export const DEFAULT_DB_STATEMENT_TIMEOUT_MS = 30_000;
/** Waiting longer than this for a free pool connection fails the request instead of queueing. */
export const DEFAULT_DB_ACQUIRE_TIMEOUT_MS = 10_000;
export const DEFAULT_DB_IDLE_TIMEOUT_MS = 30_000;

/** Per-replica cap on concurrent SSE streams (0 disables the cap). */
export const DEFAULT_MAX_SSE_CONNECTIONS = 5_000;

export interface ServerConfig {
	host: string;
	port: number;
	databaseUrl: string;
	redisUrl: string;
	/** Master secret: signs JWTs (HS256) and derives the provider api-key AES-256-GCM key via HKDF. */
	jwtSecret: string;
	workspacesDir: string;
	releasesDir: string;
	bootstrapAdminUsername: string;
	/** null (unset/empty): first boot skips admin creation; production exits 1 (frozen seed rule). */
	bootstrapAdminPassword: string | null;
	publicBaseUrl: string;
	/** Hostname of the worker container (preview reverse proxy + node-kind release proxy). */
	workerHost: string;
	logLevel: string;
	nodeEnv: string;
	/** /apps serving switch; see RuntimeMode. */
	runtimeMode: RuntimeMode;
	/** Base URL of the deployer internal API used for the admin resources/logs read-through. */
	deployerInternalUrl: string;
	/** Shared token for the deployer's /internal/* endpoints; empty = network isolation only. */
	deployerInternalToken: string;
	/**
	 * This replica's own node id (NB_NODE_ID). A deployment placed on a DIFFERENT node cannot be
	 * reached by container name — the name only resolves on that node's runtime network — so /apps
	 * is forwarded to the owning node's api instead. Matching ids means "serve locally".
	 */
	nodeId: string;
	/** Deployer read-through timeout in milliseconds. */
	deployerTimeoutMs: number;
	/** Container port of the app runtime image (APP_RUNTIME_PORT default; overridable in tests). */
	appRuntimePort: number;
	/** pg pool size of THIS replica (DATABASE_POOL_MAX). */
	dbPoolMax: number;
	/** Server-side statement_timeout applied to every pooled connection; 0 disables. */
	dbStatementTimeoutMs: number;
	/** connectionTimeoutMillis of the pg pool: fail instead of queueing forever under saturation. */
	dbAcquireTimeoutMs: number;
	/** idleTimeoutMillis of the pg pool. */
	dbIdleTimeoutMs: number;
	/** Per-replica concurrent SSE stream cap; 0 disables. Exceeding it answers 503. */
	maxSseConnections: number;
	/**
	 * How many proxies in front of this process are trusted to set X-Forwarded-For. `trustProxy: true`
	 * trusts every hop, so a client that can reach the api port directly forges the header and gets a
	 * fresh rate-limit bucket per request. 1 = one reverse proxy (the nginx in front of the api);
	 * raise it when an external load balancer sits in front of that nginx.
	 */
	trustProxyHops: number;
	/** Allowed CORS origins; empty = reflect any origin (single-host/dev behaviour). */
	corsOrigins: string[];
	/** Per-IP /api/v1 requests per minute; 0 disables the general budget. */
	rateLimitApiPerMinute: number;
	/** Per-IP login attempts per minute. */
	rateLimitLoginPerMinute: number;
	/**
	 * Master secret for the provider api-key cipher (AES-256-GCM via HKDF). Defaults to jwtSecret so
	 * existing single-secret installs keep decrypting their stored keys; set NB_ENCRYPTION_SECRET to
	 * split the two roles, which is the precondition for rotating JWT_SECRET without destroying every
	 * stored api key.
	 */
	encryptionSecret: string;
}

function parsePort(value: string): number {
	const port = Number.parseInt(value, 10);
	if (!Number.isInteger(port) || port < 1 || port > 65535) {
		throw new Error(`invalid PORT: ${value}`);
	}
	return port;
}

function parseRuntimeMode(value: string | undefined): RuntimeMode {
	if (value === undefined || value.length === 0) return "docker";
	const normalized = value.trim().toLowerCase();
	if (normalized === "docker" || normalized === "process") return normalized;
	throw new Error(`invalid RUNTIME_MODE: ${value} (expected "docker" or "process")`);
}

function parsePositiveInt(value: string | undefined, fallback: number, label: string): number {
	if (value === undefined || value.length === 0) return fallback;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isInteger(parsed) || parsed < 1) {
		throw new Error(`invalid ${label}: ${value}`);
	}
	return parsed;
}

/** Like parsePositiveInt but 0 is legal (the "disabled" sentinel for timeouts and caps). */
function parseNonNegativeInt(value: string | undefined, fallback: number, label: string): number {
	if (value === undefined || value.length === 0) return fallback;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isInteger(parsed) || parsed < 0) {
		throw new Error(`invalid ${label}: ${value}`);
	}
	return parsed;
}

/** Comma-separated origin allowlist; blank entries dropped. Empty result = reflect any origin. */
function parseOriginList(value: string | undefined): string[] {
	if (value === undefined) return [];
	return value
		.split(",")
		.map((origin) => origin.trim())
		.filter((origin) => origin.length > 0);
}

export function loadConfig(env: NodeJS.ProcessEnv = process.env): ServerConfig {
	const nodeEnv = env.NODE_ENV ?? "development";
	// Fail loud: the frozen env contract requires these three in every environment.
	const missing: string[] = [];
	if (env.DATABASE_URL === undefined || env.DATABASE_URL.length === 0) missing.push("DATABASE_URL");
	if (env.REDIS_URL === undefined || env.REDIS_URL.length === 0) missing.push("REDIS_URL");
	if (env.JWT_SECRET === undefined || env.JWT_SECRET.length === 0) missing.push("JWT_SECRET");
	if (missing.length > 0) {
		throw new Error(`missing required environment variable(s): ${missing.join(", ")}`);
	}
	const databaseUrl = env.DATABASE_URL as string;
	const jwtSecret = env.JWT_SECRET as string;
	if (jwtSecret.length < 16) {
		throw new Error("JWT_SECRET must be at least 16 characters (signs JWTs and derives the api-key cipher key)");
	}
	return {
		host: env.HOST ?? "0.0.0.0",
		port: parsePort(env.PORT ?? "8080"),
		databaseUrl,
		redisUrl: env.REDIS_URL as string,
		jwtSecret,
		workspacesDir: env.WORKSPACES_DIR ?? DEFAULT_WORKSPACES_DIR,
		releasesDir: env.RELEASES_DIR ?? DEFAULT_RELEASES_DIR,
		bootstrapAdminUsername: env.BOOTSTRAP_ADMIN_USERNAME ?? "admin",
		bootstrapAdminPassword: env.BOOTSTRAP_ADMIN_PASSWORD !== "" ? (env.BOOTSTRAP_ADMIN_PASSWORD ?? null) : null,
		// Bootstrap only: the admin-console setting platform_public_url is authoritative at runtime
		// (consumers read it via settingsStore); the env var no longer overrides it.
		publicBaseUrl: DEFAULT_SETTINGS.platform_public_url,
		workerHost: env.WORKER_HOST ?? "worker",
		logLevel: env.LOG_LEVEL ?? "info",
		nodeEnv,
		runtimeMode: parseRuntimeMode(env.RUNTIME_MODE),
		deployerInternalUrl: (env.DEPLOYER_INTERNAL_URL ?? DEFAULT_DEPLOYER_INTERNAL_URL).replace(/\/+$/, ""),
		deployerInternalToken: env.NB_INTERNAL_TOKEN ?? "",
		nodeId: (env.NB_NODE_ID ?? "").trim() || DEFAULT_DEPLOY_NODE_ID,
		deployerTimeoutMs: parsePositiveInt(env.DEPLOYER_TIMEOUT_MS, DEFAULT_DEPLOYER_TIMEOUT_MS, "DEPLOYER_TIMEOUT_MS"),
		appRuntimePort: parsePositiveInt(env.APP_RUNTIME_PORT, APP_RUNTIME_PORT, "APP_RUNTIME_PORT"),
		dbPoolMax: parsePositiveInt(env.DATABASE_POOL_MAX, DEFAULT_DB_POOL_MAX, "DATABASE_POOL_MAX"),
		dbStatementTimeoutMs: parseNonNegativeInt(
			env.DATABASE_STATEMENT_TIMEOUT_MS,
			DEFAULT_DB_STATEMENT_TIMEOUT_MS,
			"DATABASE_STATEMENT_TIMEOUT_MS",
		),
		dbAcquireTimeoutMs: parseNonNegativeInt(
			env.DATABASE_CONNECTION_TIMEOUT_MS,
			DEFAULT_DB_ACQUIRE_TIMEOUT_MS,
			"DATABASE_CONNECTION_TIMEOUT_MS",
		),
		dbIdleTimeoutMs: parseNonNegativeInt(
			env.DATABASE_IDLE_TIMEOUT_MS,
			DEFAULT_DB_IDLE_TIMEOUT_MS,
			"DATABASE_IDLE_TIMEOUT_MS",
		),
		maxSseConnections: parseNonNegativeInt(
			env.MAX_SSE_CONNECTIONS,
			DEFAULT_MAX_SSE_CONNECTIONS,
			"MAX_SSE_CONNECTIONS",
		),
		trustProxyHops: parseNonNegativeInt(env.TRUST_PROXY_HOPS, 1, "TRUST_PROXY_HOPS"),
		corsOrigins: parseOriginList(env.CORS_ORIGINS),
		rateLimitApiPerMinute: parseNonNegativeInt(
			env.RATE_LIMIT_API_PER_MINUTE,
			API_RATE_MAX_REQUESTS,
			"RATE_LIMIT_API_PER_MINUTE",
		),
		rateLimitLoginPerMinute: parsePositiveInt(
			env.RATE_LIMIT_LOGIN_PER_MINUTE,
			LOGIN_RATE_MAX_ATTEMPTS,
			"RATE_LIMIT_LOGIN_PER_MINUTE",
		),
		encryptionSecret: env.NB_ENCRYPTION_SECRET !== "" ? (env.NB_ENCRYPTION_SECRET ?? jwtSecret) : jwtSecret,
	};
}
