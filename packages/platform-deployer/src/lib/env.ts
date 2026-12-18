// Deployer environment resolution: platform wiring (DB/redis/dirs), Docker Engine access, the
// fixed networks from the frozen contract, and the app-container defaults of 20-deployment.md §2.3.
import {
	APP_RUNTIME_PORT,
	DEFAULT_DEPLOY_NODE_ID,
	DEFAULT_RELEASES_DIR,
	DEFAULT_SETTINGS,
	DEFAULT_WORKSPACES_DIR,
	PLATFORM_INTERNAL_NETWORK,
	PLATFORM_RUNTIME_NETWORK,
} from "@nexbuild/platform-shared";
import {
	createObjectStore,
	loadObjectStoreConfig,
	type ObjectStore,
	type ObjectStoreConfig,
} from "@nexbuild/platform-shared/storage";
import { DEFAULT_MAX_CONTEXT_BYTES } from "../build/context.ts";
import { loadRegistryConfig, type RegistryConfig } from "../docker/registry.ts";
import { DEFAULT_DEPLOYER_DB_STATEMENT_TIMEOUT_MS } from "./db.ts";

export interface DeployerEnv {
	databaseUrl: string;
	/** pg pool size of this deployer (DATABASE_POOL_MAX). */
	dbPoolMax: number;
	/** Server-side statement_timeout for this deployer's pool; 0 disables. */
	dbStatementTimeoutMs: number;
	/**
	 * Concurrent image builds allowed. Separate from (and smaller than) deployConcurrency: a build
	 * holds its packed context in memory for the whole POST /build, so builds are throttled to what
	 * the container's memory limit can hold while lifecycle commands keep the full concurrency.
	 */
	buildConcurrency: number;
	/** Cap on one packed build context; exceeding it fails the deployment with a readable message. */
	buildContextMaxBytes: number;
	redisUrl: string;
	jwtSecret: string;
	releasesDir: string;
	workspacesDir: string;
	/** hostname of the worker (kept for parity with api/worker env; used in admin links) */
	workerHost: string;
	publicBaseUrl: string;
	/** Docker Engine endpoint: a unix socket path inside this container */
	dockerSocket: string;
	/** docker network holding published app containers (frozen contract constant) */
	runtimeNetwork: string;
	/** control-plane network (internal: true) the deployer also joins */
	internalNetwork: string;
	/**
	 * Object storage holding release artifacts + the config their keys are derived from. Both null
	 * when NB_OBJECT_STORE_* is unset — the single-host path, where the artifact is read from the
	 * local RELEASES_DIR the publishing worker wrote to.
	 */
	objectStore: ObjectStore | null;
	objectStoreConfig: ObjectStoreConfig | null;
	/**
	 * Optional image registry (NB_REGISTRY_URL). When set, built images (base runtime + releases)
	 * are pushed to it best-effort and missing images are pulled before falling back to building —
	 * a replacement node then restores published apps without re-fetching artifacts and rebuilding.
	 * null = disabled: images live only on the daemon that built them (single-host default).
	 */
	registry: RegistryConfig | null;
	/** base runtime image every release image is built FROM */
	appRuntimeImage: string;
	/** bundled directory holding the base image Dockerfile + serve.mjs (deploy/ mirrored) */
	appRuntimeSrcDir: string;
	/** internal HTTP port for the read-only admin/data API consumed by platform-server */
	httpPort: number;
	/** optional shared token required on /internal/* (empty = network isolation only) */
	internalToken: string;
	reconcileIntervalMs: number;
	/** consecutive failed reconcile repairs before that deployment is throttled */
	reconcileMaxFailures: number;
	/** throttle window for a permanently failing reconcile repair */
	reconcileBackoffMs: number;
	/**
	 * false = queue actions only, no periodic/boot reconcile sweep.
	 *
	 * This is an explicit override (maintenance, or a deliberately passive instance), NOT the switch
	 * that keeps a second deployer on the same Docker daemon from deleting the first one's
	 * containers: exactly one sweeper per node id is now elected over a Redis lease
	 * (deploy/leader.ts), so an instance that forgets this variable idles as a standby instead of
	 * fighting the leader over the daemon's inventory.
	 */
	reconcileEnabled: boolean;
	/**
	 * BullMQ worker concurrency of both deploy queues (NB_DEPLOY_CONCURRENCY).
	 *
	 * The lanes are CROSS-deployment: they only let different projects run at the same time, so one
	 * 15 min image build no longer blocks every other project's restart/stop/remove. Two commands for
	 * the SAME deployment still serialize on KeyedLock (deploy/locks.ts), which the queue processor
	 * and every reconciler repair take on the deployment row id.
	 *
	 * Keep it small: every in-flight image build holds its whole tar context in memory (capped by
	 * DEFAULT_MAX_CONTEXT_BYTES, 128 MB, in build/context.ts) inside a 1 GB container, and each lane
	 * wants a Postgres connection of its own (DATABASE_POOL_MAX, default 5).
	 */
	deployConcurrency: number;
	/**
	 * this node's identity in nb_deploy_nodes (NB_NODE_ID; defaults to the constant
	 * DEFAULT_DEPLOY_NODE_ID, never the hostname — see the note at the assignment below). It also
	 * scopes the reconcile lease, so two instances that share it share one leader election.
	 */
	nodeId: string;
	/** base URL another node's api uses to reach THIS node's api (cross-node /apps + /preview hops) */
	nodeApiUrl: string;
	/** this node's deployer /internal/* base URL, as reachable from other nodes */
	nodeDeployerUrl: string;
	/** max concurrently online app containers accepted here (null = bounded only by the subnet) */
	nodeCapacity: number | null;
	/** how often the node row is re-registered; the api treats 3 missed beats as stale */
	nodeHeartbeatMs: number;
	heartbeatFile: string;
	/** HOST directory of the app data tree ({projectId8}/ per project); bound at appDataContainerDir */
	appDataHostDir: string;
	/** where appDataHostDir is mounted inside the deployer container */
	appDataContainerDir: string;
	/** subdirectory of RELEASES_DIR receiving volume backups (deployer-owned, no extra volume) */
	backupsDir: string;
	appCpus: number;
	appMemoryMb: number;
	appPidsLimit: number;
	/** how long one action may wait for the container healthcheck to turn healthy */
	healthTimeoutMs: number;
	containerStopGraceSeconds: number;
}

