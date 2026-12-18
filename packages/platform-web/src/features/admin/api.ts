// Thin admin API wrappers over the shared HTTP client (src/api/client).
// DTO types come from @nexbuild/platform-shared (frozen contract); request payload types are
// inferred from the shared zod schemas (typeof schema._input) so nothing is re-declared here.
// Mutations always carry an Idempotency-Key per architecture §5.
import type {
	AuditDto,
	adminCreateUserRequest,
	adminUpdateUserRequest,
	createMcpServerRequest,
	createModelRequest,
	createProviderRequest,
	createTemplateRequest,
	DeploymentDesiredState,
	DeploymentDto,
	DeploymentLogsDto,
	DeploymentObservedState,
	DeploymentOperationDto,
	DeploymentResourcesDto,
	deploymentActionRequest,
	InsightsDto,
	McpServerDto,
	ModelOptionDto,
	OverviewDto,
	PlatformSettings,
	PreviewDto,
	PreviewSmokeState,
	ProviderDto,
	ReleaseDto,
	ReleaseState,
	RsiOverviewDto,
	RsiRunDto,
	TemplateDto,
	TokenUsageSummaryDto,
	UserDto,
	updateMcpServerRequest,
	updateModelRequest,
	updateProviderRequest,
	updateTemplateRequest,
} from "@nexbuild/platform-shared";
import { api, newIdempotencyKey } from "../../api/client";
import { startPreview } from "../../api/resources";

// ---------- payload types inferred from the frozen zod schemas ----------

export type AdminCreateUserInput = typeof adminCreateUserRequest._input;
export type AdminUpdateUserInput = typeof adminUpdateUserRequest._input;
export type CreateProviderInput = typeof createProviderRequest._input;
export type UpdateProviderInput = typeof updateProviderRequest._input;
export type CreateModelInput = typeof createModelRequest._input;
export type UpdateModelInput = typeof updateModelRequest._input;
export type CreateTemplateInput = typeof createTemplateRequest._input;
export type UpdateTemplateInput = typeof updateTemplateRequest._input;
export type DeploymentActionInput = typeof deploymentActionRequest._input;

/** 部署健康度（DeploymentDto.health）。契约未导出常量数组，故按字段联合类型声明。 */
export type DeploymentHealth = DeploymentDto["health"];

/**
 * Admin model row. The shared contract only defines ModelOptionDto (selector view, no
 * `enabled`); GET /admin/models returns admin rows joined with the provider name, so the
 * admin-only fields are added here. Flagged to the orchestrator as a contract gap.
 */
export interface AdminModelDto extends ModelOptionDto {
	enabled: boolean;
	params?: Record<string, unknown>;
	createdAt?: string;
}

/** Result of POST /admin/{providers,models}/:id/test (WS2 spec: {ok, message}). */
export interface ConnectivityTestDto {
	ok: boolean;
	message?: string | null;
}

/** Paginated list envelope. Server convention is {items, total}; a bare array is tolerated. */
export interface Page<T> {
	items: T[];
	total: number | null;
}

export interface ListParams {
	limit: number;
	offset: number;
}

function toPage<T>(data: unknown): Page<T> {
	if (Array.isArray(data)) return { items: data as T[], total: null };
	const envelope = data as { items?: unknown; total?: unknown } | null;
	const items = Array.isArray(envelope?.items) ? (envelope.items as T[]) : [];
	const total = typeof envelope?.total === "number" ? envelope.total : null;
	return { items, total };
}

function toList<T>(data: unknown): T[] {
	return toPage<T>(data).items;
}

// ---------- overview ----------

/**
 * GET /admin/overview 的实际响应：冻结的 OverviewDto 之外，服务端还返回 v3 部署计数。
 * 契约尚未收录 deployments/driftedDeployments，故在管理台本地按可选声明：
 * 服务端未返回时字段为 undefined，概览页显示 “—”而不是 0。
 */
export interface AdminOverviewDto extends OverviewDto {
	/** 部署计数（v3，发布与运行）：服务端未返回时概览页显示 “—”，不按 0 渲染。 */
	deployments?: number;
	/** 漂移或异常的部署数（v3）；未返回时不渲染该副标题。 */
	driftedDeployments?: number;
}

export function fetchOverview(): Promise<AdminOverviewDto> {
	return api<AdminOverviewDto>("/admin/overview");
}

export function fetchInsights(days = 30): Promise<InsightsDto> {
	return api<InsightsDto>("/admin/insights", { query: { days } });
}

