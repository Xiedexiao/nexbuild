// Platform-wide constants: queue names, redis keys/channels, filesystem layout, settings keys.
// FROZEN CONTRACT — changes require coordination across server/worker/web workstreams.
import { splitQueueName } from "./queue.ts";

/**
 * Fixed Docker network segmentation (v3). The platform never relies on dynamic default-bridge
 * subnets: compose pins these networks, and every generated network name the platform creates
 * derives from the helpers below so addresses stay predictable and auditable.
 *   nexbuild_internal  172.31.240.0/24  control plane (internal: true, no egress)
 *   nexbuild_runtime   172.31.241.0/24  published app containers + api (proxy path)
 */
export const PLATFORM_INTERNAL_NETWORK = "nexbuild_internal";
export const PLATFORM_RUNTIME_NETWORK = "nexbuild_runtime";
export const PLATFORM_INTERNAL_SUBNET = "172.31.240.0/24";
export const PLATFORM_RUNTIME_SUBNET = "172.31.241.0/24";
/** Per-release deployment networks carved from the runtime subnet range (172.31.24x.0/24). */
export const DEPLOYMENT_NETWORK_PREFIX = "nb-app-";
export const DEPLOYMENT_NETWORK_SUBNET_PREFIX = "172.31.25";
/** Container port the app runtime image exposes (static + optional backend). */
export const APP_RUNTIME_PORT = 3000;
export const APP_RUNTIME_HEALTH_PATH = "/health/live";

/** Desired deployment states (control-plane intent). */
export const DEPLOYMENT_DESIRED_STATES = ["online", "offline", "deleted"] as const;
export type DeploymentDesiredState = (typeof DEPLOYMENT_DESIRED_STATES)[number];
/** Observed deployment states (written by the deployer from Docker inventory). */
export const DEPLOYMENT_OBSERVED_STATES = ["running", "stopped", "missing", "failed", "unknown"] as const;
export type DeploymentObservedState = (typeof DEPLOYMENT_OBSERVED_STATES)[number];
/** Deployment commands accepted by the API and executed by the deployer. */
export const DEPLOYMENT_ACTIONS = ["deploy", "redeploy", "restart", "start", "stop", "remove", "backup"] as const;
export type DeploymentAction = (typeof DEPLOYMENT_ACTIONS)[number];
export type DeploymentOperationState = "queued" | "running" | "succeeded" | "failed";

/** BullMQ queue names (redis-backed). */
export const QUEUE_GENERATION = "nb:generation";
export const QUEUE_PREVIEW = "nb:preview";
export const QUEUE_PUBLISH = "nb:publish";
export const QUEUE_DEPLOY = "nb:deploy";
export const QUEUE_SNAPSHOT = "nb:snapshot";
/** RSI 飞轮任务队列：失败挖掘 / 配对评估 / 晋升回滚（worker 消费）。 */
export const QUEUE_RSI = "nb:rsi";

/**
 * Per-node deploy queue name (clustering). Lives here rather than in ./queue.ts because queue.ts must
 * stay free of a runtime import of this module (constants.ts already imports splitQueueName from it).
 *
 * `QUEUE_DEPLOY` stays the INTAKE queue: a producer that has no target node — or need not choose one —
 * publishes there, and whichever deployer picks the job up atomically claims the deployment row for
 * itself. That keeps the existing single-host stack byte-identical (one deployer, one queue) and gives
 * natural load balancing, since an idle node wins the claim.
 *
 * A job that MUST run on a specific node (restart/stop/remove/backup/redeploy of an already-placed
 * deployment: the container and its app data live on that node's local disk) goes to that node's queue
 * instead. Every deployer consumes both its own queue and the intake queue.
 */
export function deployQueueName(nodeId: string): string {
	return `${QUEUE_DEPLOY}:${nodeId}`;
}

/**
 * Per-node preview queue name (clustering), mirroring deployQueueName above. `QUEUE_PREVIEW` stays
 * the INTAKE queue: start jobs are unplaced work, and the worker that claims one hosts the preview
 * and stamps nb_previews.node_id. Jobs that MUST run where the preview's children live (stop /
 * client-log for an already-started preview) go to the owner node's queue instead; every worker
 * consumes both its intake queue and its own.
 */
export function previewQueueName(nodeId: string): string {
	return `${QUEUE_PREVIEW}:${nodeId}`;
}

