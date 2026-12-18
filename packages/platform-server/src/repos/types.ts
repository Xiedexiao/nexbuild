// Repository interfaces: the single injectable data-access seam for route modules.
// Routes depend only on these interfaces (plus lib services); the drizzle/pg implementation
// lives in repos/pg*.ts and structured in-memory fakes power the route-level tests.
// Row types come from the FROZEN shared schema; DTO mapping stays in lib/dto.ts.
import type { PlatformEventType, TokenUsageSummaryDto } from "@nexbuild/platform-shared";
import type {
	ArtifactVersionRow,
	AuditRow,
	ConversationRow,
	codeSnapshots,
	DeploymentOperationRow,
	DeploymentRow,
	deployNodes,
	EventRow,
	GenerationOutcomeRow,
	InteractionRow,
	McpServerRow,
	ModelRow,
	PreviewRow,
	ProjectRow,
	ProviderRow,
	ReleaseRow,
	RsiRunRow,
	SettingRow,
	TemplateRow,
	TurnRow,
	UserRow,
} from "@nexbuild/platform-shared/schema";

/** nb_deploy_nodes row. The shared schema exports no Row alias for it, so it is derived here. */
export type DeployNodeRow = typeof deployNodes.$inferSelect;

export interface DeployNodesRepo {
	/** nb_deploy_nodes.id IS the node id (NB_NODE_ID), not a generated uuid. */
	findByNodeId(nodeId: string): Promise<DeployNodeRow | undefined>;
	/** Every registered node, most recent heartbeat first. */
	list(): Promise<DeployNodeRow[]>;
}

export interface Paginated<T> {
	rows: T[];
	total: number;
}

/**
 * Offset/limit for list endpoints whose frozen response contract is a bare array, so the bound has
 * to be applied server-side rather than negotiated with the client.
 */
export interface ListPage {
	limit: number;
	offset: number;
}

export interface ProjectWithConversation extends ProjectRow {
	conversationId: string | null;
	/** Owner display name (nb_users left join); null when the user row is gone. */
	ownerName: string | null;
	/** published_at of the active release (F4 fallback while nb_projects.published_at is null). */
	activeReleasePublishedAt: Date | null;
}

export interface ProjectWithOwner {
	project: ProjectRow;
	ownerName: string | null;
	activeReleasePublishedAt: Date | null;
}

/** One conversation of a project + its message count (GET /projects/:id/conversations). */
export interface ConversationSummaryRow {
	conversation: ConversationRow;
	messageCount: number;
}

/** One gallery card candidate (published + public project joined with its owner/active release). */
export interface GalleryProjectRow {
	project: ProjectRow;
	ownerName: string | null;
	activeReleasePublishedAt: Date | null;
}

export interface ConversationWithProject {
	conversation: ConversationRow;
	project: ProjectRow;
}

export interface TurnWithOwnership {
	turn: TurnRow;
	conversation: ConversationRow;
	project: ProjectRow;
}

export interface InteractionWithOwnership {
	interaction: InteractionRow;
	conversation: ConversationRow;
	project: ProjectRow;
}

export interface PreviewWithProject {
	preview: PreviewRow;
	project: ProjectRow;
}

/** Model row joined with the provider fields routes need (display name, dialect, test target). */
export interface ModelWithProvider {
	model: ModelRow;
	providerName: string;
	providerApi: string;
	providerBaseUrl: string;
	providerKeyCipher: string | null;
}

export interface ReleaseWithProject {
	release: ReleaseRow;
	projectName: string;
	projectSlug: string;
	/** Owner check without a second query (data-level violations answer 404). */
	projectOwnerId: string;
	/** Creator username for display (ReleaseDto.createdBy); falls back to the uuid when unknown. */
	createdByUsername: string | null;
}

/**
 * One nb_deployments row joined with the project identity and the version strings the deployment
 * DTO needs (nb_deployments itself only stores release ids).
 */