// ---------- users ----------

export async function fetchUsers(params: ListParams): Promise<Page<UserDto>> {
	return toPage<UserDto>(
		await api<unknown>("/admin/users", { query: { limit: params.limit, offset: params.offset } }),
	);
}

export function createUser(input: AdminCreateUserInput): Promise<UserDto> {
	return api<UserDto>("/admin/users", { method: "POST", body: input, idempotencyKey: newIdempotencyKey() });
}

export function updateUser(id: string, input: AdminUpdateUserInput): Promise<UserDto> {
	return api<UserDto>(`/admin/users/${id}`, { method: "PUT", body: input, idempotencyKey: newIdempotencyKey() });
}

export function setUserEnabled(id: string, enabled: boolean): Promise<UserDto> {
	return api<UserDto>(`/admin/users/${id}/${enabled ? "enable" : "disable"}`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
	});
}

// ---------- providers ----------

export async function fetchProviders(): Promise<ProviderDto[]> {
	return toList<ProviderDto>(await api<unknown>("/admin/providers"));
}

export function createProvider(input: CreateProviderInput): Promise<ProviderDto> {
	return api<ProviderDto>("/admin/providers", { method: "POST", body: input, idempotencyKey: newIdempotencyKey() });
}

export function updateProvider(id: string, input: UpdateProviderInput): Promise<ProviderDto> {
	return api<ProviderDto>(`/admin/providers/${id}`, {
		method: "PUT",
		body: input,
		idempotencyKey: newIdempotencyKey(),
	});
}

export function deleteProvider(id: string): Promise<void> {
	return api<void>(`/admin/providers/${id}`, { method: "DELETE", idempotencyKey: newIdempotencyKey() });
}

export function testProvider(id: string): Promise<ConnectivityTestDto> {
	return api<ConnectivityTestDto>(`/admin/providers/${id}/test`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
		timeoutMs: 20_000,
	});
}

export interface MergeDesktopResult {
	ok: boolean;
	target: string;
	moved: number;
	deduped: number;
	desktopModelsProcessed: number;
}

/** 网关收敛：把 desktop:* 供应商下的模型迁到共享网关供应商（重复 modelId 去重）。 */
export function mergeDesktopProviders(targetProviderId: string): Promise<MergeDesktopResult> {
	return api<MergeDesktopResult>("/admin/providers/merge-desktop", {
		method: "POST",
		body: { targetProviderId },
		idempotencyKey: newIdempotencyKey(),
	});
}

export interface CleanupAutoResult {
	ok: boolean;
	deleted: string[];
}

/** 清理空的桌面按人供应商（合并/收敛后的凭证壳或失效残留）。 */
export function cleanupAutoProviders(): Promise<CleanupAutoResult> {
	return api<CleanupAutoResult>("/admin/providers/cleanup-auto", {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
	});
}

// ---------- models ----------

export interface ApplyModelProfileInput {
	modelId: string;
	contextWindow?: number;
	maxTokens?: number | null;
	thinking?: string;
	thinkingLevel?: string;
	thinkingBudget?: number | null;
	supportsVision?: boolean;
}

export interface ApplyModelProfileResult {
	ok: boolean;
	modelId: string;
	updated: number;
}

/** 按 modelId 把能力配置一次性应用到所有供应商下的副本（简化多副本管理）。 */
export function applyModelProfile(input: ApplyModelProfileInput): Promise<ApplyModelProfileResult> {
	return api<ApplyModelProfileResult>("/admin/models/apply-profile", {
		method: "POST",
		body: input,
		idempotencyKey: newIdempotencyKey(),
	});
}

export async function fetchModels(): Promise<AdminModelDto[]> {
	return toList<AdminModelDto>(await api<unknown>("/admin/models"));
}

export function createModel(input: CreateModelInput): Promise<AdminModelDto> {
	return api<AdminModelDto>("/admin/models", { method: "POST", body: input, idempotencyKey: newIdempotencyKey() });
}

export function updateModel(id: string, input: UpdateModelInput): Promise<AdminModelDto> {
	return api<AdminModelDto>(`/admin/models/${id}`, {
		method: "PUT",
		body: input,
		idempotencyKey: newIdempotencyKey(),
	});
}

export function deleteModel(id: string): Promise<void> {
	return api<void>(`/admin/models/${id}`, { method: "DELETE", idempotencyKey: newIdempotencyKey() });
}

