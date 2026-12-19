// Worker environment resolution: required env vars, pi CLI bundle location, platform extension
// location, and the sanitized env handed to spawned child processes.
import { existsSync } from "node:fs";
import { dirname, isAbsolute, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
	DEFAULT_DEPLOY_NODE_ID,
	DEFAULT_RELEASES_DIR,
	DEFAULT_SETTINGS,
	DEFAULT_SNAPSHOTS_DIR,
	DEFAULT_WORKSPACES_DIR,
} from "@nexbuild/platform-shared";
import {
	createObjectStore,
	loadObjectStoreConfig,
	type ObjectStore,
	type ObjectStoreConfig,
} from "@nexbuild/platform-shared/storage";
import { DEFAULT_WORKER_DB_STATEMENT_TIMEOUT_MS } from "./db.ts";

/**
 * Who hosts a published app (v3 taskbook §2.4/§2.7):
 *   "docker"  (default) the worker only builds the artifact and hands intent to platform-deployer
 *             over QUEUE_DEPLOY; the deployer owns image/container lifecycle and observed state.
 *   "process" explicit fallback for environments without Docker (CI): the worker keeps hosting the
 *             node runtime itself (release runtime_port/runtime_state + process supervisor).
 */
export type RuntimeMode = "docker" | "process";

/** Only the literal "process" selects the fallback; anything else (incl. unset) stays "docker". */
export function resolveRuntimeMode(raw: string | undefined): RuntimeMode {
	return raw?.trim().toLowerCase() === "process" ? "process" : "docker";
}

/** true when this worker hosts published-app node runtimes itself (every docker path must check it). */
export function hostsNodeRuntimes(env: Pick<WorkerEnv, "runtimeMode">): boolean {
	return env.runtimeMode === "process";
}

/**
 * Workspace snapshot switch (NB_WORKSPACE_SNAPSHOT=1/0). The default follows object storage because
 * the snapshot only earns its cost when a second node can read it back: a single host always finds
 * the workspace on its own disk, so packing and uploading after every turn would be pure overhead.
 * Only the two literals override — anything else keeps the default, matching resolveRuntimeMode.
 */
export function resolveWorkspaceSnapshotEnabled(raw: string | undefined, objectStoreConfigured: boolean): boolean {
	switch (raw?.trim()) {
		case "1":
			return true;
		case "0":
			return false;
		default:
			return objectStoreConfigured;
	}
}