export interface DeploymentWithProject {
	deployment: DeploymentRow;
	projectName: string | null;
	projectSlug: string | null;
	/** version of active_release_id / observed_release_id; null when unset or the release is gone. */
	activeReleaseVersion: string | null;
	observedReleaseVersion: string | null;
}

/** GET /admin/deployments filters (drift = desired online but observed != running). */
export interface DeploymentListFilter {
	projectId?: string;
	/** `q` (B6) matches the project name or slug, case-insensitively. */
	q?: string;
	desiredState?: string;
	observedState?: string;
	health?: string;
	drift?: boolean;
	limit: number;
	offset: number;
}

export interface CreateDeploymentInput {
	id: string;
	projectId: string;
	desiredState: string;
	activeReleaseId: string | null;
}

export interface DeploymentOperationWithRequester extends DeploymentOperationRow {
	/** nb_users.username of requested_by; null for deployer/service-initiated operations. */
	requestedByName: string | null;
}

export interface CreateDeploymentOperationInput {
	id: string;
	deploymentId: string;
	projectId: string;
	releaseId: string | null;
	action: string;
	/** Client-supplied key that makes a repeated command return the same operation. */
	idempotencyKey: string | null;
	requestedBy: string | null;
	payload: unknown;
}

export interface AuditWithActor extends AuditRow {
	actorName: string | null;
}

/** One event to append; sequence allocation happens inside the repository (frozen §6 rule). */
export interface EventEntry {
	type: PlatformEventType;
	payload: unknown;
	turnId?: string | null;
}

export interface AuditEntryInput {
	actorId: string | null;
	action: string;
	resourceType?: string | null;
	resourceId?: string | null;
	payload?: unknown;
}

export interface AuditListFilter {
	actorId?: string;
	action?: string;
	resourceType?: string;
	limit: number;
	offset: number;
}

export interface TokenUsageQuery {
	from?: Date;
	to?: Date;
	userId?: string;
}

export interface CreateUserInput {
	id: string;
	username: string;
	passwordHash: string;
	displayName: string | null;
	role: string;
}

export interface CreateProviderInput {
	id: string;
	name: string;
	api: string;
	baseUrl: string;
	apiKeyCipher: string | null;
	enabled: boolean;
}

export interface CreateModelInput {
	id: string;
	providerId: string;
	modelId: string;
	displayName: string;
	contextWindow: number;
	params: unknown;
	enabled: boolean;
	isDefault: boolean;
}

export interface CreateTemplateInput {
	id: string;
	key: string;
	name: string;
	description: string | null;
	category: string | null;
	systemPrompt: string;
	scaffoldPrompt: string;
	/** worker seeds skeletons/{key}/ into an empty workspace; null = engine builds from scratch. */
	skeletonKey: string | null;
	enabled: boolean;
}

export interface CreatePreviewInput {
	id: string;
	projectId: string;
	conversationId: string | null;
	workerHost: string;
	/** Code snapshot to serve instead of the live workspace; null = live workspace. */
	snapshotId: string | null;
}

export interface CreateReleaseInput {
	projectId: string;
	/** Requested version; the repository derives `r{seq}` when undefined. */
	version?: string;
	/** Visibility snapshot taken at publish time (defaults to the project's visibility). */
	visibility: string;
	notes: string | null;
	createdBy: string | null;
	/** Build from this code snapshot instead of the live workspace; null = live workspace. */
	sourceSnapshotId: string | null;
}

export type ReleaseCreateResult =
	| { ok: true; release: ReleaseRow }
	| { ok: false; reason: "duplicate_version"; version: string };

export type RollbackResult = { ok: true; release: ReleaseRow } | { ok: false; reason: "not_found" | "ineligible" };

export type OfflineResult = { ok: true; release: ReleaseRow } | { ok: false; reason: "not_found" | "not_active" };

export interface UsersRepo {
	findById(id: string): Promise<UserRow | undefined>;
	findByUsername(username: string): Promise<UserRow | undefined>;
	create(input: CreateUserInput): Promise<UserRow>;
	update(
		id: string,
		patch: { displayName?: string | null; role?: string; passwordHash?: string; status?: string },
	): Promise<UserRow | undefined>;
	list(limit: number, offset: number): Promise<Paginated<UserRow>>;
	countAll(): Promise<number>;
	countActive(): Promise<number>;
	isEmpty(): Promise<boolean>;
}