export function testModel(id: string): Promise<ConnectivityTestDto> {
	return api<ConnectivityTestDto>(`/admin/models/${id}/test`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
		timeoutMs: 20_000,
	});
}

export function setDefaultModel(id: string): Promise<AdminModelDto> {
	return api<AdminModelDto>(`/admin/models/${id}/set-default`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
	});
}

// ---------- templates ----------

export async function fetchTemplates(): Promise<TemplateDto[]> {
	return toList<TemplateDto>(await api<unknown>("/admin/templates"));
}

export function createTemplate(input: CreateTemplateInput): Promise<TemplateDto> {
	return api<TemplateDto>("/admin/templates", { method: "POST", body: input, idempotencyKey: newIdempotencyKey() });
}

export function updateTemplate(id: string, input: UpdateTemplateInput): Promise<TemplateDto> {
	return api<TemplateDto>(`/admin/templates/${id}`, {
		method: "PUT",
		body: input,
		idempotencyKey: newIdempotencyKey(),
	});
}

/** WS2 spec: templates referenced by projects cannot be deleted (server rejects; disable instead). */
export function deleteTemplate(id: string): Promise<void> {
	return api<void>(`/admin/templates/${id}`, { method: "DELETE", idempotencyKey: newIdempotencyKey() });
}

// ---------- settings ----------

export function fetchSettings(): Promise<PlatformSettings> {
	return api<PlatformSettings>("/admin/settings");
}

export function updateSettings(patch: Partial<PlatformSettings>): Promise<PlatformSettings> {
	return api<PlatformSettings>("/admin/settings", {
		method: "PUT",
		body: patch,
		idempotencyKey: newIdempotencyKey(),
	});
}

// ---------- releases ----------

export interface AdminReleaseQuery extends ListParams {
	/** Best-effort server-side filter; not part of the frozen contract — unknown query params are
	 * dropped by Fastify defaults, and releases.tsx additionally filters the loaded page client-side. */
	state?: ReleaseState;
	/** 同上：仅用于部署回滚的版本选择（按项目取 releases）。 */
	projectId?: string;
}

/**
 * GET /admin/releases 列表项：冻结的 ReleaseDto 之外，服务端为审核页追加了 latestSmoke ——
 * sourceSnapshotId 对应预览行的最近一条非 pending 冒烟结果；无快照/无记录时字段缺省。
 */
export interface AdminReleaseListItem extends ReleaseDto {
	latestSmoke?: { status: PreviewSmokeState; errors: string[] | null; checkedAt: string };
}

export async function fetchAdminReleases(params: AdminReleaseQuery): Promise<Page<AdminReleaseListItem>> {
	return toPage<AdminReleaseListItem>(
		await api<unknown>("/admin/releases", {
			query: {
				limit: params.limit,
				offset: params.offset,
				state: params.state || undefined,
				project_id: params.projectId || undefined,
			},
		}),
	);
}

/**
 * 审核页「预览」：复用 user 路由 POST /projects/:id/preview（assertProjectAccess 对 admin 放行）。
 * snapshotId 传 release.sourceSnapshotId → 源码快照预览（非构建产物）；幂等键由 client 生成。
 * 返回的 PreviewDto.url 指向 /preview/{id}/（匿名能力令牌），admin 直接 window.open 即可。
 */
export function startProjectPreview(projectId: string, snapshotId: string): Promise<PreviewDto> {
	return startPreview(projectId, snapshotId);
}

export function rollbackRelease(id: string): Promise<ReleaseDto> {
	return api<ReleaseDto>(`/releases/${id}/rollback`, { method: "POST", idempotencyKey: newIdempotencyKey() });
}

export function offlineRelease(id: string): Promise<ReleaseDto> {
	return api<ReleaseDto>(`/releases/${id}/offline`, { method: "POST", idempotencyKey: newIdempotencyKey() });
}

/**
 * F7 运行时运维：重启 node 制品的受管进程（worker 结束旧进程 → 按当前制品重新拉起 → 健康检查）。
 * 走管理台专用路由 POST /admin/releases/:id/restart-runtime：跨项目列表里的记录可能不属于当前
 * 管理员（owner 路由 /releases/:id/restart-runtime 对非属主返回 404），admin 路由显式免属主校验，
 * 审计 payload 记录 byAdmin。服务端校验：仅 active 的 node 制品（否则 409 CONFLICT）。
 */
