// SSE / timeline event vocabulary. FROZEN CONTRACT.
// Worker writes these into nb_events (with per-conversation sequence); api replays + streams them;
// web renders them as the unified timeline. Payloads must never contain secrets, connection strings,
// or full transcripts — tool output is summarized/truncated.

export interface ModelRefSnapshot {
	provider: string;
	modelId: string;
	displayName: string;
}

export interface UsageSnapshot {
	inputTokens: number;
	outputTokens: number;
	/** prompt-cache 命中读取的 tokens（Anthropic cacheRead 等）；旧事件缺失时为 undefined。 */
	cacheReadTokens?: number;
	/** 写入 prompt-cache 的 tokens；旧事件缺失时为 undefined。 */
	cacheWriteTokens?: number;
}

export interface EventPayloadMap {
	"conversation.created": { projectId: string; title?: string };
	"conversation.renamed": { title: string };
	// images: 附图资源 id 列表（nb_message_images.id，按提交顺序）；二进制经
	// GET /conversations/:id/messages/:messageId/images/:imageId 拉取（Bearer 鉴权），payload 不携带数据。
	"message.created": {
		messageId: string;
		role: "user" | "assistant" | "system";
		content: string;
		images?: string[];
		/** 文档附件（txt/md/docx）：气泡只展示文件名 chip，抽取后的文本已随 prompt 发给模型。 */
		files?: Array<{ id: string; name: string }>;
	};
	"turn.queued": { turnId: string; turnIndex: number; position?: number };
	"turn.started": { turnId: string; turnIndex: number; modelRef: ModelRefSnapshot };
	"turn.completed": { turnId: string; usage?: UsageSnapshot; durationMs?: number };
	"turn.failed": { turnId: string; error: string; code?: string };
	"turn.cancelled": { turnId: string; reason?: string };
	"run.state.changed": {
		turnId?: string;
		state:
			| "queued"
			| "starting"
			| "running"
			| "waiting_user"
			| "preview_ready"
			| "succeeded"
			| "failed"
			| "cancelled";
	};
	"agent.phase.changed": { phase: string; detail?: string };
	"agent.message.delta": { messageId: string; delta: string };
	"agent.message.completed": { messageId: string; content: string; usage?: UsageSnapshot };
	"agent.reasoning.delta": { messageId: string; delta: string };
	"agent.tool.started": { toolCallId: string; tool: string; argsSummary?: string; path?: string };
	"agent.tool.completed": {
		toolCallId: string;
		tool: string;
		ok: boolean;
		resultSummary?: string;
		durationMs?: number;
	};
	"agent.file.changed": { path: string; change: "created" | "modified" | "deleted" };
	"agent.progress.updated": { step: string; message?: string };
	"interaction.requested": {
		interactionId: string;
		kind: "select" | "confirm" | "input";
		prompt: InteractionPrompt;
	};
	"interaction.responded": { interactionId: string; answer: unknown; auto?: boolean };
	"model.change.requested": { modelRef: ModelRefSnapshot; effectiveFrom: "now" | "next_turn" };
	"model.change.effective": { modelRef: ModelRefSnapshot };
	"preview.ready": { previewId: string; url: string };
	"preview.stopped": { previewId: string; reason?: string };
	/**
	 * 预览后端热重启（worker 在 backend/** 落盘去抖后 / 轮末兜底时触发）：restarting = 旧进程已杀、
	 * 新进程探测中；ready = 健康检查通过；failed = 重启失败（预览行保持 ready，前端展示状态条，
	 * 下一次触发会重试）。快照预览不参与（其代码不可变）。
	 */
	"preview.backend.restart": {
		previewId: string;
		phase: "restarting" | "ready" | "failed";
		/** failed 时的可读原因（健康检查错误 / 输出 tail，已截断） */
		error?: string;
	};
	/** Playwright 浏览器冒烟（worker 在 ready 落库后异步执行）：结果仅展示用，不影响 preview 状态。 */
	"preview.smoke": {
		previewId: string;
		status: "passed" | "failed" | "skipped";
		/** failed: 页面错误列表（每条已截断）；skipped: 单条原因；passed: [] */
		errors: string[];
	};
	/** 轮末编译门（worker 收尾链）：构建型项目在终态前强制跑 npm run build，失败自动要求模型修复一次。 */
	build_gate: {
		projectId: string;
		turnId: string;
		status: "running" | "passed" | "repairing" | "failed";
		/** repairing/failed 时的构建错误 tail（≤800 字符，stderr 优先） */
		errorTail?: string;
	};
	"workspace.restored": { snapshotId: string; turnIndex: number; label: string | null };
	"release.started": { releaseId: string; version: string };
	"release.runtime.starting": { releaseId: string; kind: "static" | "node" };
	"release.runtime.started": { releaseId: string; kind: "static" | "node"; port?: number; url?: string };
	"release.runtime.stopped": { releaseId: string; reason?: string };
	"release.runtime.failed": { releaseId: string; error: string };
	"project.visibility.changed": { projectId: string; visibility: "private" | "public" };
	"conversation.copied": { sourceConversationId: string; conversationId: string; fromSequence: number };
	"release.progress": { releaseId: string; step: string; message?: string };
	"release.succeeded": { releaseId: string; version: string; url: string };
	"release.failed": { releaseId: string; version: string; error: string };
	"deployment.desired_state.changed": { deploymentId: string; from: string; to: string };
	"deployment.observed_state.changed": { deploymentId: string; from: string; to: string; containerId?: string };
	"deployment.operation.started": { deploymentId: string; operationId: string; action: string };
	"deployment.operation.succeeded": { deploymentId: string; operationId: string; action: string; result?: unknown };
	"deployment.operation.failed": { deploymentId: string; operationId: string; action: string; error: string };
	"deployment.health.degraded": { deploymentId: string; health: string; reason?: string };
	"deployment.drift.detected": { deploymentId: string; desired: string; observed: string; detail?: string };
	"deployment.reconciled": { deploymentId: string; action: string; ok: boolean; detail?: string };
	"stream.error": { code: string; message: string };
}

