// REST API DTOs and request validation. FROZEN CONTRACT between server and web.
// All endpoints are mounted under /api/v1. Errors: { error: { code: ErrorCode, message, details?, retryable? } }.
import { z } from "zod";
import { PROVIDER_APIS, type ReleaseState, type UserRole } from "./constants.ts";

// ---------- request schemas (zod) ----------

export const registerRequest = z.object({
	username: z
		.string()
		.min(3)
		.max(32)
		.regex(/^[a-zA-Z0-9_.-]+$/),
	password: z.string().min(8).max(128),
	displayName: z.string().min(1).max(64).optional(),
});

export const loginRequest = z.object({
	username: z.string().min(1),
	password: z.string().min(1),
});

/** One image attached to a user message: raw base64 (no data: prefix), ≤4.5MB raw (6,000,000 chars). */
export const messageImageInput = z.object({
	mimeType: z.enum(["image/png", "image/jpeg", "image/webp", "image/gif"]),
	dataBase64: z
		.string()
		.max(6_000_000)
		.regex(/^[A-Za-z0-9+/=\r\n]+$/, "must be raw base64"),
});

/**
 * One document attached to a user message（txt/md/markdown/docx）：上传原始字节，服务端抽取纯文本
 * 存入 nb_message_files.text_content 并随 prompt 发给模型。≤8MB raw/份，≤4 份/消息。
 */
export const messageFileInput = z.object({
	fileName: z.string().min(1).max(200),
	dataBase64: z
		.string()
		.max(11_000_000)
		.regex(/^[A-Za-z0-9+/=\r\n]+$/, "must be raw base64"),
});

export const createProjectRequest = z.object({
	name: z.string().min(1).max(64).optional(),
	prompt: z.string().min(1).max(20000),
	templateKey: z.string().max(64).optional(),
	/** 文档附件（txt/md/docx，与 sendMessageRequest.files 同约定）：需求说明等随首轮 prompt 发模型。 */
	files: z.array(messageFileInput).max(4).optional(),
});

export const updateProjectRequest = z.object({
	name: z.string().min(1).max(64).optional(),
	description: z.string().max(2000).nullable().optional(),
	/** 发布可视化图标（dataURL，限 1MB 原图） */
	logoData: z.string().max(1_500_000).nullable().optional(),
	/** gallery listing visibility (L2-CR2) */
	visibility: z.enum(["private", "public"]).optional(),
});

export const sendMessageRequest = z.object({
	content: z.string().min(1).max(20000),
	/** Vision attachments; only accepted when the conversation's active model supports vision. */
	images: z.array(messageImageInput).max(4).optional(),
	/** 文档附件（txt/md/docx，服务端抽文本随 prompt 发模型）。 */
	files: z.array(messageFileInput).max(4).optional(),
});

export const selectModelRequest = z.object({
	modelId: z.string().uuid(),
});

export const respondInteractionRequest = z.object({
	answer: z.unknown(),
});

export const createProviderRequest = z.object({
	name: z.string().min(1).max(64),
	api: z.enum(PROVIDER_APIS).default("openai-completions"),
	baseUrl: z.string().url(),
	apiKey: z.string().min(1).max(512).optional(),
	enabled: z.boolean().default(true),
});

export const updateProviderRequest = createProviderRequest.partial();

export const createModelRequest = z.object({
	providerId: z.string().uuid(),
	modelId: z.string().min(1).max(128),
	displayName: z.string().min(1).max(128),
	contextWindow: z.number().int().min(1024).max(10_000_000).default(128000),
	params: z
		.record(z.string(), z.unknown())
		.default({})
		.superRefine((params, ctx) => {
			if ("maxTokens" in params) {
				const v = params.maxTokens;
				if (typeof v !== "number" || !Number.isFinite(v) || v <= 0 || !Number.isInteger(v)) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: "params.maxTokens 必须是正整数",
						path: ["maxTokens"],
					});
				}
			}
			if ("thinkingLevel" in params) {
				const LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];
				if (typeof params.thinkingLevel !== "string" || !LEVELS.includes(params.thinkingLevel)) {
					ctx.addIssue({
						code: z.ZodIssueCode.custom,
						message: `params.thinkingLevel 必须是以下之一：${LEVELS.join(", ")}`,
						path: ["thinkingLevel"],
					});
				}
			}
		}),
	enabled: z.boolean().default(true),
	isDefault: z.boolean().default(false),
});