export function restartReleaseRuntime(id: string): Promise<ReleaseDto> {
	return api<ReleaseDto>(`/admin/releases/${id}/restart-runtime`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
		timeoutMs: 60_000, // 入队 + 列表刷新期间的等待；worker 侧健康检查在后台完成
	});
}

/** 发布审核：approve = 激活并交接部署/上架；reject = 记录驳回原因。仅 pending_review（否则 409）。 */
export function reviewRelease(id: string, body: { action: "approve" | "reject"; note?: string }): Promise<ReleaseDto> {
	return api<ReleaseDto>(`/admin/releases/${id}/review`, {
		method: "POST",
		body,
		idempotencyKey: newIdempotencyKey(),
	});
}

// ---------- deployments（发布与运行，v3） ----------

/**
 * GET /admin/deployments 的过滤参数。冻结契约只固定了响应形状（{items,total}），查询参数按
 * 服务端既有约定用 snake_case 发送；服务端若忽略未知参数，页面再对已加载页做一次本地过滤兜底
 * （与 releases.tsx 的 state 过滤同构），保证接口演进期间筛选始终可用。
 */
export interface AdminDeploymentQuery extends ListParams {
	desiredState?: DeploymentDesiredState;
	observedState?: DeploymentObservedState;
	health?: DeploymentHealth;
	/** true=仅漂移，false=仅无漂移，undefined=全部。 */
	drift?: boolean;
	/** 项目名/slug 关键字搜索。 */
	search?: string;
}

export async function fetchAdminDeployments(query: AdminDeploymentQuery): Promise<Page<DeploymentDto>> {
	return toPage<DeploymentDto>(
		await api<unknown>("/admin/deployments", {
			query: {
				limit: query.limit,
				offset: query.offset,
				desired_state: query.desiredState || undefined,
				observed_state: query.observedState || undefined,
				health: query.health || undefined,
				drift: query.drift,
				q: query.search || undefined,
			},
		}),
	);
}

export function fetchDeployment(id: string): Promise<DeploymentDto> {
	return api<DeploymentDto>(`/admin/deployments/${id}`);
}

/** 实时 Docker 清单（容器/网络/IP/卷/限额/标签/端口）；容器不在时各字段为 null。 */
export function fetchDeploymentResources(id: string): Promise<DeploymentResourcesDto> {
	return api<DeploymentResourcesDto>(`/admin/deployments/${id}/resources`, { timeoutMs: 20_000 });
}

export function fetchDeploymentLogs(id: string, tail = 200): Promise<DeploymentLogsDto> {
	return api<DeploymentLogsDto>(`/admin/deployments/${id}/logs`, { query: { tail }, timeoutMs: 20_000 });
}

export async function fetchDeploymentOperations(id: string, params: ListParams): Promise<Page<DeploymentOperationDto>> {
	return toPage<DeploymentOperationDto>(
		await api<unknown>(`/admin/deployments/${id}/operations`, {
			query: { limit: params.limit, offset: params.offset },
		}),
	);
}

/**
 * POST /admin/deployments/:id/actions（admin 越权）。响应体形状服务端未在契约里固定
 * （操作记录 / {operation,deployment} 两种都可能），调用方只据此判断“已受理”，
 * 随后一律重新拉取列表与操作记录，不依赖响应字段。
 */
export function deploymentAction(id: string, input: DeploymentActionInput): Promise<DeploymentOperationDto> {
	return api<DeploymentOperationDto>(`/admin/deployments/${id}/actions`, {
		method: "POST",
		body: input,
		idempotencyKey: newIdempotencyKey(),
		timeoutMs: 30_000,
	});
}

/**
 * 回滚版本选择：该项目的 releases（含历史版本）。优先用户侧按项目取列表（admin 同样通过项目访问校验），
 * 失败时回退到跨项目管理台列表并按 projectId 过滤。
 */
export async function fetchDeploymentReleaseOptions(projectId: string): Promise<ReleaseDto[]> {
	try {
		return toList<ReleaseDto>(await api<unknown>(`/projects/${projectId}/releases`));
	} catch {
		const page = await fetchAdminReleases({ limit: 200, offset: 0, projectId });
		return page.items.filter((row) => row.projectId === projectId);
	}
}

// ---------- RSI 飞轮（生成质量自改进） ----------

export function fetchRsiOverview(days = 7): Promise<RsiOverviewDto> {
	return api<RsiOverviewDto>("/admin/rsi", { query: { days } });
}