export interface ProjectsRepo {
	findById(id: string): Promise<ProjectRow | undefined>;
	findBySlug(slug: string): Promise<ProjectRow | undefined>;
	/** Project + owner display name + active-release published_at (GET /projects/:id). */
	findByIdWithOwner(id: string): Promise<ProjectWithOwner | undefined>;
	/** ownerId=null lists every project (admin ?all=1). Archived rows are excluded unless asked for. */
	listVisible(ownerId: string | null, includeArchived: boolean, page: ListPage): Promise<ProjectWithConversation[]>;
	/** F4 gallery: public + published projects, newest publication first. */
	listGallery(page: ListPage): Promise<GalleryProjectRow[]>;
	update(
		id: string,
		patch: {
			name?: string;
			description?: string | null;
			status?: string;
			visibility?: string;
			publishedAt?: Date | null;
			activeReleaseId?: string | null;
		},
	): Promise<ProjectRow | undefined>;
	/** 物理删除项目及其全部子表行（单事务级联）；路由层负责守卫与磁盘清理。 */
	purge(projectId: string): Promise<void>;
	/** 删除项目用户侧数据（会话/消息/轮次/预览）但保留发布运行时：项目行置 purgedAt 墓碑，
	 *  deployment/release/snapshot 保留，/apps 继续服务。路由层负责判断是否有在线运行时。 */
	purgeKeepRuntime(projectId: string): Promise<void>;
	countAll(): Promise<number>;
	countByStatus(): Promise<Record<string, number>>;
	countByTemplateKey(templateKey: string): Promise<number>;
}

/** Base64 payload of one message attachment, served by the conversation image lane. */
export interface MessageImageBlob {
	mimeType: string;
	dataBase64: string;
}

export interface ConversationsRepo {
	/**
	 * The project's ACTIVE conversation: newest non-archived branch, falling back to the newest
	 * branch when every conversation is archived (so a project is never left without one).
	 */
	findByProjectId(projectId: string): Promise<ConversationRow | undefined>;
	findWithProject(conversationId: string): Promise<ConversationWithProject | undefined>;
	listSummaries(projectId: string, includeArchived: boolean): Promise<ConversationSummaryRow[]>;
	/** Message count of ONE conversation (archive/unarchive responses). */
	countMessages(conversationId: string): Promise<number>;
	/** One attachment scoped to its message AND conversation (access check narrows both). */
	findMessageImage(conversationId: string, messageId: string, imageId: string): Promise<MessageImageBlob | undefined>;
	update(
		id: string,
		patch: {
			status?: string;
			activeModelId?: string | null;
			pendingModelId?: string | null;
			title?: string | null;
			archivedAt?: Date | null;
		},
	): Promise<ConversationRow | undefined>;
}

export interface TurnsRepo {
	findWithOwnership(turnId: string): Promise<TurnWithOwnership | undefined>;
	/** Turns in queued/running/waiting_user across all projects owned by the user (quota gate). */
	countActiveByUser(userId: string): Promise<number>;
	findActiveByConversation(conversationId: string): Promise<{ id: string; state: string } | undefined>;
	listActiveForOwner(ownerId: string): Promise<TurnRow[]>;
	countByState(state: string): Promise<number>;
}

export interface EventsRepo {
	/** Append events in one transaction with per-conversation sequence allocation (frozen §6). */
	append(conversationId: string, entries: EventEntry[]): Promise<EventRow[]>;
	listAfter(conversationId: string, after: number, limit: number): Promise<EventRow[]>;
}

export interface InteractionsRepo {
	findWithOwnership(interactionId: string): Promise<InteractionWithOwnership | undefined>;
	/** Updates only while state=pending; undefined when the interaction vanished or was already answered. */
	markAnswered(
		id: string,
		input: { answer: unknown; answeredBy: string; answeredAt: Date },
	): Promise<InteractionRow | undefined>;
}