export interface WorkerEnv {
	databaseUrl: string;
	/** pg pool size of this worker (DATABASE_POOL_MAX); replicas x max must fit max_connections. */
	dbPoolMax: number;
	/** Server-side statement_timeout for this worker's pool; 0 disables. */
	dbStatementTimeoutMs: number;
	redisUrl: string;
	workspacesDir: string;
	releasesDir: string;
	snapshotsDir: string;
	/** published-app hosting mode; see RuntimeMode */
	runtimeMode: RuntimeMode;
	/** fallback generation concurrency before nb_settings is read */
	workerConcurrency: number;
	piCliPath: string;
	platformExtPath: string;
	publicBaseUrl: string;
	jwtSecret: string;
	/**
	 * This worker's node id (NB_NODE_ID). Written to nb_projects.node_id when a turn claims a project,
	 * so an api replica can forward workspace reads to the node that holds the files. Must equal the
	 * NB_NODE_ID of the deployer AND the node-local api on the same host — that equality is what makes
	 * the forwarded request resolve as "local" there instead of bouncing back.
	 */
	nodeId: string;
	/**
	 * Master secret for the provider api-key cipher (AES-256-GCM via HKDF). Falls back to jwtSecret so
	 * single-secret installs keep working; set NB_ENCRYPTION_SECRET on BOTH api and worker to split
	 * the two roles, which is what makes rotating JWT_SECRET non-destructive for stored api keys.
	 */
	encryptionSecret: string;
	previewHost: string;
	/**
	 * Explicit PREVIEW_PORT_MIN/MAX operator override (e.g. HA node compose host-published ports).
	 * null = unset: the admin-configured preview_port_min/max settings govern instead.
	 */
	previewPortMin: number | null;
	previewPortMax: number | null;
	/** Explicit RELEASE_PORT_MIN/MAX (process mode); null = the admin setting governs. */
	releasePortMin: number | null;
	releasePortMax: number | null;
	heartbeatFile: string;
	/** engine idle watchdog budget (GENERATION_TIMEOUT_MS or NB_ENGINE_IDLE_TIMEOUT_MS; default 30 min) */
	engineIdleTimeoutMs: number;
	interactionTimeoutMs: number;
	/**
	 * Object storage for release artifacts + the config its keys are derived from. Both are null when
	 * NB_OBJECT_STORE_ENDPOINT/BUCKET are unset — that is the single-host path, where the deployer
	 * reads the artifact straight from the local RELEASES_DIR and the worker uploads nothing.
	 */
	objectStore: ObjectStore | null;
	objectStoreConfig: ObjectStoreConfig | null;
	/**
	 * Pack the workspace into the object store after a turn and restore it before a turn that finds
	 * no local workspace — i.e. allow a project's turns to be rescheduled across worker nodes. The
	 * same switch gates the versioned CODE snapshot relay (each nb_code_snapshots tar is mirrored
	 * into the store so a restore/preview/publish scheduled on another node can read it), because
	 * both are one feature: "worker jobs may land on any node". Off by default unless
	 * NB_OBJECT_STORE_* is configured (see resolveWorkspaceSnapshotEnabled); a single-host install
	 * never touches the workspace on disk differently because of this flag.
	 */
	workspaceSnapshotEnabled: boolean;
	/**
	 * Pi community extension packages preloaded into every engine spawn (repeated `-e`, rpc-driver).
	 * Directories that do not exist (e.g. host dev runs without the image's /opt/pi-packages) are
	 * skipped at spawn time, so dev/CI keeps working without the preinstalled tree.
	 */
	extraExtensionPaths: string[];
	/**
	 * Model resolution priority (NB_MODEL_PRIORITY): "user" = per-user available catalog
	 * (desktop:<工号>) first then shared gateway; "gateway" = shared gateway first then per-user.
	 * Default "user" so a person's own entitled models/keys win over a global gateway default.
	 * Only consulted under the "current" generation_model_source (admin console setting); the
	 * admin-only source excludes desktop catalogs regardless of this value.
	 */
	modelPriority: "user" | "gateway";
}

const PI_CLI_RELATIVE = join("packages", "coding-agent", "dist", "bundle", "cli.js");