export function triggerRsiMine(days = 7): Promise<RsiRunDto> {
	return api<RsiRunDto>("/admin/rsi/mine", {
		method: "POST",
		body: { days },
		idempotencyKey: newIdempotencyKey(),
	});
}

export function evaluateRsiRun(runId: string): Promise<{ id: string; status: string }> {
	return api<{ id: string; status: string }>(`/admin/rsi/runs/${runId}/evaluate`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
	});
}

export function promoteRsiRun(runId: string): Promise<{ id: string; status: string }> {
	return api<{ id: string; status: string }>(`/admin/rsi/runs/${runId}/promote`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
	});
}

export function rollbackRsiArtifact(kind: string): Promise<{ ok: boolean; kind: string }> {
	return api<{ ok: boolean; kind: string }>("/admin/rsi/rollback", {
		method: "POST",
		body: { kind },
		idempotencyKey: newIdempotencyKey(),
	});
}

// ---------- audits ----------

export interface AuditQuery extends ListParams {
	/** action keyword (server matches action names). */
	action?: string;
	/** actor user id. */
	actorId?: string;
	resourceType?: string;
}

export async function fetchAudits(query: AuditQuery): Promise<Page<AuditDto>> {
	return toPage<AuditDto>(
		await api<unknown>("/admin/audits", {
			query: {
				action: query.action || undefined,
				actor_id: query.actorId || undefined,
				resource_type: query.resourceType || undefined,
				limit: query.limit,
				offset: query.offset,
			},
		}),
	);
}

// ---------- token usage ----------

/** 冻结契约（架构 §5）：GET /admin/token-usage?bucket=&user_id=。 */
export type UsageBucket = "day" | "week" | "month";

export interface TokenUsageQuery {
	bucket?: UsageBucket;
	userId?: string;
}

/** bucket → 时间窗口映射（用于下面的 from/to 兼容参数）。 */
const BUCKET_WINDOW_DAYS: Record<UsageBucket, number> = { day: 1, week: 7, month: 30 };

/**
 * 契约冲突（已由编排方仲裁）：ws2-server.md 写的是 ?from&to，权威基线（00-architecture.md §5）
 * 是 ?bucket=&user_id=。WS2 两套参数都实现（from/to 优先、bucket 推导窗口、user_id 过滤生效）；
 * 前端两组参数一起发送，from/to 由 bucket 按 day=24h / week=7d / month=30d 推导。
 */
export function fetchTokenUsage(query: TokenUsageQuery = {}): Promise<TokenUsageSummaryDto> {
	const bucket = query.bucket ?? "day";
	const to = new Date();
	const from = new Date(to.getTime() - BUCKET_WINDOW_DAYS[bucket] * 24 * 60 * 60 * 1000);
	return api<TokenUsageSummaryDto>("/admin/token-usage", {
		query: {
			bucket,
			user_id: query.userId || undefined,
			from: from.toISOString(),
			to: to.toISOString(),
		},
	});
}

// ---------- MCP servers（pi-mcp-adapter，每工作区 .mcp.json） ----------

export type CreateMcpServerInput = typeof createMcpServerRequest._input;
export type UpdateMcpServerInput = typeof updateMcpServerRequest._input;

export async function fetchMcpServers(): Promise<McpServerDto[]> {
	return toList<McpServerDto>(await api<unknown>("/admin/mcp-servers"));
}

export function createMcpServer(input: CreateMcpServerInput): Promise<McpServerDto> {
	return api<McpServerDto>("/admin/mcp-servers", {
		method: "POST",
		body: input,
		idempotencyKey: newIdempotencyKey(),
	});
}

export function updateMcpServer(id: string, input: UpdateMcpServerInput): Promise<McpServerDto> {
	return api<McpServerDto>(`/admin/mcp-servers/${id}`, {
		method: "PUT",
		body: input,
		idempotencyKey: newIdempotencyKey(),
	});
}

export function deleteMcpServer(id: string): Promise<void> {
	return api<void>(`/admin/mcp-servers/${id}`, { method: "DELETE", idempotencyKey: newIdempotencyKey() });
}

/** stdio 探活 = 进程可拉起；http/sse 探活 = GET 返回任意状态码。 */
export function testMcpServer(id: string): Promise<ConnectivityTestDto> {
	return api<ConnectivityTestDto>(`/admin/mcp-servers/${id}/test`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
		timeoutMs: 20_000,
	});
}