/** One preview joined with its project name for the user-facing listing (B4). */
export interface PreviewWithProjectName {
	preview: PreviewRow;
	projectName: string;
}

/** Hard cap on one preview listing page (B4: the list is a self-service cleanup view). */
export const PREVIEW_LIST_MAX = 200;

export interface PreviewsRepo {
	findWithProject(previewId: string): Promise<PreviewWithProject | undefined>;
	/** B4: the caller's previews (ownerId=null lists every preview for an admin), newest first. */
	listForOwner(ownerId: string | null, limit?: number): Promise<PreviewWithProjectName[]>;
	findActiveByProjectId(projectId: string): Promise<PreviewRow | undefined>;
	create(input: CreatePreviewInput): Promise<PreviewRow>;
	touchHeartbeat(id: string, at: Date): Promise<PreviewRow | undefined>;
	countActiveForOwner(ownerId: string): Promise<number>;
	countActive(): Promise<number>;
	/**
	 * Synchronously mark a row stopped + release its ports, for version switches where the api must
	 * free quota before creating the replacement row; the worker stop job still tears the processes down.
	 */
	retire(id: string): Promise<void>;
	/**
	 * Pull a ready row back to "starting" unconditionally (WHERE guards on state=ready, so a
	 * concurrent start that already claimed it wins and this returns undefined). Needed because a
	 * worker restart can orphan the preview processes while the row stays ready: the client
	 * heartbeat only stamps time and cannot see processes, so without this the idempotent
	 * ready-return would short-circuit every later start and the preview could never revive.
	 */
	reclaimStaleReady(id: string, at: Date): Promise<PreviewRow | undefined>;
	/**
	 * Admin releases list (latestSmoke): one IN query over nb_previews. Returns snapshotId -> the
	 * newest row (createdAt desc) whose smoke_status != "pending"; snapshot ids without any
	 * non-pending smoke result are absent from the map.
	 */
	listLatestSmokeBySnapshotIds(snapshotIds: string[]): Promise<Map<string, PreviewRow>>;
}

/** nb_code_snapshots row (per-turn immutable source snapshots of a workspace). */
export type CodeSnapshotRow = typeof codeSnapshots.$inferSelect;

export interface CodeSnapshotsRepo {
	insert(input: {
		id: string;
		projectId: string;
		turnId: string | null;
		turnIndex: number;
		storageKey: string;
		bytes: number;
		label: string | null;
	}): Promise<CodeSnapshotRow>;
	/** Newest first. */
	listByProject(projectId: string): Promise<CodeSnapshotRow[]>;
	findById(id: string): Promise<CodeSnapshotRow | undefined>;
}

export interface ReleasesRepo {
	findWithProject(releaseId: string): Promise<ReleaseWithProject | undefined>;
	findActiveByProjectId(projectId: string): Promise<ReleaseRow | undefined>;
	listByProjectId(projectId: string): Promise<ReleaseWithProject[]>;
	/** `q` (B6) matches the project name or slug, case-insensitively, and composes with `state`. */
	listAll(limit: number, offset: number, state?: string, q?: string): Promise<Paginated<ReleaseWithProject>>;
	/** Transaction: next release_seq + duplicate-version guard + insert (state=building). */
	createNextVersion(input: CreateReleaseInput): Promise<ReleaseCreateResult>;
	/** Transaction: previous active -> superseded, target -> active, project repointed. */
	rollbackTo(releaseId: string): Promise<RollbackResult>;
	/** 审核通过：pending_review -> active（+ project published）；路由层负责运行时/容器交接。 */
	activateRelease(
		releaseId: string,
		input: { dockerMode: boolean; reviewedBy: string },
	): Promise<{ ok: true; release: ReleaseRow } | { ok: false; reason: "not_found" | "not_pending_review" }>;
	/** 审核驳回：pending_review -> rejected + 驳回原因。 */
	rejectRelease(
		releaseId: string,
		input: { note: string | null; reviewedBy: string },
	): Promise<{ ok: true; release: ReleaseRow } | { ok: false; reason: "not_found" | "not_pending_review" }>;
	/** Transaction: active release -> offline, project.active_release_id -> null (status unchanged). */
	takeOffline(releaseId: string): Promise<OfflineResult>;
	/** F7 counters: nb_releases grouped by runtime_state (only non-null states). */
	countRuntimeStates(): Promise<Record<string, number>>;
	countAll(): Promise<number>;
}