function intFrom(value: string | undefined, fallback: number): number {
	if (value === undefined || value === "") return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function floatFrom(value: string | undefined, fallback: number): number {
	if (value === undefined || value === "") return fallback;
	const parsed = Number.parseFloat(value);
	return Number.isFinite(parsed) ? parsed : fallback;
}

/** Empty/unset/non-positive -> null: an unset capacity means "no limit", never zero. */
function nullableIntFrom(value: string | undefined): number | null {
	if (value === undefined || value.trim() === "") return null;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) && parsed > 0 ? parsed : null;
}

/**
 * Default deploy-queue concurrency (NB_DEPLOY_CONCURRENCY).
 *
 * Two, not one: one lane is the head-of-line blocking this variable exists to fix (a single 15 min
 * image build parks every other command), while two lanes keep the worst-case memory of two
 * concurrent in-memory build contexts (~3x the artifact size each, see build/context.ts + tar/write.ts)
 * inside the deployer's 1 GB limit. Raise it deliberately, on a host with the memory to match.
 */
export const DEFAULT_DEPLOY_CONCURRENCY = 2;

export function loadDeployerEnv(env: NodeJS.ProcessEnv = process.env): DeployerEnv {
	const databaseUrl = env.DATABASE_URL;
	if (databaseUrl === undefined || databaseUrl === "") {
		throw new Error("DATABASE_URL is required");
	}
	const redisUrl = env.REDIS_URL;
	if (redisUrl === undefined || redisUrl === "") {
		throw new Error("REDIS_URL is required");
	}
	const jwtSecret = env.JWT_SECRET;
	if (jwtSecret === undefined || jwtSecret === "") {
		throw new Error("JWT_SECRET is required (shared platform secret; also gates /internal/* tokens)");
	}
	const objectStoreConfig = loadObjectStoreConfig(env);
	const httpPort = intFrom(env.NB_DEPLOYER_HTTP_PORT, 8090);
	return {
		databaseUrl,
		dbPoolMax: Math.max(1, intFrom(env.DATABASE_POOL_MAX, 5)),
		dbStatementTimeoutMs: Math.max(
			0,
			intFrom(env.DATABASE_STATEMENT_TIMEOUT_MS, DEFAULT_DEPLOYER_DB_STATEMENT_TIMEOUT_MS),
		),
		// Builds default to 1 even though deployConcurrency defaults to 2: the point of splitting the
		// two is that a build's ~3x-context memory peak is what OOMs the container, while start/stop/
		// restart/remove are cheap. Raise this only together with DEPLOYER_MEMORY.
		buildConcurrency: Math.max(1, intFrom(env.NB_BUILD_CONCURRENCY, 1)),
		buildContextMaxBytes: Math.max(1, intFrom(env.NB_BUILD_CONTEXT_MAX_BYTES, DEFAULT_MAX_CONTEXT_BYTES)),
		redisUrl,
		jwtSecret,
		releasesDir: env.RELEASES_DIR || DEFAULT_RELEASES_DIR,
		workspacesDir: env.WORKSPACES_DIR || DEFAULT_WORKSPACES_DIR,
		workerHost: env.WORKER_HOST || "worker",
		publicBaseUrl: env.PUBLIC_BASE_URL || DEFAULT_SETTINGS.platform_public_url,
		dockerSocket: env.DOCKER_SOCKET || "/var/run/docker.sock",
		runtimeNetwork: env.PLATFORM_RUNTIME_NETWORK || PLATFORM_RUNTIME_NETWORK,
		internalNetwork: env.PLATFORM_INTERNAL_NETWORK || PLATFORM_INTERNAL_NETWORK,
		objectStoreConfig,
		objectStore: objectStoreConfig === null ? null : createObjectStore(objectStoreConfig),
		registry: loadRegistryConfig(env),
		appRuntimeImage: env.APP_RUNTIME_IMAGE || "nexbuild-app-runtime:1",
		appRuntimeSrcDir: env.APP_RUNTIME_SRC_DIR || "/opt/nexbuild/app-runtime-src",
		httpPort,
		internalToken: env.NB_INTERNAL_TOKEN || "",
		reconcileIntervalMs: Math.max(5_000, intFrom(env.NB_RECONCILE_INTERVAL_MS, 30_000)),
		reconcileEnabled: env.NB_RECONCILE_ENABLED !== "0",
		reconcileMaxFailures: Math.max(1, intFrom(env.NB_RECONCILE_MAX_FAILURES, 5)),
		reconcileBackoffMs: Math.max(1_000, intFrom(env.NB_RECONCILE_BACKOFF_MS, 10 * 60_000)),
		deployConcurrency: Math.max(1, intFrom(env.NB_DEPLOY_CONCURRENCY, DEFAULT_DEPLOY_CONCURRENCY)),
		// Node identity. These defaults keep the existing single-host compose stack working with no new
		// configuration (the api/deployer DNS names are just the compose service names).
		//
		// The id defaults to a CONSTANT, never the container hostname: a hostname changes on every
		// recreate, which strands nb_deployments.node_id on a node id that no longer exists — and since
		// the reconciler only touches rows it owns, nothing would ever repair them. Clusters MUST set
		// NB_NODE_ID explicitly per node.
		nodeId: (env.NB_NODE_ID ?? "").trim() || DEFAULT_DEPLOY_NODE_ID,
		nodeApiUrl: (env.NB_NODE_API_URL ?? "").trim() || "http://api:8080",
		nodeDeployerUrl: (env.NB_NODE_DEPLOYER_URL ?? "").trim() || `http://127.0.0.1:${httpPort}`,
		nodeCapacity: nullableIntFrom(env.NB_NODE_CAPACITY),
		nodeHeartbeatMs: Math.max(5_000, intFrom(env.NB_NODE_HEARTBEAT_MS, 30_000)),
		heartbeatFile: env.NB_DEPLOYER_HEARTBEAT_FILE || "/tmp/nb-deployer-alive",
		backupsDir: env.NB_BACKUPS_DIR || `${env.RELEASES_DIR || DEFAULT_RELEASES_DIR}/.backups`,
		// empty = derive from this container's own /data/apps mount at startup (see index.ts);
		// a non-absolute value is rejected there with an actionable error
		appDataHostDir: env.NB_APP_DATA_HOST_DIR || "",
		appDataContainerDir: env.NB_APP_DATA_CONTAINER_DIR || "/data/apps",
		appCpus: floatFrom(env.NB_APP_CPUS, 0.5),
		appMemoryMb: intFrom(env.NB_APP_MEMORY_MB, 512),
		appPidsLimit: intFrom(env.NB_APP_PIDS_LIMIT, 256),
		healthTimeoutMs: Math.max(5_000, intFrom(env.NB_APP_HEALTH_TIMEOUT_MS, 90_000)),
		containerStopGraceSeconds: Math.max(1, intFrom(env.NB_APP_STOP_GRACE_SECONDS, 15)),
	};
}

/** Container port the app runtime listens on (frozen contract). */
export const APP_PORT = APP_RUNTIME_PORT;