/**
 * Node id used when NB_NODE_ID is unset — i.e. the single-host default.
 *
 * It must be a CONSTANT, not the container hostname. A hostname changes every time the deployer
 * container is recreated, which would strand nb_deployments.node_id pointing at a node id that no
 * longer exists; because the reconciler only touches rows it owns, nothing would ever repair them
 * (observed live: a recreated deployer silently stopped observing and acting on its only deployment).
 * Clusters MUST set NB_NODE_ID explicitly per node.
 */
export const DEFAULT_DEPLOY_NODE_ID = "default";

/**
 * BullMQ rejects ":" inside a queue name, but the contract names are qualified ("nb:generation").
 * Both producers (server) and consumers (worker) must construct queues as
 * `new Queue(splitQueueKey(q).name, { prefix: splitQueueKey(q).prefix, ... })` so the Redis key
 * layout stays `nb:<queue>:*` on both ends.
 *
 * @deprecated Alias of the canonical `splitQueueName` in ./queue.ts (identical semantics); new
 * code should import `splitQueueName`. Kept so platform-server's existing import stays valid.
 */
export interface QueueIdentity {
	/** Bare queue name passed to the BullMQ constructor (e.g. "generation"). */
	name: string;
	/** BullMQ keyPrefix (e.g. "nb"). */
	prefix: string;
}

export function splitQueueKey(qualifiedName: string): QueueIdentity {
	const { prefix, name } = splitQueueName(qualifiedName);
	return { name, prefix };
}

/** Redis pub/sub channel carrying new event notifications for one conversation. */
export function conversationChannel(conversationId: string): string {
	return `nb:conv:${conversationId}`;
}

/** Redis pub/sub channel notifying workers that platform settings changed. */
export const SETTINGS_CHANNEL = "nb:settings";

/** Redis key marking a turn cancel request; worker polls/subscribes and aborts at a safe point. */
export function cancelKey(turnId: string): string {
	return `nb:cancel:${turnId}`;
}

/**
 * Redis list of user guidance messages for a RUNNING turn (plain text per entry); the worker drains
 * it every cancel-poll tick and injects each entry into the live engine via pi's steer RPC.
 */
export const STEER_QUEUE_TTL_SECONDS = 3_600;

export function steerKey(turnId: string): string {
	return `nb:steer:${turnId}`;
}

/**
 * Redis list of guidance messages that arrived after their turn already finished (worker rescues
 * unconsumed entries at turn end); the NEXT turn's prompt prepends them so the guidance is never lost.
 */
export function guidancePendingKey(conversationId: string): string {
	return `nb:guidance:${conversationId}`;
}

/** Redis pub/sub channel notifying that an interaction was answered (server publishes, engine extension listens). */
export function interactionChannel(interactionId: string): string {
	return `nb:interaction:${interactionId}`;
}

/** Redis key prefix for idempotency records: nb:idem:{key} -> response JSON, TTL 24h. */
export const IDEMPOTENCY_PREFIX = "nb:idem:";
export const IDEMPOTENCY_TTL_SECONDS = 24 * 60 * 60;

/** Redis key prefix for login rate limiting: nb:login:{ip} -> count, TTL 60s. */
export const LOGIN_RATE_PREFIX = "nb:login:";

/** Filesystem layout (inside api/worker containers). */
export const WORKSPACES_DIR_ENV = "WORKSPACES_DIR"; // default /data/workspaces
export const RELEASES_DIR_ENV = "RELEASES_DIR"; // default /data/releases
export const SNAPSHOTS_DIR_ENV = "SNAPSHOTS_DIR"; // default /data/workspaces/.nb-snapshots
export const DEFAULT_WORKSPACES_DIR = "/data/workspaces";
export const DEFAULT_RELEASES_DIR = "/data/releases";
/** 代码快照 tar 的本地根目录：放在 workspaces 卷内，单机部署无对象存储也能持久化。 */
export const DEFAULT_SNAPSHOTS_DIR = "/data/workspaces/.nb-snapshots";

/**
 * Per-project workspace directory name convention: sha256hex(projectId).slice(0, 24).
 * Computed by server/worker (node-only); not a helper here to keep this module browser-safe.
 */

/** Inside a workspace: pi session JSONL storage and materialized agent config. */
export const WORKSPACE_SESSIONS_SUBDIR = ".sessions";
export const WORKSPACE_AGENT_DIR = ".pi-agent"; // contains models.json + auth.json, materialized per turn

/** Inside a release artifact directory. */
export const RELEASE_STATIC_SUBDIR = "static";
export const RELEASE_SERVER_SUBDIR = "server";
export const RELEASE_MANIFEST_FILE = "manifest.json";