export interface DeploymentsRepo {
	findByProjectId(projectId: string): Promise<DeploymentWithProject | undefined>;
	findById(deploymentId: string): Promise<DeploymentWithProject | undefined>;
	list(filter: DeploymentListFilter): Promise<Paginated<DeploymentWithProject>>;
	/** GET /admin/overview counter: every managed deployment. */
	countAll(): Promise<number>;
	/** GET /admin/overview counter: desired online while observed != running (same predicate as the DTO). */
	countDrifted(): Promise<number>;
	/** Idempotent create: returns the pre-existing row when the project already has a deployment. */
	ensureForProject(input: CreateDeploymentInput): Promise<DeploymentRow>;
	/**
	 * Writes the control-plane intent. `activeReleaseId` is only touched when supplied, so a
	 * restart/stop never clears the release the deployment is pinned to.
	 */
	setDesiredState(
		deploymentId: string,
		patch: { desiredState: string; activeReleaseId?: string | null },
	): Promise<DeploymentRow | undefined>;
	/**
	 * Control-plane upsert used by the release-level bridge (rollback -> deploy):
	 * `INSERT ... ON CONFLICT (project_id) DO UPDATE` so a project without a deployment row gets one
	 * and an existing row is re-pointed, with row_version+1 for the deployer's optimistic check.
	 * Same shape as the worker's publish-path upsert. `last_error` is cleared: a new intent
	 * invalidates the previous failure note.
	 */
	upsertControlPlane(input: {
		/** id used only by the INSERT branch (the existing row wins on conflict). */
		id: string;
		projectId: string;
		desiredState: string;
		activeReleaseId: string | null;
	}): Promise<DeploymentRow>;
	/**
	 * Records a failed release->deployment bridge (queue unavailable) so the reconciler and the
	 * admin console can see why the intent was not delivered. Does not touch desired_state.
	 */
	setLastError(deploymentId: string, error: string): Promise<void>;
}

export interface DeploymentOperationsRepo {
	create(input: CreateDeploymentOperationInput): Promise<DeploymentOperationRow>;
	findById(operationId: string): Promise<DeploymentOperationWithRequester | undefined>;
	/** The command currently in flight (queued|running) for a deployment, if any. */
	findInflightByDeploymentId(deploymentId: string): Promise<DeploymentOperationRow | undefined>;
	/** Repeat-command lookup: the operation already created for this deployment + idempotency key. */
	findByIdempotencyKey(deploymentId: string, idempotencyKey: string): Promise<DeploymentOperationRow | undefined>;
	/**
	 * Terminates a still-queued operation as failed. Used by the api when the enqueue itself fails:
	 * leaving the row queued would reserve the deployment forever (every later command -> 409) and
	 * the deployer would never see the job.
	 */
	markFailed(operationId: string, error: string): Promise<DeploymentOperationRow | undefined>;
	listByDeploymentId(
		deploymentId: string,
		limit: number,
		offset: number,
	): Promise<Paginated<DeploymentOperationWithRequester>>;
}

export interface ProvidersRepo {
	list(): Promise<ProviderRow[]>;
	findById(id: string): Promise<ProviderRow | undefined>;
	existsByName(name: string, excludeId?: string): Promise<boolean>;
	create(input: CreateProviderInput): Promise<ProviderRow>;
	update(
		id: string,
		patch: { name?: string; api?: string; baseUrl?: string; apiKeyCipher?: string | null; enabled?: boolean },
	): Promise<ProviderRow | undefined>;
	delete(id: string): Promise<boolean>;
	countModels(providerId: string): Promise<number>;
	listModelIds(providerId: string, limit: number): Promise<string[]>;
}