export const updateModelRequest = createModelRequest.partial().omit({ providerId: true });

export const createTemplateRequest = z.object({
	key: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-z0-9-]+$/),
	name: z.string().min(1).max(64),
	description: z.string().max(2000).optional(),
	category: z.string().max(64).optional(),
	systemPrompt: z.string().min(1),
	scaffoldPrompt: z.string().min(1),
	skeletonKey: z
		.string()
		.max(64)
		.regex(/^[a-z0-9-]+$/)
		.nullish(),
	enabled: z.boolean().default(true),
});

export const updateTemplateRequest = createTemplateRequest.partial().omit({ key: true });

export const updateSettingsRequest = z.record(z.string(), z.unknown()).refine((v) => Object.keys(v).length > 0);

/** RSI 回滚：把某个策略制品的灰度候选指针清掉（回到当前 active）。 */
export const rsiRollbackRequest = z.object({
	kind: z.string().min(1).max(128),
});

export const adminCreateUserRequest = z.object({
	username: z.string().min(3).max(32),
	password: z.string().min(8).max(128),
	displayName: z.string().max(64).optional(),
	role: z.enum(["admin", "user"]).default("user"),
});

export const adminUpdateUserRequest = z.object({
	role: z.enum(["admin", "user"]).optional(),
	displayName: z.string().max(64).nullable().optional(),
	password: z.string().min(8).max(128).optional(),
});

export const createReleaseRequest = z.object({
	version: z
		.string()
		.max(32)
		.regex(/^[a-zA-Z0-9._-]+$/)
		.optional(),
	notes: z.string().max(2000).optional(),
	/** release visibility snapshot; omitted = inherit the project visibility (L2-CR2) */
	visibility: z.enum(["private", "public"]).optional(),
});

/** 管理员发布审核：通过 = 激活并上架，驳回 = 记录原因并终止该版本。 */
export const reviewReleaseRequest = z.object({
	action: z.enum(["approve", "reject"]),
	note: z.string().max(2000).optional(),
});

// ---------- response DTOs ----------

export interface UserDto {
	id: string;
	username: string;
	displayName: string | null;
	role: UserRole;
	status: "active" | "disabled";
	createdAt: string;
}

export interface AuthResponse {
	accessToken: string;
	expiresIn: number;
	user: UserDto;
}

export interface ProjectDto {
	/** 是否设置发布可视化图标（GET /projects/:id/logo） */
	hasLogo?: boolean;
	id: string;
	name: string;
	slug: string;
	description: string | null;
	templateKey: string | null;
	status: string;
	visibility: "private" | "public";
	activeReleaseId: string | null;
	conversationId: string | null;
	ownerId: string;
	ownerName?: string | null;
	publishedAt: string | null;
	createdAt: string;
	updatedAt: string;
}

export interface ConversationDto {
	id: string;
	projectId: string;
	title: string | null;
	status: string;
	activeModel: ModelOptionDto | null;
	pendingModel: ModelOptionDto | null;
	latestSequence: number;
	currentTurnId: string | null;
	createdAt: string;
}

/**
 * Response of POST /conversations/:id/messages: the persisted user message and the queued turn.
 * Ratified 2026-09-15 (WS2/WS4 agreement); turn/message progression then arrives over SSE.
 */
export interface SendMessageResponseDto {
	messageId: string;
	turnId: string;
}

export interface ModelOptionDto {
	id: string;
	providerId: string;
	providerName: string;
	modelId: string;
	displayName: string;
	contextWindow: number;
	isDefault: boolean;
}

/** Admin model management view: ModelOptionDto plus governance fields (GET /admin/models). */
export interface AdminModelDto extends ModelOptionDto {
	enabled: boolean;
	params?: Record<string, unknown>;
	createdAt?: string;
}

export interface ProviderDto {
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	apiKeyMasked: string | null; // e.g. "sk-…abcd"
	hasApiKey: boolean;
	enabled: boolean;
	createdAt: string;
}

// ---------- admin MCP servers (pi-mcp-adapter via per-workspace .mcp.json) ----------

export const MCP_TRANSPORTS = ["stdio", "http", "sse"] as const;
export type McpTransport = (typeof MCP_TRANSPORTS)[number];