/** Built-in skeleton ids: Express+TypeScript+node:sqlite backend + selectable React frontend component library. */
export const SKELETON_REACT_NODE_SQLITE = "react-node-sqlite";
/** Vite+React+Tailwind v4+Shadcn UI (Radix primitives) frontend on the same Express+SQLite backend. */
export const SKELETON_REACT_NODE_SQLITE_SHADCN = "react-node-sqlite-shadcn";
/** Vite+React+Tailwind v4+HeroUI 2 frontend on the same Express+SQLite backend. */
export const SKELETON_REACT_NODE_SQLITE_HEROUI = "react-node-sqlite-heroui";
/** Env var injected into published app containers for their persistent data dir (bind-mounted /data). */
export const APP_DATA_DIR_ENV = "DATA_DIR";

/** Preview port range inside the worker container (default of the admin-configurable settings). */
export const PREVIEW_PORT_MIN = 4100;
export const PREVIEW_PORT_MAX = 4199;
/** Published node-app runtime port range inside the worker container (process-mode default). */
export const RELEASE_PORT_MIN = 4300;
export const RELEASE_PORT_MAX = 4399;

/** Platform settings keys (nb_settings). Values are JSON; defaults in DEFAULT_SETTINGS. */
export const SETTINGS_KEYS = [
	"registration_enabled",
	"user_model_selection_enabled",
	"generation_model_source",
	"generation_concurrency",
	"max_active_turns_per_user",
	"max_active_previews_per_user",
	"max_active_previews_total",
	"preview_idle_timeout_minutes",
	"preview_smoke_enabled",
	"preview_port_min",
	"preview_port_max",
	"release_port_min",
	"release_port_max",
	"platform_public_url",
	"default_template_key",
	"gallery_enabled",
	"turn_end_build_gate",
	"turn_end_build_timeout_minutes",
	"turn_end_visual_review",
	"turn_end_visual_polish",
	"app_error_rate_alert_percent",
	"rsi_enabled",
	"rsi_auto_promote",
	"rsi_eval_model_id",
	"rsi_canary_percent",
	"rsi_min_cases",
] as const;
export type SettingsKey = (typeof SETTINGS_KEYS)[number];

/**
 * Which models the generation pipeline may use (admin console setting generation_model_source).
 *   "current" 当前模式：per-user desktop catalogs (desktop:<username>) participate; their priority
 *             relative to shared/manual providers follows the environment NB_MODEL_PRIORITY
 *             ("user" = desktop first, "gateway" = shared providers first).
 *   "admin"   管理台配置的模型：ONLY shared/manual providers; desktop:* catalogs never participate
 *             (no selection, no fallback, not materialized, hidden from GET /models and select-model).
 * Only the literal "admin" selects the admin-only mode; anything else means "current".
 */
export const GENERATION_MODEL_SOURCES = ["current", "admin"] as const;
export type GenerationModelSource = (typeof GENERATION_MODEL_SOURCES)[number];
export const DEFAULT_GENERATION_MODEL_SOURCE: GenerationModelSource = "current";

/** Coerce an unknown/legacy stored value onto the frozen union (default: current). */
export function asGenerationModelSource(value: unknown): GenerationModelSource {
	return value === "admin" ? "admin" : DEFAULT_GENERATION_MODEL_SOURCE;
}

/** Per-user desktop catalogs are stored as providers named desktop:<username> (credential scope). */
export const DESKTOP_PROVIDER_PREFIX = "desktop:";

export function isDesktopProviderName(name: string): boolean {
	return name.startsWith(DESKTOP_PROVIDER_PREFIX);
}

/**
 * Whether a provider may serve generation under the given model source. Pure predicate shared by
 * server (selector/DTO/selection guards) and worker (model resolution/materialization).
 */
export function modelSourceAllowsProvider(source: GenerationModelSource, providerName: string): boolean {
	return source === "admin" ? !isDesktopProviderName(providerName) : true;
}