export interface ModelsRepo {
	findWithProvider(id: string): Promise<ModelWithProvider | undefined>;
	listAllWithProvider(): Promise<ModelWithProvider[]>;
	listEnabledWithProvider(): Promise<ModelWithProvider[]>;
	existsByProviderAndModelId(providerId: string, modelId: string, excludeId?: string): Promise<boolean>;
	/** Transaction: when isDefault, clear other defaults first. */
	createWithDefault(input: CreateModelInput): Promise<ModelRow>;
	updateWithDefault(
		id: string,
		patch: {
			modelId?: string;
			displayName?: string;
			contextWindow?: number;
			params?: unknown;
			enabled?: boolean;
			isDefault?: boolean;
		},
	): Promise<ModelRow | undefined>;
	/** Reassign a model to another provider (gateway-convergence merge). */
	setProvider(id: string, providerId: string): Promise<ModelRow | undefined>;
	delete(id: string): Promise<boolean>;
	/** Transaction: clear every other is_default, then set this model default+enabled. */
	setDefault(id: string): Promise<ModelRow | undefined>;
}

export interface TemplatesRepo {
	list(): Promise<TemplateRow[]>;
	findById(id: string): Promise<TemplateRow | undefined>;
	findByKey(key: string): Promise<TemplateRow | undefined>;
	isEmpty(): Promise<boolean>;
	create(input: CreateTemplateInput): Promise<TemplateRow>;
	update(
		id: string,
		patch: {
			name?: string;
			description?: string | null;
			category?: string | null;
			systemPrompt?: string;
			scaffoldPrompt?: string;
			skeletonKey?: string | null;
			enabled?: boolean;
			version?: number;
		},
	): Promise<TemplateRow | undefined>;
	delete(id: string): Promise<boolean>;
}

export interface SettingsRepo {
	readAll(): Promise<SettingRow[]>;
	upsertMany(entries: { key: string; value: unknown; updatedBy: string | null }[]): Promise<void>;
}

export interface AuditsRepo {
	insert(entry: AuditEntryInput): Promise<void>;
	list(filter: AuditListFilter): Promise<Paginated<AuditWithActor>>;
}

export interface TokenUsageRepo {
	summary(query: TokenUsageQuery): Promise<TokenUsageSummaryDto>;
}

/** Admin-managed MCP servers surfaced to the pi engine via per-workspace .mcp.json. */
export interface McpServersRepo {
	list(): Promise<McpServerRow[]>;
	listEnabled(): Promise<McpServerRow[]>;
	findById(id: string): Promise<McpServerRow | undefined>;
	existsByName(name: string, excludeId?: string): Promise<boolean>;
	create(input: {
		id: string;
		name: string;
		description: string | null;
		transport: string;
		command: string | null;
		argsJson: string | null;
		envJson: string | null;
		url: string | null;
		headersJson: string | null;
		enabled: boolean;
		createdBy: string | null;
	}): Promise<McpServerRow>;
	update(
		id: string,
		patch: {
			name?: string;
			description?: string | null;
			transport?: string;
			command?: string | null;
			argsJson?: string | null;
			envJson?: string | null;
			url?: string | null;
			headersJson?: string | null;
			enabled?: boolean;
		},
	): Promise<McpServerRow | undefined>;
	remove(id: string): Promise<boolean>;
}

/** Published-app usage counters (nb_app_usage_daily), one row per (project, day). */
export interface AppUsageRepo {
	/**
	 * Upsert a flush batch: sums into the (project, day) row and advances last_request_at to the
	 * greatest seen value. Multi-replica safe — each replica flushes its own buffer.
	 */
	record(
		inputs: {
			projectId: string;
			day: string;
			count: number;
			/** 5xx 类错误响应数（方向 F 错误率）。 */
			errors: number;
			/** 成功响应耗时累计（ms）。 */
			latencySumMs: number;
			lastRequestAt: Date;
		}[],
	): Promise<void>;
	/** Per-project totals for admin views: today (UTC) + all time. Missing projects = never hit. */
	summarize(projectIds: string[], today: string): Promise<AppUsageSummary[]>;
}