function intFrom(value: string | undefined, fallback: number): number {
	if (value === undefined || value === "") return fallback;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

/** Explicit integer override: undefined/blank/unparsable = null ("not set", not a default). */
function intOrNull(value: string | undefined): number | null {
	if (value === undefined || value.trim() === "") return null;
	const parsed = Number.parseInt(value, 10);
	return Number.isFinite(parsed) ? parsed : null;
}

/** Locate packages/coding-agent/dist/bundle/cli.js by walking up from this module, or use PI_CLI_PATH. */
export function resolvePiCliPath(
	env: NodeJS.ProcessEnv,
	startDir: string = dirname(fileURLToPath(import.meta.url)),
): string {
	const override = env.PI_CLI_PATH;
	if (override !== undefined && override !== "") {
		const abs = isAbsolute(override) ? override : resolve(startDir, override);
		if (!existsSync(abs)) {
			throw new Error(`PI_CLI_PATH points to a missing file: ${abs}`);
		}
		return abs;
	}
	let dir = startDir;
	for (let depth = 0; depth < 8; depth++) {
		const candidate = join(dir, PI_CLI_RELATIVE);
		if (existsSync(candidate)) return candidate;
		const parent = dirname(dir);
		if (parent === dir) break;
		dir = parent;
	}
	throw new Error(
		`pi CLI bundle not found (looked for ${PI_CLI_RELATIVE} above ${startDir}). ` +
			"Run `npm run build --workspace @earendil-works/pi-coding-agent` first, or set PI_CLI_PATH.",
	);
}

/**
 * Locate the platform extension. Optional PLATFORM_EXT_PATH override (absolute or relative to this
 * module). Otherwise, from dist/lib this is ../engine/platform-ext.js; when running from source
 * (tsx/vitest) the .ts file is returned and jiti loads it directly.
 */
export function resolvePlatformExtPath(
	env: NodeJS.ProcessEnv = {},
	startDir: string = dirname(fileURLToPath(import.meta.url)),
): string {
	const override = env.PLATFORM_EXT_PATH;
	if (override !== undefined && override !== "") {
		const abs = isAbsolute(override) ? override : resolve(startDir, override);
		if (!existsSync(abs)) {
			throw new Error(`PLATFORM_EXT_PATH points to a missing file: ${abs}`);
		}
		return abs;
	}
	for (const name of ["platform-ext.js", "platform-ext.ts"]) {
		const candidate = resolve(startDir, "..", "engine", name);
		if (existsSync(candidate)) return candidate;
	}
	throw new Error(`platform extension not found next to ${startDir}; build platform-worker first`);
}

/**
 * Pi community extension packages preloaded into every engine (see WorkerEnv.extraExtensionPaths).
 * Names resolve under PLATFORM_EXTENSIONS_DIR (default /opt/pi-packages/node_modules — the image
 * path Dockerfile.worker installs the pinned npm packages into).
 */
const ENGINE_EXTENSION_PACKAGES = ["pi-web-access", "pi-mcp-adapter", "pi-rewind"] as const;

export function resolveEngineExtensionPaths(env: NodeJS.ProcessEnv = {}): string[] {
	const dir = env.PLATFORM_EXTENSIONS_DIR?.trim() || "/opt/pi-packages/node_modules";
	const raw = env.PLATFORM_EXTENSIONS?.trim() ?? "";
	const names =
		raw === ""
			? ENGINE_EXTENSION_PACKAGES
			: raw
					.split(",")
					.map((name) => name.trim())
					.filter((name) => name !== "");
	return names.map((name) => join(dir, name));
}

export function loadWorkerEnv(env: NodeJS.ProcessEnv = process.env): WorkerEnv {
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
		throw new Error("JWT_SECRET is required (derives the provider api_key decryption key)");
	}
	const objectStoreConfig = loadObjectStoreConfig(env);
	return {
		databaseUrl,
		dbPoolMax: Math.max(1, intFrom(env.DATABASE_POOL_MAX, 10)),
		dbStatementTimeoutMs: Math.max(
			0,
			intFrom(env.DATABASE_STATEMENT_TIMEOUT_MS, DEFAULT_WORKER_DB_STATEMENT_TIMEOUT_MS),
		),
		redisUrl,
		workspacesDir: env.WORKSPACES_DIR || DEFAULT_WORKSPACES_DIR,
		releasesDir: env.RELEASES_DIR || DEFAULT_RELEASES_DIR,
		snapshotsDir: env.SNAPSHOTS_DIR || DEFAULT_SNAPSHOTS_DIR,
		runtimeMode: resolveRuntimeMode(env.RUNTIME_MODE),
		workerConcurrency: Math.max(1, intFrom(env.WORKER_CONCURRENCY, DEFAULT_SETTINGS.generation_concurrency)),
		piCliPath: resolvePiCliPath(env),
		platformExtPath: resolvePlatformExtPath(env),
		// Bootstrap only: the admin-console setting platform_public_url is authoritative at runtime.
		publicBaseUrl: DEFAULT_SETTINGS.platform_public_url,
		jwtSecret,
		// Same default as the deployer's NB_NODE_ID, so a single-host install (which sets neither) still
		// agrees with itself. In a cluster every host must set it explicitly and uniquely.
		nodeId: (env.NB_NODE_ID ?? "").trim() || DEFAULT_DEPLOY_NODE_ID,
		encryptionSecret: env.NB_ENCRYPTION_SECRET || jwtSecret,
		previewHost: env.PREVIEW_HOST || env.WORKER_HOST || "worker",
		previewPortMin: intOrNull(env.PREVIEW_PORT_MIN),
		previewPortMax: intOrNull(env.PREVIEW_PORT_MAX),
		releasePortMin: intOrNull(env.RELEASE_PORT_MIN),
		releasePortMax: intOrNull(env.RELEASE_PORT_MAX),
		heartbeatFile: env.NB_HEARTBEAT_FILE || "/tmp/nb-worker-alive",
		// Engine idle watchdog budget. Taskbook env name is GENERATION_TIMEOUT_MS; the external
		// NB_ENGINE_IDLE_TIMEOUT_MS is kept as an alias. Default 30 minutes (ruling #6).
		engineIdleTimeoutMs: Math.max(
			30_000,
			intFrom(env.GENERATION_TIMEOUT_MS, intFrom(env.NB_ENGINE_IDLE_TIMEOUT_MS, 30 * 60_000)),
		),
		interactionTimeoutMs: Math.max(10_000, intFrom(env.NB_INTERACTION_TIMEOUT_MS, 30 * 60_000)),
		objectStoreConfig,
		objectStore: objectStoreConfig === null ? null : createObjectStore(objectStoreConfig),
		workspaceSnapshotEnabled: resolveWorkspaceSnapshotEnabled(env.NB_WORKSPACE_SNAPSHOT, objectStoreConfig !== null),
		extraExtensionPaths: resolveEngineExtensionPaths(env),
		modelPriority: env.NB_MODEL_PRIORITY?.trim() === "gateway" ? "gateway" : "user",
	};
}