export interface PlatformSettings {
	registration_enabled: boolean;
	user_model_selection_enabled: boolean;
	/**
	 * 生成模型来源（管理台开关）：current=当前模式（桌面按人目录参与，顺序由 NB_MODEL_PRIORITY 决定）；
	 * admin=只用管理台配置的（共享/手动）模型，桌面按人目录完全不参与。
	 */
	generation_model_source: GenerationModelSource;
	generation_concurrency: number;
	max_active_turns_per_user: number;
	max_active_previews_per_user: number;
	/** 全平台活跃预览总上限（所有用户合计）；0 = 不限制。超限时启动接口返回 429 QUOTA_EXCEEDED。 */
	max_active_previews_total: number;
	preview_idle_timeout_minutes: number;
	/** 预览就绪后的 Playwright 浏览器冒烟检查（结果仅展示，不影响 preview 状态）。 */
	preview_smoke_enabled: boolean;
	/** 预览端口段（worker 容器内部）；节点显式设置 PREVIEW_PORT_MIN/MAX 环境变量时以 env 为准。 */
	preview_port_min: number;
	preview_port_max: number;
	/** process 模式发布运行时的端口段；节点显式设置 RELEASE_PORT_MIN/MAX 环境变量时以 env 为准。 */
	release_port_min: number;
	release_port_max: number;
	platform_public_url: string;
	default_template_key: string;
	/** Whether published public apps are listed in the discovery gallery. */
	gallery_enabled: boolean;
	/** 轮末编译门：构建型项目收尾时强制执行 npm run build，失败自动追加一轮修复提示。 */
	turn_end_build_gate: boolean;
	/** 单次 npm run build 的最长执行时间（分钟），超时按失败处理并进入修复轮判定。 */
	turn_end_build_timeout_minutes: number;
	/** 轮末视觉验收：构建通过后启动临时预览，跑布局/可访问性检查+可选 VLM 截图评分，写入 outcome。 */
	turn_end_visual_review: boolean;
	/** 视觉验收发现问題时，自动追加一轮视觉 polish 并重新构建/复评（最多一次）。 */
	turn_end_visual_polish: boolean;
	/** 应用 5xx 错误率告警阈值（%）：窗口访问量达 MIN_ALERT_REQUESTS 且错误率超过该值时管理台产生告警。 */
	app_error_rate_alert_percent: number;
	/** RSI 飞轮总开关：关闭时管理台不能触发挖掘/评估/晋升，worker 也不执行 rsi 任务。 */
	rsi_enabled: boolean;
	/** 评估通过后是否自动晋升（默认 false：需管理员确认后再晋升）。 */
	rsi_auto_promote: boolean;
	/** RSI 提案/评估使用的模型行 id（nb_models.id）；空字符串 = 用默认启用模型。 */
	rsi_eval_model_id: string;
	/** 晋升灰度比例（0-100）：0 = 直接激活；1-100 = 按项目哈希分流到候选版本。 */
	rsi_canary_percent: number;
	/** 晋升门禁要求的最少评估 case 数。 */
	rsi_min_cases: number;
}

export const DEFAULT_SETTINGS: PlatformSettings = {
	// 注册通道默认关闭（安全开关）：新装直接关闭；存量安装由 seed 的 closeSeededRegistration
	// 一次性收敛未被管理台显式开启过的种子默认值。管理台“开放注册”可随时重新开启。
	registration_enabled: false,
	user_model_selection_enabled: true,
	// 默认保持既有行为（当前模式）。首次启动时 seedSettings 会用环境变量 NB_MODEL_PRIORITY 覆盖
	// 这个初始值（gateway → admin），之后以管理台开关为准（环境变量只决定首装默认值）。
	generation_model_source: DEFAULT_GENERATION_MODEL_SOURCE,
	generation_concurrency: 2,
	// New-install default only: seedSettings is onConflictDoNothing, so existing installs keep their
	// stored nb_settings value and change it via PUT /admin/settings. Admin-configurable (1-32,
	// SETTINGS_VALUE_SCHEMAS in platform-server); consumed per-request by the server's turn quota gate.
	max_active_turns_per_user: 4,
	max_active_previews_per_user: 2,
	// 全平台总配额：0 = 不限制（保持升级前行为）；单节点物理上限由下面的端口段设置决定。
	max_active_previews_total: 0,
	preview_idle_timeout_minutes: 30,
	// 冒烟检查默认开启：浏览器缺失/启动失败自动归为 skipped，不会拖垮预览本身。
	preview_smoke_enabled: true,
	// 端口段默认值与 frozen 常量一致；管理端可调大以提升单节点容量（预览段与发布段不得重叠，
	// platform-server 的 validateSettingsConsistency 强制）。
	preview_port_min: PREVIEW_PORT_MIN,
	preview_port_max: PREVIEW_PORT_MAX,
	release_port_min: RELEASE_PORT_MIN,
	release_port_max: RELEASE_PORT_MAX,
	platform_public_url: "http://localhost:3100",
	// v4: new installs default to the full-stack skeleton template (spec 40-fullstack-template.md);
	// existing installs keep their stored nb_settings value (seed is onConflictDoNothing).
	default_template_key: "react-fullstack",
	gallery_enabled: true,
	// 轮末编译门：默认开启（用户要求 2026-09-21：构建型项目不允许带着坏构建进入终态）；
	// timeout 上限与 platform-server 的 zod 校验（1-20）保持一致。
	turn_end_build_gate: true,
	turn_end_build_timeout_minutes: 8,
	// 轮末视觉验收 + 自动 polish：默认开启（构建通过后真渲染检查；无障碍则跳过不增成本）；
	// 可在管理台关闭；需要 Playwright/Chromium（缺失时自动跳过，不影响轮终态）。
	turn_end_visual_review: true,
	turn_end_visual_polish: true,
	// 方向 F：默认 10% 错误率告警（窗口 ≥20 请求才评估，避免低流量样本误报）。
	app_error_rate_alert_percent: 10,
	// RSI 飞轮默认关闭：显式开启后才允许触发挖掘/评估，自动晋升默认关闭（人工确认）。
	rsi_enabled: false,
	rsi_auto_promote: false,
	rsi_eval_model_id: "",
	rsi_canary_percent: 0,
	rsi_min_cases: 3,
};