/** Rows store transport as free text; unknown values degrade to stdio. */
export function asMcpTransport(value: string): McpTransport {
	return value === "http" || value === "sse" ? value : "stdio";
}

export const createMcpServerRequest = z.object({
	// key inside .mcp.json mcpServers; must survive shell/JSON round-trips
	name: z
		.string()
		.min(1)
		.max(64)
		.regex(/^[a-zA-Z0-9_-]+$/, "仅限字母、数字、下划线和连字符"),
	description: z.string().max(512).optional(),
	transport: z.enum(MCP_TRANSPORTS).default("stdio"),
	// stdio: argv[0] resolved inside the worker container (e.g. npx, node, /usr/bin/foo)
	command: z.string().min(1).max(1024).optional(),
	args: z.array(z.string().max(2048)).max(64).optional(),
	// stdio env values — stored AES-256-GCM encrypted, never returned in clear
	env: z.record(z.string().min(1).max(128), z.string().min(1).max(4096)).optional(),
	// http/sse endpoint
	url: z.string().url().max(2048).optional(),
	headers: z.record(z.string().min(1).max(128), z.string().min(1).max(4096)).optional(),
	enabled: z.boolean().default(true),
});

export const updateMcpServerRequest = createMcpServerRequest.partial();

/** Admin DTO: secret VALUES are never returned — only which keys are configured. */
export interface McpServerDto {
	id: string;
	name: string;
	description: string | null;
	transport: McpTransport;
	command: string | null;
	args: string[];
	url: string | null;
	envKeys: string[];
	headerKeys: string[];
	enabled: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface TemplateDto {
	id: string;
	key: string;
	name: string;
	description: string | null;
	category: string | null;
	systemPrompt: string;
	scaffoldPrompt: string;
	/** seeds packages/platform-worker/skeletons/{skeletonKey}/ into a fresh workspace; null = engine builds from scratch. */
	skeletonKey: string | null;
	enabled: boolean;
	version: number;
	updatedAt: string;
}

export interface ReleaseDto {
	id: string;
	projectId: string;
	projectName?: string;
	projectSlug?: string;
	releaseSeq: number;
	version: string;
	state: ReleaseState;
	visibility: "private" | "public";
	notes: string | null;
	artifactKind: string | null; // "static" | "node"
	sourceDigest: string | null;
	/** 发布来源快照；null = 实时工作区代码 */
	sourceSnapshotId: string | null;
	buildLog: string | null;
	url: string | null; // /apps/{slug} when active
	/** node artifacts: live runtime supervision state served from the worker */
	runtimeState: "starting" | "running" | "failed" | "stopped" | null;
	runtimePort: number | null;
	runtimeError: string | null;
	/** 审核驳回原因（state=rejected） */
	reviewNote: string | null;
	reviewedAt: string | null;
	reviewedBy: string | null;
	createdBy: string | null;
	createdAt: string;
	publishedAt: string | null;
}

/** User-visible template option (create page / template center). */
export interface TemplateOptionDto {
	id: string;
	key: string;
	name: string;
	description: string | null;
	category: string | null;
	updatedAt: string;
}

/** One published app card in the discovery gallery. */
export interface GalleryAppDto {
	/** 市场来源标志：nexbuild=发布应用（技能不进入 nexbuild 市场） */
	source?: string;
	/** 是否设置应用图标 */
	hasLogo?: boolean;
	projectId: string;
	name: string;
	slug: string;
	description: string | null;
	templateKey: string | null;
	ownerName: string | null;
	publishedAt: string | null;
	url: string; // /apps/{slug}/
	updatedAt: string;
}

/** One conversation branch of a project (会话历史/分支). */
export interface ConversationSummaryDto {
	id: string;
	projectId: string;
	title: string | null;
	status: string;
	latestSequence: number;
	currentTurnId: string | null;
	messageCount: number;
	sourceConversationId: string | null;
	copiedFromSequence: number | null;
	/** set when the branch was archived (L2-CR3) */
	archivedAt: string | null;
	updatedAt: string;
}

export const copyConversationRequest = z.object({
	/** copy the branch up to this sequence (defaults to a consistent current checkpoint). */
	fromSequence: z.number().int().min(0).optional(),
	title: z.string().min(1).max(120).optional(),
});

export const updateVisibilityRequest = z.object({
	visibility: z.enum(["private", "public"]),
});

export const deploymentActionRequest = z.object({
	action: z.enum(["deploy", "redeploy", "restart", "start", "stop", "remove", "backup"]),
	/** optional release to deploy (rollback/promote); defaults to the project's active release. */
	releaseId: z.string().uuid().optional(),
	/** remove also deletes the app data volume (data loss, requires explicit confirmation). */
	purgeVolume: z.boolean().optional(),
});

/** Aggregated usage of a published app (nb_app_usage_daily, admin 发布与运行). */
export interface AppUsageDto {
	/** Requests today (UTC calendar day). */
	requestsToday: number;
	/** Requests since tracking began. */
	requestsTotal: number;
	/** Most recent authorized request; null = never hit since tracking began. */
	lastRequestAt: string | null;
	/** 方向 F：今日/累计 5xx 类错误响应数（错误率 = errors / requests，分母为成功响应数）。 */
	errorsToday: number;
	errorsTotal: number;
	/** 今日/累计成功响应平均耗时（ms）；null = 无成功响应样本。 */
	avgLatencyMsToday: number | null;
	avgLatencyMsTotal: number | null;
}

/** One managed deployment (admin 发布与运行). */
export interface DeploymentDto {
	id: string;
	projectId: string;
	projectName: string | null;
	projectSlug: string | null;
	desiredState: "online" | "offline" | "deleted";
	observedState: "running" | "stopped" | "missing" | "failed" | "unknown";
	health: "healthy" | "unhealthy" | "starting" | "none";
	activeReleaseId: string | null;
	activeReleaseVersion: string | null;
	observedReleaseId: string | null;
	observedReleaseVersion: string | null;
	containerName: string | null;
	imageRef: string | null;
	imageDigest: string | null;
	networkName: string | null;
	networkAlias: string | null;
	volumeName: string | null;
	restartCount: number;
	lastError: string | null;
	url: string | null;
	drift: boolean;
	lastReconciledAt: string | null;
	updatedAt: string;
	/** Absent when the app has never been requested since usage tracking began. */
	usage?: AppUsageDto;
}

export interface DeploymentOperationDto {
	id: string;
	deploymentId: string;
	action: string;
	state: "queued" | "running" | "succeeded" | "failed";
	releaseId: string | null;
	requestedBy: string | null;
	requestedByName?: string | null;
	error: string | null;
	payload: unknown;
	result: unknown;
	startedAt: string | null;
	finishedAt: string | null;
	createdAt: string;
}

/** Live Docker inventory of one deployment's container (from the Engine, not the DB). */
export interface DeploymentResourcesDto {
	containerId: string | null;
	containerName: string | null;
	image: string | null;
	imageDigest: string | null;
	state: string | null;
	status: string | null;
	health: string | null;
	startedAt: string | null;
	finishedAt: string | null;
	restartCount: number;
	platform: string | null;
	networks: { name: string; ipAddress: string | null; aliases: string[]; subnet: string | null }[];
	volumes: { name: string | null; destination: string; mode: string }[];
	labels: Record<string, string>;
	env: { key: string; value: string }[];
	limits: { cpus: number | null; memoryMb: number | null; pidsLimit: number | null };
	ports: { containerPort: number; protocol: string }[];
}

export interface DeploymentLogsDto {
	containerName: string | null;
	lines: string[];
	truncated: boolean;
}

/** —— 数据库页签（工作台 预览/代码/数据库/发布）：应用数据浏览 —— */

export const DATA_FILE_KINDS = ["json", "sqlite", "csv", "text", "other"] as const;
export type DataFileKind = (typeof DATA_FILE_KINDS)[number];

/** One data file of the generated app (workspace draft or published app volume). */
export interface DataFileDto {
	path: string;
	size: number;
	kind: DataFileKind;
	modifiedAt: string | null;
	/** "workspace" = draft/preview data; "volume" = published app data volume. */
	source: "workspace" | "volume";
}

export interface DataFilesDto {
	source: "workspace" | "volume";
	volumeName: string | null;
	files: DataFileDto[];
	/** true when some directories were skipped (size/count caps). */
	truncated: boolean;
}

export interface DataFileContentDto {
	path: string;
	kind: DataFileKind;
	size: number;
	/** text/json/csv content (size-capped); null for binary kinds such as sqlite. */
	content: string | null;
	truncated: boolean;
}

export interface SqliteTablesDto {
	path: string;
	tables: { name: string; rowCount: number | null }[];
	/** schema DDL per table for the schema view. */
	schema: { name: string; sql: string | null }[];
}

export interface SqliteRowsDto {
	path: string;
	table: string;
	columns: string[];
	rows: (string | number | null)[][];
	total: number | null;
	offset: number;
	limit: number;
	truncated: boolean;
}

/** Response of GET /projects/:id/app-access: a short-lived tokenized URL for a private published app. */
export interface AppAccessDto {
	url: string; // /apps/{slug}/?nb_access=<hmac>
	expiresAt: string; // ISO; token TTL ~15min, cookie continuation after first open
}

export interface ExportDto {
	projectId: string;
	fileName: string;
	downloadUrl: string; // /api/v1/projects/{id}/export/download?token=...
	sizeBytes: number | null;
	createdAt: string;
}

/** Playwright 冒烟检查状态（nb_previews.smoke_status）；passed/failed/skipped 由 worker 冒烟写入。 */
export type PreviewSmokeState = "pending" | "passed" | "failed" | "skipped";

/**
 * 运行中预览服务的进程日志尾（worker 定期刷入 redis，api 读出）。api 为 null = 该预览无后端。
 * 预览未运行/刚停时 web 为空串（redis 键随预览销毁删除）。
 */
export interface PreviewLogsDto {
	web: string;
	api: string | null;
}

export interface PreviewDto {
	id: string;
	projectId: string;
	state: string;
	url: string | null; // /preview/{id}/
	/** full-stack previews: backend port; /preview/{id}/api/* is proxied to it (L3 request) */
	apiPort: number | null;
	hasBackend: boolean;
	error: string | null;
	lastHeartbeatAt: string | null;
	/** code snapshot this preview serves; null = live workspace */
	snapshotId: string | null;
	/** Playwright 冒烟结果（ready 后异步执行，不影响 preview 状态）；pending = 未运行 */
	smokeStatus: PreviewSmokeState;
	/** 冒烟错误列表（每条已截断）；passed = []；未运行 = null */
	smokeErrors: string[] | null;
}

/** One immutable per-turn source snapshot of a project workspace. */
export interface CodeSnapshotDto {
	id: string;
	projectId: string;
	turnId: string | null;
	turnIndex: number;
	bytes: number;
	label: string | null;
	createdAt: string;
}

export interface WorkspaceFileDto {
	path: string;
	size: number;
	dir: boolean;
}

export interface WorkspaceFileContentDto {
	path: string;
	content: string;
	size: number;
	truncated: boolean;
}

export interface OverviewDto {
	users: number;
	activeUsers: number;
	projects: number;
	projectsByStatus: Record<string, number>;
	runningTurns: number;
	queuedTurns: number;
	activePreviews: number;
	releases: number;
	publishedApps: number;
	generationConcurrency: number;
	/** node-artifact runtime counters (L2-CR4, v2) */
	runningRuntimes: number;
	failedRuntimes: number;
	/** managed Docker deployments (v3): total rows and how many drifted */
	deployments?: number;
	driftedDeployments?: number;
}

/** 运营漏斗（方向 A）：创建 → 首次预览 → 首次发布 → 上线被访问，均为去重项目数。 */
export interface InsightsFunnelDto {
	/** 非归档项目总数。 */
	created: number;
	/** 曾启动过预览的项目数（nb_previews 任一行）。 */
	previewed: number;
	/** 有活跃发布（active_release_id 非空）的项目数。 */
	published: number;
	/** 上线后被访问过（nb_app_usage_daily 任一行）的项目数。 */
	visited: number;
}

/** 平台趋势单日点（UTC 日）：新建项目 / 应用访问与错误 / token 消耗。 */
export interface InsightsDailyPointDto {
	/** "YYYY-MM-DD" (UTC)。 */
	day: string;
	newProjects: number;
	appRequests: number;
	/** 当日应用 5xx 类错误响应数（错误率 = appErrors / max(appRequests,1)）。 */
	appErrors: number;
	inputTokens: number;
	outputTokens: number;
}

/** 应用维度访问趋势：按窗口内访问量取 Top N，series 与 daily 窗口对齐（索引即天数偏移）。 */
export interface InsightsAppDto {
	projectId: string;
	name: string;
	requestsWindow: number;
	requestsTotal: number;
	/** 窗口内 5xx 错误响应数与平均成功响应耗时（ms；null = 无成功样本）。 */
	errorsWindow: number;
	avgLatencyMs: number | null;
	series: number[];
}

/** 管理台监控告警（方向 F）：服务端按阈值/健康状态计算，概览页直接渲染。 */
export interface InsightsAlertDto {
	level: "warning" | "critical";
	kind: "failed_runtime" | "drifted_deployment" | "high_error_rate";
	message: string;
	/** 高错误率告警关联的应用（kind=high_error_rate 时提供）。 */
	appProjectId?: string;
}

/** GET /admin/insights?days=N 的响应体（管理台概览漏斗/趋势/应用维度/告警）。 */
export interface InsightsDto {
	days: number;
	funnel: InsightsFunnelDto;
	daily: InsightsDailyPointDto[];
	topApps: InsightsAppDto[];
	alerts: InsightsAlertDto[];
}

export interface AuditDto {
	id: string;
	actorId: string | null;
	actorName?: string | null;
	action: string;
	resourceType: string | null;
	resourceId: string | null;
	payload: unknown;
	createdAt: string;
}

export interface TokenUsageSummaryDto {
	totalInputTokens: number;
	totalOutputTokens: number;
	totalCacheReadTokens: number;
	totalCacheWriteTokens: number;
	byModel: {
		modelId: string;
		displayName: string;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		turns: number;
	}[];
	byUser: {
		userId: string;
		username: string;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		turns: number;
	}[];
	byProject: {
		projectId: string;
		projectName: string;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		turns: number;
	}[];
	/** 按天（UTC 日）聚合的时间序列，升序；管理台画趋势条用。 */
	byDay: {
		day: string;
		inputTokens: number;
		outputTokens: number;
		cacheReadTokens: number;
		cacheWriteTokens: number;
		turns: number;
	}[];
}

// ---------- RSI 飞轮（生成质量自改进） ----------

export interface RsiClusterDto {
	signature: string;
	code: string | null;
	count: number;
	sampleErrors: string[];
}

export interface RsiArtifactViewDto {
	kind: string;
	version: number;
	contentHash: string;
	source: string;
	candidateVersion: number | null;
	canaryPercent: number;
	updatedAt: string;
}

export interface RsiProposalPatchDto {
	kind: string;
	baseVersion: number | null;
	rationale: string;
	expectedMetric?: string;
	/** 候选内容摘要（完整内容只在 run 记录里，DTO 给长度与预览）。 */
	contentChars: number;
	contentPreview: string;
}

export interface RsiEvalVariantDto {
	passed: number;
	total: number;
	passRate: number;
	totalTokens: number;
	totalDurationMs: number;
}

export interface RsiEvalReportDto {
	decision: "promote" | "reject";
	reasons: string[];
	baseline: RsiEvalVariantDto;
	candidate: RsiEvalVariantDto;
	wins: string[];
	losses: string[];
	cases: Array<{
		caseId: string;
		baselinePassed: boolean;
		candidatePassed: boolean;
		repairRounds?: number;
		signature?: string;
	}>;
}

export interface RsiRunDto {
	id: string;
	status: string;
	requestedBy: string | null;
	days: number;
	clusterCount: number;
	summary: string | null;
	clusters: RsiClusterDto[];
	proposal: {
		summary?: string;
		patches: RsiProposalPatchDto[];
		evalCases: Array<{ id: string; prompt: string }>;
	} | null;
	evalReport: RsiEvalReportDto | null;
	error: string | null;
	createdAt: string;
	updatedAt: string;
	finishedAt: string | null;
}

export interface RsiOverviewDto {
	days: number;
	totalOutcomes: number;
	failureRate: number;
	outcomesByState: Record<string, number>;
	outcomesByCode: Record<string, number>;
	buildGate: Record<string, number>;
	smoke: Record<string, number>;
	topClusters: RsiClusterDto[];
	artifacts: RsiArtifactViewDto[];
	runs: RsiRunDto[];
}

export interface ApiErrorBody {
	error: {
		code: string;
		message: string;
		details?: unknown;
		retryable?: boolean;
	};
}