export interface InteractionPrompt {
	title?: string;
	question: string;
	options?: string[];
	required?: boolean;
	/** correlation id for answering the engine's extension_ui_request */
	uiRequestId?: string;
}

export type PlatformEventType = keyof EventPayloadMap;

export const PLATFORM_EVENT_TYPES = [
	"conversation.created",
	"conversation.renamed",
	"message.created",
	"turn.queued",
	"turn.started",
	"turn.completed",
	"turn.failed",
	"turn.cancelled",
	"run.state.changed",
	"agent.phase.changed",
	"agent.message.delta",
	"agent.message.completed",
	"agent.reasoning.delta",
	"agent.tool.started",
	"agent.tool.completed",
	"agent.file.changed",
	"agent.progress.updated",
	"interaction.requested",
	"interaction.responded",
	"model.change.requested",
	"model.change.effective",
	"preview.ready",
	"preview.stopped",
	"preview.backend.restart",
	"preview.smoke",
	"build_gate",
	"workspace.restored",
	"release.started",
	"release.runtime.starting",
	"release.runtime.started",
	"release.runtime.stopped",
	"release.runtime.failed",
	"project.visibility.changed",
	"conversation.copied",
	"release.progress",
	"release.succeeded",
	"release.failed",
	"deployment.desired_state.changed",
	"deployment.observed_state.changed",
	"deployment.operation.started",
	"deployment.operation.succeeded",
	"deployment.operation.failed",
	"deployment.health.degraded",
	"deployment.drift.detected",
	"deployment.reconciled",
	"stream.error",
] as const satisfies readonly PlatformEventType[];

/** One persisted/streamed event. `sequence` is per-conversation, monotonic, gapless. */
export interface PlatformEvent<T extends PlatformEventType = PlatformEventType> {
	sequence: number;
	type: T;
	payload: EventPayloadMap[T];
	turnId?: string | null;
	createdAt: string; // ISO
}

/** Redis pub/sub message body on conversationChannel(id). */
export interface EventNotification {
	conversationId: string;
	sequence: number;
}

/** Max characters of tool output kept in event summaries. */
export const TOOL_RESULT_SUMMARY_LIMIT = 512;

export function truncateSummary(text: string, limit = TOOL_RESULT_SUMMARY_LIMIT): string {
	if (text.length <= limit) return text;
	return `${text.slice(0, limit)}…`;
}