/** Roles. */
export const ROLE_ADMIN = "admin";
export const ROLE_USER = "user";
export type UserRole = typeof ROLE_ADMIN | typeof ROLE_USER;

/** Project status. */
export type ProjectStatus = "draft" | "generating" | "preview_ready" | "published" | "failed" | "archived";

/** Conversation status. */
export type ConversationStatus = "idle" | "queued" | "running" | "waiting_user" | "failed" | "cancelled";

/** Turn state. */
export type TurnState = "queued" | "running" | "waiting_user" | "completed" | "failed" | "cancelled";

/** Release state. pending_review/rejected: 构建完成后需管理员审核，通过才激活上架。 */
export type ReleaseState = "building" | "pending_review" | "active" | "failed" | "superseded" | "offline" | "rejected";

/** Preview state. */
export type PreviewState = "starting" | "ready" | "stopped" | "failed";

/** Interaction state. */
export type InteractionState = "pending" | "answered" | "expired" | "auto_resolved";

/** Publish/listing visibility. */
export const VISIBILITIES = ["private", "public"] as const;
export type Visibility = (typeof VISIBILITIES)[number];

/** Node-artifact runtime supervision states. */
export type ReleaseRuntimeState = "starting" | "running" | "failed" | "stopped";

/** Provider API dialects supported by the pi models.json materializer. */
/**
 * Provider wire protocols the platform can configure, all expressible as baseUrl + apiKey.
 * Mirrors a subset of the pi engine's KnownApi (packages/ai): openai-responses is OpenAI's
 * current-generation protocol (gpt-5/o-series and Responses-compatible gateways);
 * google-generative-ai = Gemini REST (x-goog-api-key); mistral-conversations = Mistral's
 * OpenAI-style chat API. Deliberately excluded: azure-openai-responses / openai-codex-responses /
 * bedrock-converse-stream / google-vertex / pi-messages — their auth needs more than
 * baseUrl+apiKey (api-version routing, SigV4, ADC/service accounts) or they are engine-internal.
 */
export const PROVIDER_APIS = [
	"openai-completions",
	"openai-responses",
	"anthropic-messages",
	"google-generative-ai",
	"mistral-conversations",
] as const;
export type ProviderApi = (typeof PROVIDER_APIS)[number];

/** Coerce an unknown/legacy stored protocol string onto the frozen union (default: completions). */
export function asProviderApi(value: string): ProviderApi {
	return (PROVIDER_APIS as readonly string[]).includes(value) ? (value as ProviderApi) : "openai-completions";
}

/** JWT. */
export const JWT_ISSUER = "nexbuild";
export const JWT_AUDIENCE = "nexbuild-web";
export const ACCESS_TOKEN_TTL_SECONDS = 12 * 60 * 60;

/** Stable error codes. */
export const ERROR_CODES = [
	"AUTH_REQUIRED",
	"FORBIDDEN",
	"NOT_FOUND",
	"CONFLICT",
	"VALIDATION",
	"QUOTA_EXCEEDED",
	"UPSTREAM",
	/** published app is intentionally not serving (desired_state offline/deleted, or no container) */
	"APP_OFFLINE",
	"RATE_LIMITED",
	"INTERNAL",
] as const;
export type ErrorCode = (typeof ERROR_CODES)[number];