export interface AppUsageSummary {
	projectId: string;
	requestsToday: number;
	requestsTotal: number;
	/** 5xx 类错误响应计数（今日/累计）；avgLatency 由调用方用 requests 分母计算。 */
	errorsToday: number;
	errorsTotal: number;
	latencySumMsToday: number;
	latencySumMsTotal: number;
	lastRequestAt: Date | null;
}

/**
 * 运营洞察聚合（方向 A，只读）：漏斗 + 每日趋势 + 应用维度访问趋势。
 * 每个查询都是聚合（group by），专为管理台概览页设计，不进任何请求热路径。
 */
export interface InsightsRepo {
	/**
	 * 一次返回整个概览数据包。days ∈ [7, 90]：daily 序列与 topApps series 对齐到同窗口
	 * （series[i] = 窗口内第 i 天，末尾是今天）；窗口内无数据的日补零。
	 */
	overview(days: number): Promise<InsightsOverview>;
}

export interface InsightsOverview {
	funnel: InsightsFunnel;
	daily: InsightsDailyPoint[];
	topApps: InsightsAppTrend[];
}

export interface InsightsFunnel {
	created: number;
	previewed: number;
	published: number;
	visited: number;
}

export interface InsightsDailyPoint {
	day: string;
	newProjects: number;
	appRequests: number;
	/** 当日应用 5xx 类错误响应数（方向 F）。 */
	appErrors: number;
	inputTokens: number;
	outputTokens: number;
}

export interface InsightsAppTrend {
	projectId: string;
	name: string;
	requestsWindow: number;
	requestsTotal: number;
	/** 窗口内 5xx 错误响应数与平均成功响应耗时（ms；null = 无成功样本）。 */
	errorsWindow: number;
	avgLatencyMs: number | null;
	series: number[];
}

/** 一个 kind 的生效策略制品视图（active + 可选灰度候选）。 */
export interface ActiveArtifactView {
	kind: string;
	artifactId: string;
	version: number;
	contentHash: string;
	source: string;
	candidateArtifactId: string | null;
	candidateVersion: number | null;
	canaryPercent: number;
	updatedAt: Date;
}

export interface CreateArtifactVersionInput {
	kind: string;
	content: string;
	source: "manual" | "rsi" | "builtin";
	note?: string | null;
	createdBy?: string | null;
}

/** RSI 飞轮读取/管理面（worker 侧直接操作同一批表）。 */
export interface RsiRepo {
	listRecentOutcomes(days: number, limit: number): Promise<GenerationOutcomeRow[]>;
	listRuns(limit: number): Promise<RsiRunRow[]>;
	findRun(id: string): Promise<RsiRunRow | undefined>;
	createRun(input: { id: string; requestedBy: string | null; days: number }): Promise<RsiRunRow>;
	markRunFailed(id: string, error: string): Promise<void>;
	listActiveArtifacts(): Promise<ActiveArtifactView[]>;
	createArtifactVersion(input: CreateArtifactVersionInput): Promise<ArtifactVersionRow>;
	setActiveArtifact(kind: string, artifactId: string): Promise<void>;
}

export interface Repositories {
	users: UsersRepo;
	projects: ProjectsRepo;
	conversations: ConversationsRepo;
	turns: TurnsRepo;
	events: EventsRepo;
	interactions: InteractionsRepo;
	previews: PreviewsRepo;
	codeSnapshots: CodeSnapshotsRepo;
	releases: ReleasesRepo;
	deployments: DeploymentsRepo;
	deploymentOperations: DeploymentOperationsRepo;
	deployNodes: DeployNodesRepo;
	providers: ProvidersRepo;
	models: ModelsRepo;
	templates: TemplatesRepo;
	settings: SettingsRepo;
	audits: AuditsRepo;
	tokenUsage: TokenUsageRepo;
	mcpServers: McpServersRepo;
	appUsage: AppUsageRepo;
	insights: InsightsRepo;
	rsi: RsiRepo;
}
