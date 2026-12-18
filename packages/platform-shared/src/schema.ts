// Postgres schema (drizzle-orm). FROZEN CONTRACT — shared by platform-server and platform-worker.
// Conventions: uuid ids (crypto.randomUUID), timestamptz with ms precision, jsonb for flexible payloads.
import { randomUUID } from "node:crypto";
import {
	bigint,
	boolean,
	doublePrecision,
	integer,
	jsonb,
	pgTable,
	primaryKey,
	text,
	timestamp,
	uniqueIndex,
	uuid,
} from "drizzle-orm/pg-core";

const id = () =>
	uuid("id")
		.primaryKey()
		.$defaultFn(() => randomUUID());
const createdAt = () => timestamp("created_at", { withTimezone: true, mode: "date" }).notNull().defaultNow();
const updatedAt = () =>
	timestamp("updated_at", { withTimezone: true, mode: "date" })
		.notNull()
		.defaultNow()
		.$onUpdate(() => new Date());

export const users = pgTable("nb_users", {
	id: id(),
	username: text("username").notNull().unique(),
	passwordHash: text("password_hash").notNull(),
	displayName: text("display_name"),
	role: text("role").notNull().default("user"), // "admin" | "user"
	status: text("status").notNull().default("active"), // "active" | "disabled"
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const projects = pgTable("nb_projects", {
	id: id(),
	ownerId: uuid("owner_id")
		.notNull()
		.references(() => users.id),
	name: text("name").notNull(),
	slug: text("slug").notNull().unique(),
	description: text("description"),
	/** 发布可视化图标（dataURL，png/jpg）；桌面市场/应用卡片展示用 */
	logoData: text("logo_data"),
	templateKey: text("template_key"),
	status: text("status").notNull().default("draft"), // ProjectStatus
	visibility: text("visibility").notNull().default("private"), // "private" | "public" (gallery listing)
	activeReleaseId: uuid("active_release_id"),
	/**
	 * Fork seed (F5 二次开发)：fork 公开应用时指向源应用冻结的代码快照。首个生成轮在
	 * 工作区锁内把该快照恢复进空工作区（代替模板骨架），成功后即清空。NULL = 非 fork 项目。
	 */
	seedSnapshotId: uuid("seed_snapshot_id"),
	/**
	 * Node whose local disk holds this project's workspace — the worker sets it when it runs a turn.
	 * An api replica uses it to forward workspace reads (file tree, data browser, export ZIP) to a node
	 * that can actually see the files; its own node id means "serve locally". NULL = unplaced, so the
	 * api falls back to its own WORKSPACES_DIR (the single-host path). See migration 0008.
	 */
	nodeId: text("node_id"),
	publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
	/**
	 * 彻底删除但保留线上应用（purge-keep-runtime）的时间戳：非 null = 项目已从用户侧删除
	 * （会话/工作区已清），但发布运行时与 /apps 访问保留（status/visibility/slug 不变）。
	 * 用户列表隐藏 purged 行；/apps serving 不受影响；归档/fork/打开工作区对 purged 行拒绝。
	 */
	purgedAt: timestamp("purged_at", { withTimezone: true, mode: "date" }),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const conversations = pgTable("nb_conversations", {
	id: id(),
	projectId: uuid("project_id")
		.notNull()
		.references(() => projects.id),
	title: text("title"),
	status: text("status").notNull().default("idle"), // ConversationStatus
	activeModelId: uuid("active_model_id"),
	pendingModelId: uuid("pending_model_id"),
	latestSequence: integer("latest_sequence").notNull().default(0),
	engineSessionRef: text("engine_session_ref"), // pi session JSONL file path (relative to workspace)
	currentTurnId: uuid("current_turn_id"),
	sourceConversationId: uuid("source_conversation_id"), // set when this branch was copied
	copiedFromSequence: integer("copied_from_sequence"),
	archivedAt: timestamp("archived_at", { withTimezone: true, mode: "date" }),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const messages = pgTable("nb_messages", {
	id: id(),
	conversationId: uuid("conversation_id")
		.notNull()
		.references(() => conversations.id),
	sequence: integer("sequence").notNull(),
	role: text("role").notNull(), // "user" | "assistant" | "system"
	content: text("content").notNull(),
	turnId: uuid("turn_id"),
	createdBy: uuid("created_by").references(() => users.id),
	createdAt: createdAt(),
});

/**
 * Images attached to a user message (base64 inline, ≤4 per message). The worker reads them by
 * turnId and forwards to the pi engine as prompt ImageContent; the timeline bubble fetches the
 * binary via GET /conversations/:id/messages/:messageId/images/:imageId. Rows cascade from
 * nb_messages, and purge() deletes them explicitly alongside the other conversation children
 * (frozen cleanup convention).
 */
export const messageImages = pgTable("nb_message_images", {
	id: id(),
	messageId: uuid("message_id")
		.notNull()
		.references(() => messages.id, { onDelete: "cascade" }),
	conversationId: uuid("conversation_id")
		.notNull()
		.references(() => conversations.id),
	turnId: uuid("turn_id"),
	mimeType: text("mime_type").notNull(), // "image/png" | "image/jpeg" | "image/webp" | "image/gif"
	dataBase64: text("data_base64").notNull(),
	createdAt: createdAt(),
});

/**
 * Text documents attached to a user message（txt/md/docx，≤4 份，服务端在入队前抽取纯文本）。
 * The worker reads them by turnId and appends the extracted text to the engine prompt（需求说明等）;
 * the timeline bubble only shows a file chip（name 由 message.created payload 携带）。
 * Rows cascade from nb_messages（purge 随会话子表级联清理），与 nb_message_images 同约定。
 */
export const messageFiles = pgTable("nb_message_files", {
	id: id(),
	messageId: uuid("message_id")
		.notNull()
		.references(() => messages.id, { onDelete: "cascade" }),
	conversationId: uuid("conversation_id")
		.notNull()
		.references(() => conversations.id),
	turnId: uuid("turn_id"),
	fileName: text("file_name").notNull(),
	textContent: text("text_content").notNull(),
	/** 原始文件字节数（抽取前），供 UI 展示。 */
	bytes: integer("bytes").notNull(),
	createdAt: createdAt(),
});

export const events = pgTable(
	"nb_events",
	{
		id: bigint("id", { mode: "number" }).primaryKey().generatedByDefaultAsIdentity(),
		conversationId: uuid("conversation_id")
			.notNull()
			.references(() => conversations.id),
		sequence: integer("sequence").notNull(), // per-conversation monotonic, gapless
		turnId: uuid("turn_id"),
		type: text("type").notNull(), // PlatformEventType
		payload: jsonb("payload").notNull().default({}),
		createdAt: createdAt(),
	},
	(table) => [uniqueIndex("nb_events_conv_seq").on(table.conversationId, table.sequence)],
);

export const turns = pgTable("nb_turns", {
	id: id(),
	conversationId: uuid("conversation_id")
		.notNull()
		.references(() => conversations.id),
	turnIndex: integer("turn_index").notNull(),
	state: text("state").notNull().default("queued"), // TurnState
	modelRef: jsonb("model_ref"), // snapshot {provider, modelId, displayName, baseUrl?}
	engineSessionRef: text("engine_session_ref"),
	usage: jsonb("usage"), // {inputTokens, outputTokens, costEstimate}
	error: text("error"),
	requestedBy: uuid("requested_by").references(() => users.id),
	startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
	finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
	createdAt: createdAt(),
});

export const interactions = pgTable("nb_interactions", {
	id: id(),
	conversationId: uuid("conversation_id")
		.notNull()
		.references(() => conversations.id),
	turnId: uuid("turn_id"),
	sequence: integer("sequence").notNull(), // sequence of the interaction.requested event
	kind: text("kind").notNull(), // "select" | "confirm" | "input"
	prompt: jsonb("prompt").notNull(), // {title?, question, options?, required?, ui_request_id}
	state: text("state").notNull().default("pending"), // InteractionState
	answer: jsonb("answer"),
	answeredBy: uuid("answered_by").references(() => users.id),
	answeredAt: timestamp("answered_at", { withTimezone: true, mode: "date" }),
	createdAt: createdAt(),
});

export const providers = pgTable("nb_providers", {
	id: id(),
	name: text("name").notNull().unique(),
	api: text("api").notNull().default("openai-completions"), // ProviderApi
	baseUrl: text("base_url").notNull(),
	apiKeyCipher: text("api_key_cipher"), // AES-256-GCM encrypted; never returned to clients
	enabled: boolean("enabled").notNull().default(true),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const models = pgTable("nb_models", {
	id: id(),
	providerId: uuid("provider_id")
		.notNull()
		.references(() => providers.id),
	modelId: text("model_id").notNull(), // provider-side model name
	displayName: text("display_name").notNull(),
	contextWindow: integer("context_window").notNull().default(128000),
	params: jsonb("params").notNull().default({}), // {temperature?, maxTokens?, thinkingLevel?}
	enabled: boolean("enabled").notNull().default(true),
	isDefault: boolean("is_default").notNull().default(false),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const templates = pgTable("nb_templates", {
	id: id(),
	key: text("key").notNull().unique(),
	name: text("name").notNull(),
	description: text("description"),
	category: text("category"),
	systemPrompt: text("system_prompt").notNull(), // persona + rules injected into engine
	scaffoldPrompt: text("scaffold_prompt").notNull(), // first-turn instruction: project layout & stack
	/** worker seeds skeletons/{key}/ into an empty workspace before the first turn; null = no skeleton. */
	skeletonKey: text("skeleton_key"),
	enabled: boolean("enabled").notNull().default(true),
	version: integer("version").notNull().default(1),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const settings = pgTable("nb_settings", {
	key: text("key").primaryKey(), // SettingsKey
	value: jsonb("value").notNull(),
	updatedBy: uuid("updated_by").references(() => users.id),
	updatedAt: updatedAt(),
});

export const releases = pgTable("nb_releases", {
	id: id(),
	projectId: uuid("project_id")
		.notNull()
		.references(() => projects.id),
	releaseSeq: integer("release_seq").notNull(),
	version: text("version").notNull(),
	state: text("state").notNull().default("building"), // ReleaseState
	visibility: text("visibility").notNull().default("private"), // "private" | "public"
	notes: text("notes"),
	sourceDigest: text("source_digest"), // sha256 of frozen source tar
	/** 发布来源：null = 实时工作区；否则从该代码快照解包构建（发布任意历史版本）。 */
	sourceSnapshotId: uuid("source_snapshot_id").references(() => codeSnapshots.id),
	artifactPath: text("artifact_path"), // absolute dir under RELEASES_DIR
	artifactKind: text("artifact_kind"), // "static" | "node"
	runtimePort: integer("runtime_port"), // for node artifacts served from worker
	runtimeState: text("runtime_state"), // null | "starting" | "running" | "failed" | "stopped" (node artifacts)
	runtimeError: text("runtime_error"),
	runtimePid: integer("runtime_pid"),
	buildLog: text("build_log"),
	reviewNote: text("review_note"), // 审核驳回原因（state=rejected 时填写）
	reviewedAt: timestamp("reviewed_at", { withTimezone: true, mode: "date" }),
	reviewedBy: uuid("reviewed_by").references(() => users.id),
	createdBy: uuid("created_by").references(() => users.id),
	publishedAt: timestamp("published_at", { withTimezone: true, mode: "date" }),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

export const previews = pgTable("nb_previews", {
	id: id(),
	projectId: uuid("project_id")
		.notNull()
		.references(() => projects.id),
	conversationId: uuid("conversation_id").references(() => conversations.id),
	state: text("state").notNull().default("starting"), // PreviewState
	workerHost: text("worker_host").notNull().default("worker"),
	/**
	 * Node whose worker hosts this preview, stamped by the worker's claim: the cluster sweeps (boot
	 * orphan fail / idle reap / dead-node GC) and the per-node preview queues (stop / client-log)
	 * are scoped by it. Null until a start job is claimed, and on rows written before clustering.
	 */
	nodeId: text("node_id"),
	webPort: integer("web_port"),
	apiPort: integer("api_port"),
	lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true, mode: "date" }),
	error: text("error"),
	/**
	 * Code snapshot this preview serves instead of the live workspace; null = live workspace.
	 * Switching the previewed version stops the old row and starts a new row pointing at a snapshot.
	 */
	snapshotId: uuid("snapshot_id").references(() => codeSnapshots.id),
	/**
	 * Playwright 冒烟检查（ready 落库后异步执行）：pending 未跑 / passed / failed / skipped。
	 * 冒烟失败不改变 preview 状态，仅用于时间线展示；重新 claim（starting）时重置为 pending。
	 */
	smokeStatus: text("smoke_status").notNull().default("pending"),
	/** 冒烟错误列表（JSON 数组字符串，每条已截断）；null = 尚未运行。 */
	smokeErrors: text("smoke_errors"),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

/**
 * Immutable per-turn source snapshots of a project workspace (code-level version management).
 * The tar itself lives on the worker's local disk under snapshotsDir; this row is the index.
 * Releases remain the artifact/publish mechanism; snapshots are source history for preview/restore.
 */
export const codeSnapshots = pgTable("nb_code_snapshots", {
	id: id(),
	projectId: uuid("project_id")
		.notNull()
		.references(() => projects.id),
	turnId: uuid("turn_id"),
	/** 轮次序号（1 起）；UI 展示为"第 N 轮后"。恢复前的 undo 点用 label 区分。 */
	turnIndex: integer("turn_index").notNull(),
	/** tar 相对 snapshotsDir 的路径，如 <projectHash>/0007-<turnId>.tar */
	storageKey: text("storage_key").notNull(),
	bytes: bigint("bytes", { mode: "number" }).notNull(),
	/** 展示标签：该轮用户需求首句、"恢复前自动保存" 等 */
	label: text("label"),
	createdAt: createdAt(),
});

/**
 * A deployer node = one Docker daemon + the local disk holding its app data. The node's deployer
 * upserts this row on a heartbeat; the api reads the table to forward /apps and /preview to the node
 * that owns the container, to pick a target when scheduling a new deployment, and to treat a node
 * whose heartbeat went quiet as stale instead of routing to it.
 */
export const deployNodes = pgTable("nb_deploy_nodes", {
	/** NB_NODE_ID; defaults to the container hostname, so a single host needs no configuration */
	id: text("id").primaryKey(),
	/** base URL another node's api uses to reach THIS node's api (cross-node /apps + /preview forwarding) */
	apiUrl: text("api_url").notNull(),
	/** base URL of this node's deployer /internal/* API (resources / logs / app-data queries) */
	deployerUrl: text("deployer_url").notNull(),
	status: text("status").notNull().default("online"), // online|stale|draining
	/** max concurrently online app containers this node accepts (null = bounded only by its subnet) */
	capacity: integer("capacity"),
	/** online deployments currently placed here — the scheduler's least-loaded input */
	activeDeployments: integer("active_deployments").notNull().default(0),
	lastHeartbeatAt: timestamp("last_heartbeat_at", { withTimezone: true, mode: "date" }).notNull(),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

/**
 * One managed Docker deployment per project (v3 部署管理). desired_state is the control-plane
 * intent; observed_state/health/container_* are written by the deployer from Docker inventory.
 * The row is the source of truth for reconciliation — never the container alone.
 */
export const deployments = pgTable("nb_deployments", {
	id: id(),
	projectId: uuid("project_id")
		.notNull()
		.references(() => projects.id)
		.unique(),
	desiredState: text("desired_state").notNull().default("offline"), // "online" | "offline" | "deleted"
	observedState: text("observed_state").notNull().default("unknown"), // running|stopped|missing|failed|unknown
	activeReleaseId: uuid("active_release_id"),
	observedReleaseId: uuid("observed_release_id"),
	containerId: text("container_id"),
	containerName: text("container_name"),
	imageRef: text("image_ref"),
	imageDigest: text("image_digest"),
	networkName: text("network_name"),
	networkAlias: text("network_alias"),
	/**
	 * Node whose Docker daemon runs this deployment's container and whose local disk holds its app
	 * data. Every later action (restart/redeploy/stop/remove/backup) must execute there, and
	 * /apps/{slug} must be forwarded there. Deliberately NOT a foreign key to nb_deploy_nodes: a node
	 * row is re-registered by heartbeat and can legitimately disappear while this row — and the app
	 * data on that disk — survives. Null = not yet placed, or written before clustering existed.
	 */
	nodeId: text("node_id"),
	volumeName: text("volume_name"),
	health: text("health").notNull().default("none"), // healthy|unhealthy|starting|none
	lastError: text("last_error"),
	restartCount: integer("restart_count").notNull().default(0),
	rowVersion: integer("row_version").notNull().default(1),
	lastReconciledAt: timestamp("last_reconciled_at", { withTimezone: true, mode: "date" }),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

/** Async deployment command (restart/redeploy/rollback/offline/delete/backup) with its outcome. */
export const deploymentOperations = pgTable("nb_deployment_operations", {
	id: id(),
	deploymentId: uuid("deployment_id")
		.notNull()
		.references(() => deployments.id),
	projectId: uuid("project_id")
		.notNull()
		.references(() => projects.id),
	releaseId: uuid("release_id"),
	action: text("action").notNull(), // deploy|redeploy|restart|start|stop|remove|backup|rollback
	state: text("state").notNull().default("queued"), // queued|running|succeeded|failed
	idempotencyKey: text("idempotency_key"),
	requestedBy: uuid("requested_by").references(() => users.id),
	payload: jsonb("payload").notNull().default({}),
	result: jsonb("result"),
	error: text("error"),
	startedAt: timestamp("started_at", { withTimezone: true, mode: "date" }),
	finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

/**
 * MCP servers the admin configures for the pi engine (pi-mcp-adapter reads the generated
 * .mcp.json in each workspace). stdio = a command spawned inside the worker container;
 * http/sse = a remote endpoint. Secrets (stdio env values, remote headers) are stored
 * AES-256-GCM encrypted and never returned to clients in clear text.
 */
export const mcpServers = pgTable("nb_mcp_servers", {
	id: id(),
	name: text("name").notNull().unique(), // key inside .mcp.json mcpServers
	description: text("description"),
	transport: text("transport").notNull().default("stdio"), // "stdio" | "http" | "sse"
	/** stdio: argv[0]; platform runtime resolves it inside the worker container */
	command: text("command"),
	/** stdio: JSON array string of extra argv */
	argsJson: text("args_json"),
	/** stdio: JSON object string {KEY: encryptedValue} */
	envJson: text("env_json"),
	/** http/sse: endpoint URL */
	url: text("url"),
	/** http/sse: JSON object string {Header: encryptedValue} */
	headersJson: text("headers_json"),
	enabled: boolean("enabled").notNull().default(true),
	createdBy: uuid("created_by").references(() => users.id),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
});

/**
 * Per-day request counters of published apps (/apps/{slug}/*). One row per (project, day); the
 * serving path records hits into an in-memory buffer and a periodic flush upserts the sums, so the
 * table costs one write per app per flush window — never per request. Admin deployments views read
 * it for 今日/累计/最近访问.
 */
export const appUsageDaily = pgTable(
	"nb_app_usage_daily",
	{
		projectId: uuid("project_id")
			.notNull()
			.references(() => projects.id),
		/** UTC calendar day "YYYY-MM-DD" (text, not date, keeps the drizzle mode simple). */
		day: text("day").notNull(),
		requests: integer("requests").notNull().default(0),
		/** 方向 F：应用自身/上游产生的 5xx 类响应数（401/404/503 平台侧答案不计入）。 */
		errorResponses: integer("error_responses").notNull().default(0),
		/** 成功响应耗时累计（毫秒）：avg = latency_sum_ms / requests（requests 与耗时同口径，均为 <400 响应）。 */
		latencySumMs: bigint("latency_sum_ms", { mode: "number" }).notNull().default(0),
		lastRequestAt: timestamp("last_request_at", { withTimezone: true, mode: "date" }),
		updatedAt: updatedAt(),
	},
	(table) => [primaryKey({ columns: [table.projectId, table.day] })],
);

export const tokenUsage = pgTable("nb_token_usage", {
	id: id(),
	turnId: uuid("turn_id"),
	userId: uuid("user_id").references(() => users.id),
	modelRef: jsonb("model_ref"),
	inputTokens: integer("input_tokens").notNull().default(0),
	outputTokens: integer("output_tokens").notNull().default(0),
	cacheReadTokens: integer("cache_read_tokens").notNull().default(0),
	cacheWriteTokens: integer("cache_write_tokens").notNull().default(0),
	costEstimate: integer("cost_estimate"), // micro-units, optional
	createdAt: createdAt(),
});

/**
 * RSI 飞轮观测层：每轮生成终态时写入一行，归因到具体模板/策略制品/模型/骨架，供失败聚类与
 * 按版本统计通过率。smoke_* 字段在预览 Playwright 检查完成后回填（初始 pending）。
 */
export const generationOutcomes = pgTable(
	"nb_generation_outcomes",
	{
		id: id(),
		turnId: uuid("turn_id").notNull(),
		projectId: uuid("project_id").notNull(),
		conversationId: uuid("conversation_id").notNull(),
		templateKey: text("template_key"),
		templateVersion: integer("template_version"),
		modelId: text("model_id"),
		provider: text("provider"),
		/** AGENTS.md 内容 sha256：同一策略产物内容一致的判据 */
		promptDigest: text("prompt_digest"),
		/** 本轮实际使用的策略制品版本快照：[{kind, version, hash}] */
		artifactRefs: jsonb("artifact_refs").notNull().default([]),
		skeletonKey: text("skeleton_key"),
		state: text("state").notNull(), // completed | failed | cancelled
		failureCode: text("failure_code"), // ENGINE | NO_OUTPUT | EMPTY_RUN | VALIDATION | BUILD
		failureSignature: text("failure_signature"),
		validationKind: text("validation_kind"), // ok | skipped | failed
		buildGateStatus: text("build_gate_status").notNull().default("skipped"), // skipped|passed|repaired|failed
		repairRounds: integer("repair_rounds").notNull().default(0),
		buildSignature: text("build_signature"),
		smokeStatus: text("smoke_status").notNull().default("pending"), // pending|passed|failed|skipped
		smokeSignatures: jsonb("smoke_signatures").notNull().default([]),
		/** 预览产生后浏览器端上报的错误签名（iframe shim -> preview client-log 回填）。 */
		clientErrorSignatures: jsonb("client_error_signatures").notNull().default([]),
		/** 工具调用失败计数：{toolName: failures}（来自 agent.tool.completed ok=false）。 */
		toolFailures: jsonb("tool_failures").notNull().default({}),
		/** 上游 5xx/超时等瞬时失败自动重试次数（含 fallback 模型切换）。 */
		retryCount: integer("retry_count").notNull().default(0),
		fallbackModelId: text("fallback_model_id"),
		/** 静态校验失败后的自动修复轮次数。 */
		validationRepairs: integer("validation_repairs").notNull().default(0),
		/** verifier_rule 制品在本轮的命中结果（shadow 记录 / enforce 阻断）。 */
		verifierFindings: jsonb("verifier_findings").notNull().default([]),
		/** 轮末视觉验收得分（0-5；启发式或 VLM 评审）；未启用/跳过时为 null。 */
		uiScore: doublePrecision("ui_score"),
		/** 轮末视觉验收发现的具体问题（布局/可访问性/VLM issues）。 */
		uiIssues: jsonb("ui_issues").notNull().default([]),
		inputTokens: integer("input_tokens").notNull().default(0),
		outputTokens: integer("output_tokens").notNull().default(0),
		durationMs: integer("duration_ms").notNull().default(0),
		createdAt: createdAt(),
	},
	(table) => [
		uniqueIndex("nb_generation_outcomes_turn").on(table.turnId),
		uniqueIndex("nb_generation_outcomes_project_turn").on(table.projectId, table.turnId),
	],
);

/**
 * 策略制品不可变版本（prompt/规则/前端 skills/骨架/模型参数策略/RSI meta prompt）。
 * 运行时 worker 按 active 指针加载，缺失时回退内置常量；晋升 = 切指针，回滚 = 切回旧版本。
 */
export const artifactVersions = pgTable(
	"nb_artifact_versions",
	{
		id: id(),
		kind: text("kind").notNull(),
		version: integer("version").notNull(),
		contentHash: text("content_hash").notNull(),
		content: text("content").notNull(),
		status: text("status").notNull().default("draft"), // draft | candidate | active | retired
		source: text("source").notNull().default("manual"), // manual | rsi | builtin
		note: text("note"),
		createdBy: uuid("created_by").references(() => users.id),
		metrics: jsonb("metrics").notNull().default({}),
		createdAt: createdAt(),
	},
	(table) => [uniqueIndex("nb_artifact_versions_kind_version").on(table.kind, table.version)],
);

/**
 * 每个 kind 一行：active 指针 + 可选灰度候选（candidate_artifact_id + canary_percent）。
 * worker 按 projectId 哈希取模决定该轮使用候选还是当前 active。
 */
export const artifactPointers = pgTable("nb_artifact_pointers", {
	kind: text("kind").primaryKey(),
	artifactId: uuid("artifact_id")
		.notNull()
		.references(() => artifactVersions.id),
	candidateArtifactId: uuid("candidate_artifact_id").references(() => artifactVersions.id),
	canaryPercent: integer("canary_percent").notNull().default(0),
	updatedAt: updatedAt(),
});

/** RSI 一轮自改进提案：挖掘到的失败簇、候选策略补丁、配对评估报告与最终状态。 */
export const rsiRuns = pgTable("nb_rsi_runs", {
	id: id(),
	status: text("status").notNull().default("queued"), // queued|mining|proposed|evaluating|evaluated|promoted|rejected|failed|rolled_back
	requestedBy: uuid("requested_by").references(() => users.id),
	days: integer("days").notNull().default(7),
	clusterCount: integer("cluster_count").notNull().default(0),
	summary: text("summary"),
	clusters: jsonb("clusters").notNull().default([]),
	proposal: jsonb("proposal"),
	evalReport: jsonb("eval_report"),
	error: text("error"),
	createdAt: createdAt(),
	updatedAt: updatedAt(),
	finishedAt: timestamp("finished_at", { withTimezone: true, mode: "date" }),
});

export const audits = pgTable("nb_audit", {
	id: id(),
	actorId: uuid("actor_id").references(() => users.id),
	action: text("action").notNull(), // e.g. "admin.settings.update", "release.create"
	resourceType: text("resource_type"),
	resourceId: text("resource_id"),
	payload: jsonb("payload").notNull().default({}),
	createdAt: createdAt(),
});

export type UserRow = typeof users.$inferSelect;
export type ProjectRow = typeof projects.$inferSelect;
export type ConversationRow = typeof conversations.$inferSelect;
export type MessageRow = typeof messages.$inferSelect;
export type MessageImageRow = typeof messageImages.$inferSelect;
export type EventRow = typeof events.$inferSelect;
export type TurnRow = typeof turns.$inferSelect;
export type InteractionRow = typeof interactions.$inferSelect;
export type ProviderRow = typeof providers.$inferSelect;
export type ModelRow = typeof models.$inferSelect;
export type TemplateRow = typeof templates.$inferSelect;
export type SettingRow = typeof settings.$inferSelect;
export type ReleaseRow = typeof releases.$inferSelect;
export type PreviewRow = typeof previews.$inferSelect;
export type TokenUsageRow = typeof tokenUsage.$inferSelect;
export type DeploymentRow = typeof deployments.$inferSelect;
export type DeploymentOperationRow = typeof deploymentOperations.$inferSelect;
export type AuditRow = typeof audits.$inferSelect;
export type McpServerRow = typeof mcpServers.$inferSelect;
export type AppUsageDailyRow = typeof appUsageDaily.$inferSelect;
export type GenerationOutcomeRow = typeof generationOutcomes.$inferSelect;
export type ArtifactVersionRow = typeof artifactVersions.$inferSelect;
export type ArtifactPointerRow = typeof artifactPointers.$inferSelect;
export type RsiRunRow = typeof rsiRuns.$inferSelect;