// Env vars that must never leak into engine/preview/publish child processes.
const SENSITIVE_ENV_KEYS = new Set([
	"DATABASE_URL",
	"REDIS_URL",
	"JWT_SECRET",
	// derives the provider api_key decryption key; the engine must never see it either
	"NB_ENCRYPTION_SECRET",
	"POSTGRES_PASSWORD",
	"BOOTSTRAP_ADMIN_PASSWORD",
	// object storage credentials: the publish pipeline uploads artifacts itself, generated app code
	// and the engine never need them
	"NB_OBJECT_STORE_ACCESS_KEY",
	"NB_OBJECT_STORE_SECRET_KEY",
	"PI_CODING_AGENT_DIR",
	"PI_OFFLINE",
]);

/** Copy process env minus platform secrets (used for npm/vite/tar children). */
export function sanitizeEnv(base: NodeJS.ProcessEnv = process.env): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(base)) {
		if (value === undefined) continue;
		if (SENSITIVE_ENV_KEYS.has(key)) continue;
		out[key] = value;
	}
	return out;
}

/** Non-secret per-turn context handed to the pi engine child (taskbook frozen env contract). */
export interface EngineContext {
	workspace: string;
	conversationId: string;
	turnId: string;
}

/**
 * Env for the pi engine child: sanitized base + workspace-scoped HOME and agent dir.
 * RpcClient spawns with `{ ...process.env, ...options.env }`, so keys present in the worker's
 * own env cannot be removed by omission — they are shadowed here.
 *
 * Security (architecture §10): the engine runs arbitrary bash over LLM-generated code, so platform
 * credentials (DATABASE_URL/REDIS_URL/JWT_SECRET/…) are shadowed with EMPTY strings, never passed
 * through. This deliberately deviates from the taskbook env list (which named DATABASE_URL/REDIS_URL)
 * to honor the authoritative §10 rule "禁止访问平台内部地址（数据库、redis）". PI_OFFLINE is forced to
 * "1" (not "") because pi's isOfflineModeEnabled() treats "" as online; "1" guarantees the engine
 * skips startup catalog/package/version network calls while still streaming to the provider baseUrl.
 */
export function buildEngineEnv(
	base: NodeJS.ProcessEnv,
	home: string,
	agentDir: string,
	context?: EngineContext,
): Record<string, string> {
	const out = sanitizeEnv(base);
	for (const key of SENSITIVE_ENV_KEYS) {
		out[key] = "";
	}
	out.HOME = home;
	out.PI_CODING_AGENT_DIR = agentDir;
	out.PI_OFFLINE = "1";
	if (context !== undefined) {
		out.NB_WORKSPACE = context.workspace;
		out.NB_CONVERSATION_ID = context.conversationId;
		out.NB_TURN_ID = context.turnId;
	}
	return out;
}
