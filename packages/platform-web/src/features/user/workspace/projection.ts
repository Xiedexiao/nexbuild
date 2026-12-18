// 时间线投影：把 PlatformEvent（SSE 历史重放 + 增量）归约为可渲染的时间线条目。
// 纯函数 reducer，无副作用；组件层只读 state.items 渲染。
import type {
	ConversationDto,
	InteractionPrompt,
	PlatformEvent,
	PlatformEventType,
	UsageSnapshot,
} from "@nexbuild/platform-shared";
import { runStateLabel } from "../util";

/** PlatformEvent 的默认可辨识联合形式（events.ts 的接口不是判别联合，这里分布式展开以便 switch 收窄）。 */
export type AnyPlatformEvent = { [K in PlatformEventType]: PlatformEvent<K> }[PlatformEventType];

export type ConnectionPhase = "connecting" | "open" | "closed" | "error";

export type RunState =
	| "queued"
	| "starting"
	| "running"
	| "waiting_user"
	| "preview_ready"
	| "succeeded"
	| "failed"
	| "cancelled";

export type FileChangeKind = "created" | "modified" | "deleted";

/** preview.backend.restart 投影：预览后端热重启状态（worker 修复项 1，透出给预览状态条）。 */
export type PreviewRestartState = {
	previewId: string;
	phase: "restarting" | "ready" | "failed";
	error: string | null;
};

export type TimelineItem =
	| {
			kind: "user-message";
			key: string;
			messageId: string | null;
			content: string;
			createdAt: string | null;
			pending: boolean;
			/** 已确认消息：附图资源 id（经消息图片通道拉取）；空数组 = 无附图。 */
			images: string[];
			/** 已确认消息：文档附件（气泡只展示文件名 chip，内容已随 prompt 发模型）。 */
			files: Array<{ id: string; name: string }>;
			/** 本地待发送气泡：composer 预览 objectURL（message.created 确认后清空）。 */
			localImages: string[];
			/** 本地待发送气泡：文档文件名（message.created 确认后清空）。 */
			localDocs: string[];
	  }
	| {
			kind: "assistant-message";
			key: string;
			messageId: string;
			content: string;
			streaming: boolean;
			usage: UsageSnapshot | null;
	  }
	| { kind: "reasoning"; key: string; messageId: string; content: string; streaming: boolean }
	| {
			kind: "tool";
			key: string;
			toolCallId: string;
			tool: string;
			argsSummary: string | null;
			path: string | null;
			state: "running" | "ok" | "fail";
			resultSummary: string | null;
			durationMs: number | null;
	  }
	| { kind: "files"; key: string; files: { path: string; change: FileChangeKind }[] }
	| { kind: "status"; key: string; text: string; tone: "info" | "error" | "success" }
	| {
			kind: "turn-completed";
			key: string;
			/** turn.completed 的 turnId：快照晚于事件落库，卡片"预览此轮"点击时按此匹配快照列表。 */
			turnId: string;
			usage: UsageSnapshot | null;
			durationMs: number | null;
	  }
	| { kind: "turn-failed"; key: string; error: string }
	| { kind: "turn-cancelled"; key: string; reason: string | null }
	| {
			kind: "interaction";
			key: string;
			interactionId: string;
			interactionKind: "select" | "confirm" | "input";
			prompt: InteractionPrompt;
			answered: boolean;
			answer: unknown;
			auto: boolean;
	  }
	| {
			kind: "preview-ready";
			key: string;
			previewId: string;
			url: string;
	  }
	| {
			kind: "build-gate";
			key: string;
			status: "running" | "passed" | "repairing" | "failed";
			errorTail: string | null;
	  }
	| {
			kind: "release";
			key: string;
			releaseId: string;
			state: "started" | "progress" | "succeeded" | "failed";
			version: string | null;
			step: string | null;
			message: string | null;
			url: string | null;
			error: string | null;
	  };

export interface TimelineState {
	items: TimelineItem[];
	/** 已处理的最大 sequence，用于断线重连去重（服务端保证每会话单调）。 */
	lastSequence: number;
	runState: RunState | null;
	currentTurnId: string | null;
	/** turn 处于 queued/running/waiting_user：composer 显示停止键、禁发送。 */
	turnActive: boolean;
	/** 当前活跃轮的入队时刻（turn.queued 事件的 createdAt，ISO）：阶段条计时基准。
	 *  刷新/切页回来不重置——从真实发起时间续算，而不是从组件挂载时刻重新起表。 */
	turnStartedAt: string | null;
	/** 最近一条用户消息（turn.failed 重试用）。 */
	lastUserContent: string | null;
	preview: { id: string; url: string; state: "ready" | "stopped" } | null;
	/** 最近一条 preview.backend.restart 的投影（null = 未发生）；预览 tab 据此显示后端状态条。 */
	previewRestart: PreviewRestartState | null;
	/** release.succeeded/failed 时 +1：发布 tab 监听刷新。 */
	releaseSignal: number;
	/** agent.file.changed 时 +1：代码 tab 去抖刷新文件树。 */
	fileSignal: number;
	/** conversation.renamed 后的新标题。 */
	title: string | null;
}

export type TimelineAction =
	| { type: "reset" }
	| { type: "event"; event: AnyPlatformEvent }
	| { type: "pending-user"; tempKey: string; content: string; localImages: string[]; localDocs?: string[] }
	| { type: "drop-pending"; tempKey: string }
	| { type: "conversation-init"; conversation: ConversationDto }
	| { type: "interaction-answered"; interactionId: string; answer: unknown };

export const initialTimelineState: TimelineState = {
	items: [],
	lastSequence: 0,
	runState: null,
	currentTurnId: null,
	turnActive: false,
	turnStartedAt: null,
	lastUserContent: null,
	preview: null,
	previewRestart: null,
	releaseSignal: 0,
	fileSignal: 0,
	title: null,
};

/** 定位 key 对应条目并替换（未命中返回原数组）。 */
function updateByKey(items: TimelineItem[], key: string, update: (item: TimelineItem) => TimelineItem): TimelineItem[] {
	const index = items.findIndex((item) => item.key === key);
	if (index === -1) return items;
	const next = items.slice();
	next[index] = update(items[index]!);
	return next;
}

/** 命中则更新，未命中追加新建条目。 */
function upsertByKey(
	items: TimelineItem[],
	key: string,
	create: () => TimelineItem,
	update: (item: TimelineItem) => TimelineItem,
): TimelineItem[] {
	const index = items.findIndex((item) => item.key === key);
	if (index === -1) return [...items, create()];
	const next = items.slice();
	next[index] = update(items[index]!);
	return next;
}

function finalizeStreaming(items: TimelineItem[]): TimelineItem[] {
	let changed = false;
	const next = items.map((item) => {
		if ((item.kind === "assistant-message" || item.kind === "reasoning") && item.streaming) {
			changed = true;
			return { ...item, streaming: false };
		}
		// 轮次终态时仍在 running 的工具行不会再有 completed 事件：标记为未完成，避免永久 spinner。
		if (item.kind === "tool" && item.state === "running") {
			changed = true;
			return { ...item, state: "fail" as const, resultSummary: item.resultSummary ?? "本轮已结束，未收到工具结果" };
		}
		return item;
	});
	return changed ? next : items;
}

/** 思考阶段结束：把仍在流式的思考块定稿（自动折叠，仍可手动展开）。messageId 缺省 = 全部。 */
function finalizeReasoning(items: TimelineItem[], messageId?: string): TimelineItem[] {
	let changed = false;
	const next = items.map((item) => {
		if (item.kind === "reasoning" && item.streaming && (messageId === undefined || item.messageId === messageId)) {
			changed = true;
			return { ...item, streaming: false };
		}
		return item;
	});
	return changed ? next : items;
}

/** 新一条消息开始思考 = 上一条消息的思考已结束：定稿其余仍在流式的思考块。 */
function finalizePreviousReasoning(items: TimelineItem[], messageId: string): TimelineItem[] {
	let changed = false;
	const next = items.map((item) => {
		if (item.kind === "reasoning" && item.streaming && item.messageId !== messageId) {
			changed = true;
			return { ...item, streaming: false };
		}
		return item;
	});
	return changed ? next : items;
}

function conversationRunState(status: string): RunState | null {
	switch (status) {
		case "queued":
			return "queued";
		case "running":
			return "running";
		case "waiting_user":
			return "waiting_user";
		case "failed":
			return "failed";
		case "cancelled":
			return "cancelled";
		default:
			return null;
	}
}

export function timelineReducer(state: TimelineState, action: TimelineAction): TimelineState {
	switch (action.type) {
		case "reset":
			return initialTimelineState;
		case "pending-user":
			return {
				...state,
				lastUserContent: action.content,
				items: [
					...state.items,
					{
						kind: "user-message",
						key: action.tempKey,
						messageId: null,
						content: action.content,
						createdAt: null,
						pending: true,
						images: [],
						files: [],
						localImages: action.localImages,
						localDocs: action.localDocs ?? [],
					},
				],
			};
		case "drop-pending":
			return { ...state, items: state.items.filter((item) => item.key !== action.tempKey) };
		case "conversation-init":
			return {
				...state,
				currentTurnId: action.conversation.currentTurnId,
				turnActive: ["queued", "running", "waiting_user"].includes(action.conversation.status),
				runState: conversationRunState(action.conversation.status),
				// 活跃轮的真实开始时间由随后回放的 turn.queued 事件补上（after:0 全量回放必经）。
				turnStartedAt: null,
			};
		case "interaction-answered":
			return {
				...state,
				items: updateByKey(state.items, `i:${action.interactionId}`, (item) =>
					item.kind === "interaction" && !item.answered
						? { ...item, answered: true, answer: action.answer, auto: false }
						: item,
				),
			};
		case "event":
			return applyEvent(state, action.event);
		default:
			return state;
	}
}

function applyEvent(state: TimelineState, event: AnyPlatformEvent): TimelineState {
	// 断线重连去重：只接受比已处理游标更新的 sequence。
	if (event.sequence > 0 && event.sequence <= state.lastSequence) return state;
	let next: TimelineState = { ...state, lastSequence: Math.max(state.lastSequence, event.sequence) };
	const seqKey = `s:${event.sequence}`;
	const push = (item: TimelineItem) => {
		next = { ...next, items: [...next.items, item] };
	};
	const status = (text: string, tone: "info" | "error" | "success" = "info", key = seqKey) => {
		push({ kind: "status", key, text, tone });
	};

	switch (event.type) {
		case "conversation.created":
			break;
		case "conversation.renamed":
			next = { ...next, title: event.payload.title };
			break;
		case "message.created": {
			const { messageId, role, content } = event.payload;
			if (role === "user") {
				// 与本地 pending 气泡对齐：内容相同的第一条 pending 转正，否则新增。
				const pendingIndex = next.items.findIndex(
					(item) => item.kind === "user-message" && item.pending && item.content === content,
				);
				const confirmed: TimelineItem = {
					kind: "user-message",
					key: `u:${messageId}`,
					messageId,
					content,
					createdAt: event.createdAt,
					pending: false,
					images: event.payload.images ?? [],
					files: event.payload.files ?? [],
					localImages: [],
					localDocs: [],
				};
				if (pendingIndex >= 0) {
					const items = next.items.slice();
					items[pendingIndex] = confirmed;
					next = { ...next, items, lastUserContent: content };
				} else {
					push(confirmed);
					next = { ...next, lastUserContent: content };
				}
			} else if (role === "assistant") {
				next = {
					...next,
					items: upsertByKey(
						next.items,
						`a:${messageId}`,
						() => ({
							kind: "assistant-message",
							key: `a:${messageId}`,
							messageId,
							content,
							streaming: false,
							usage: null,
						}),
						(item) => (item.kind === "assistant-message" ? { ...item, content, streaming: false } : item),
					),
				};
			} else {
				status(content, "info", seqKey);
			}
			break;
		}
		case "turn.queued": {
			next = {
				...next,
				turnActive: true,
				currentTurnId: event.payload.turnId,
				runState: "queued",
				// 计时基准 = 发起任务的时刻（服务端事件时间）：刷新/切页回来续算而不是归零。
				turnStartedAt: event.createdAt,
			};
			const positionNote = event.payload.position !== undefined ? `（第 ${event.payload.position} 位）` : "";
			status(`第 ${event.payload.turnIndex} 轮已加入队列${positionNote}`);
			break;
		}
		case "turn.started":
			// 不覆盖 turnStartedAt：计时从入队时刻起算（用户预期“发起任务时开始”）。
			next = { ...next, turnActive: true, currentTurnId: event.payload.turnId, runState: "running" };
			status(`开始生成 · ${event.payload.modelRef.displayName}`);
			break;
		case "turn.completed":
			next = {
				...next,
				turnActive: false,
				currentTurnId: null,
				runState: "succeeded",
				turnStartedAt: null,
				items: finalizeStreaming(next.items),
			};
			push({
				kind: "turn-completed",
				key: `tc:${event.payload.turnId}`,
				turnId: event.payload.turnId,
				usage: event.payload.usage ?? null,
				durationMs: event.payload.durationMs ?? null,
			});
			break;
		case "turn.failed":
			next = {
				...next,
				turnActive: false,
				currentTurnId: null,
				runState: "failed",
				turnStartedAt: null,
				items: finalizeStreaming(next.items),
			};
			push({ kind: "turn-failed", key: `tf:${event.payload.turnId}`, error: event.payload.error });
			break;
		case "turn.cancelled":
			next = {
				...next,
				turnActive: false,
				currentTurnId: null,
				runState: "cancelled",
				turnStartedAt: null,
				items: finalizeStreaming(next.items),
			};
			push({ kind: "turn-cancelled", key: `tx:${event.payload.turnId}`, reason: event.payload.reason ?? null });
			break;
		case "run.state.changed": {
			const runState = event.payload.state;
			next = { ...next, runState };
			// running/succeeded/failed/cancelled 由 turn.* 卡片表达，不重复出细状态行。
			if (runState === "queued") status("已加入队列");
			else if (runState === "starting") status("正在启动生成");
			else if (runState === "waiting_user") status("等待你的回复");
			else if (runState === "preview_ready") status("预览就绪", "success");
			break;
		}
		case "agent.phase.changed":
			status(`阶段：${event.payload.phase}${event.payload.detail ? ` · ${event.payload.detail}` : ""}`);
			break;
		case "agent.message.delta": {
			const key = `a:${event.payload.messageId}`;
			const { messageId, delta } = event.payload;
			// 开始输出正文 = 该消息的思考阶段结束：思考块定稿折叠。
			next = { ...next, items: finalizeReasoning(next.items, messageId) };
			next = {
				...next,
				items: upsertByKey(
					next.items,
					key,
					() => ({ kind: "assistant-message", key, messageId, content: delta, streaming: true, usage: null }),
					(item) =>
						item.kind === "assistant-message"
							? { ...item, content: item.content + delta, streaming: true }
							: item,
				),
			};
			break;
		}
		case "agent.message.completed": {
			const key = `a:${event.payload.messageId}`;
			const { messageId, content, usage } = event.payload;
			// 正文定稿 = 该消息思考阶段结束：思考块定稿折叠。
			next = { ...next, items: finalizeReasoning(next.items, messageId) };
			next = {
				...next,
				items: upsertByKey(
					next.items,
					key,
					() => ({ kind: "assistant-message", key, messageId, content, streaming: false, usage: usage ?? null }),
					(item) =>
						item.kind === "assistant-message"
							? { ...item, content, streaming: false, usage: usage ?? item.usage }
							: item,
				),
			};
			break;
		}
		case "agent.reasoning.delta": {
			const key = `r:${event.payload.messageId}`;
			const { messageId, delta } = event.payload;
			// 新消息开始思考：上一条消息的思考块定稿折叠。
			next = { ...next, items: finalizePreviousReasoning(next.items, messageId) };
			next = {
				...next,
				items: upsertByKey(
					next.items,
					key,
					() => ({ kind: "reasoning", key, messageId, content: delta, streaming: true }),
					(item) =>
						item.kind === "reasoning" ? { ...item, content: item.content + delta, streaming: true } : item,
				),
			};
			break;
		}
		case "agent.tool.started": {
			const key = `t:${event.payload.toolCallId}`;
			const { toolCallId, tool, argsSummary, path } = event.payload;
			// 发出工具调用 = 思考阶段结束：思考块定稿折叠。
			next = { ...next, items: finalizeReasoning(next.items) };
			next = {
				...next,
				items: upsertByKey(
					next.items,
					key,
					() => ({
						kind: "tool",
						key,
						toolCallId,
						tool,
						argsSummary: argsSummary ?? null,
						path: path ?? null,
						state: "running",
						resultSummary: null,
						durationMs: null,
					}),
					(item) =>
						item.kind === "tool"
							? {
									...item,
									state: "running",
									argsSummary: argsSummary ?? item.argsSummary,
									path: path ?? item.path,
								}
							: item,
				),
			};
			break;
		}
		case "agent.tool.completed": {
			const key = `t:${event.payload.toolCallId}`;
			const { toolCallId, tool, ok, resultSummary, durationMs } = event.payload;
			// 工具结果到达 = 思考阶段结束（兜底 started 缺失的场景）。
			next = { ...next, items: finalizeReasoning(next.items) };
			next = {
				...next,
				items: upsertByKey(
					next.items,
					key,
					() => ({
						kind: "tool",
						key,
						toolCallId,
						tool,
						argsSummary: null,
						path: null,
						state: ok ? "ok" : "fail",
						resultSummary: resultSummary ?? null,
						durationMs: durationMs ?? null,
					}),
					(item) =>
						item.kind === "tool"
							? {
									...item,
									state: ok ? "ok" : "fail",
									resultSummary: resultSummary ?? item.resultSummary,
									durationMs: durationMs ?? item.durationMs,
								}
							: item,
				),
			};
			break;
		}
		case "agent.file.changed": {
			const { path, change } = event.payload;
			next = { ...next, fileSignal: next.fileSignal + 1 };
			const last = next.items[next.items.length - 1];
			if (last !== undefined && last.kind === "files") {
				const exists = last.files.some((file) => file.path === path);
				next = {
					...next,
					items: updateByKey(next.items, last.key, (item) =>
						item.kind === "files"
							? {
									...item,
									files: exists
										? item.files.map((file) => (file.path === path ? { ...file, change } : file))
										: [...item.files, { path, change }],
								}
							: item,
					),
				};
			} else {
				push({ kind: "files", key: `f:${event.sequence}`, files: [{ path, change }] });
			}
			break;
		}
		case "agent.progress.updated": {
			const key = `p:${event.payload.step}`;
			const text = event.payload.message ? `${event.payload.step}：${event.payload.message}` : event.payload.step;
			// 同 step 原地更新，避免刷屏。
			next = {
				...next,
				items: upsertByKey(
					next.items,
					key,
					() => ({ kind: "status", key, text, tone: "info" }),
					(item) => (item.kind === "status" ? { ...item, text } : item),
				),
			};
			break;
		}
		case "interaction.requested": {
			const { interactionId, kind, prompt } = event.payload;
			push({
				kind: "interaction",
				key: `i:${interactionId}`,
				interactionId,
				interactionKind: kind,
				prompt,
				answered: false,
				answer: null,
				auto: false,
			});
			break;
		}
		case "interaction.responded": {
			const { interactionId, answer, auto } = event.payload;
			next = {
				...next,
				items: updateByKey(next.items, `i:${interactionId}`, (item) =>
					item.kind === "interaction" ? { ...item, answered: true, answer, auto: auto === true } : item,
				),
			};
			break;
		}
		case "model.change.requested":
			status(
				event.payload.effectiveFrom === "next_turn"
					? `模型将于下一轮切换为 ${event.payload.modelRef.displayName}`
					: `模型已切换为 ${event.payload.modelRef.displayName}`,
			);
			break;
		case "model.change.effective":
			status(`当前模型：${event.payload.modelRef.displayName}`);
			break;
		case "preview.ready": {
			// 预览是“当前资源状态”，不是需要逐条堆叠的对话消息：只保留最新卡片，历史启动/停止
			// 记录仍可在预览管理抽屉查看，避免同一张启动按钮在时间线重复出现。
			next = {
				...next,
				preview: { id: event.payload.previewId, url: event.payload.url, state: "ready" },
				items: [
					...next.items.filter((item) => item.kind !== "preview-ready" && item.key !== "preview-stopped"),
					{
						kind: "preview-ready",
						key: "preview:latest",
						previewId: event.payload.previewId,
						url: event.payload.url,
					},
				],
			};
			break;
		}
		case "preview.smoke":
			// 冒烟结果只落 nb_previews（预览管理抽屉可查），不再刷到时间线：预览重启循环会把
			// 同一份失败详情反复顶进会话流，对用户是噪声（结果本身也不改变预览状态）。
			break;
		case "build_gate": {
			// 一轮最多一张编译门卡片：running→passed 或 running→repairing→passed/failed 原地更新。
			const key = `bg:${event.payload.turnId}`;
			next = {
				...next,
				items: upsertByKey(
					next.items,
					key,
					() => ({
						kind: "build-gate",
						key,
						status: event.payload.status,
						errorTail: event.payload.errorTail ?? null,
					}),
					(item) =>
						item.kind === "build-gate"
							? { ...item, status: event.payload.status, errorTail: event.payload.errorTail ?? item.errorTail }
							: item,
				),
			};
			break;
		}
		case "preview.backend.restart": {
			// 后端热重启三态：restarting（去抖/轮末触发）→ ready（健康门通过）| failed（保留预览、
			// 等下次触发重试）。只保留最新一条，预览 tab 据此切换状态条并在恢复后自动清除。
			next = {
				...next,
				previewRestart: {
					previewId: event.payload.previewId,
					phase: event.payload.phase,
					error: event.payload.error ?? null,
				},
			};
			break;
		}
		case "preview.stopped": {
			if (next.preview !== null && next.preview.id === event.payload.previewId) {
				next = { ...next, preview: { ...next.preview, state: "stopped" }, previewRestart: null };
			}
			const text = `预览已停止${event.payload.reason ? `：${event.payload.reason}` : ""}`;
			next = {
				...next,
				items: upsertByKey(
					next.items,
					"preview-stopped",
					() => ({ kind: "status", key: "preview-stopped", text, tone: "info" }),
					(item) => (item.kind === "status" ? { ...item, text } : item),
				),
			};
			break;
		}
		case "workspace.restored":
			// 代码被回退到某个快照：代码 tab 与预览（活工作区源）都要刷新。
			next = { ...next, fileSignal: next.fileSignal + 1 };
			status(
				`工作区已恢复到第 ${event.payload.turnIndex} 轮后的代码${event.payload.label ? `（${event.payload.label}）` : ""}`,
				"success",
			);
			break;
		case "release.started":
			next = {
				...next,
				items: upsertByKey(
					next.items,
					`rel:${event.payload.releaseId}`,
					() => ({
						kind: "release",
						key: `rel:${event.payload.releaseId}`,
						releaseId: event.payload.releaseId,
						state: "started",
						version: event.payload.version,
						step: null,
						message: null,
						url: null,
						error: null,
					}),
					(item) =>
						item.kind === "release" ? { ...item, state: "started", version: event.payload.version } : item,
				),
			};
			break;
		case "release.progress":
			next = {
				...next,
				items: upsertByKey(
					next.items,
					`rel:${event.payload.releaseId}`,
					() => ({
						kind: "release",
						key: `rel:${event.payload.releaseId}`,
						releaseId: event.payload.releaseId,
						state: "progress",
						version: null,
						step: event.payload.step,
						message: event.payload.message ?? null,
						url: null,
						error: null,
					}),
					(item) =>
						item.kind === "release"
							? {
									...item,
									state: "progress",
									step: event.payload.step,
									message: event.payload.message ?? item.message,
								}
							: item,
				),
			};
			break;
		case "release.succeeded":
			next = {
				...next,
				releaseSignal: next.releaseSignal + 1,
				items: upsertByKey(
					next.items,
					`rel:${event.payload.releaseId}`,
					() => ({
						kind: "release",
						key: `rel:${event.payload.releaseId}`,
						releaseId: event.payload.releaseId,
						state: "succeeded",
						version: event.payload.version,
						step: null,
						message: null,
						url: event.payload.url,
						error: null,
					}),
					(item) =>
						item.kind === "release"
							? { ...item, state: "succeeded", version: event.payload.version, url: event.payload.url }
							: item,
				),
			};
			break;
		case "release.failed":
			next = {
				...next,
				releaseSignal: next.releaseSignal + 1,
				items: upsertByKey(
					next.items,
					`rel:${event.payload.releaseId}`,
					() => ({
						kind: "release",
						key: `rel:${event.payload.releaseId}`,
						releaseId: event.payload.releaseId,
						state: "failed",
						version: event.payload.version,
						step: null,
						message: null,
						url: null,
						error: event.payload.error,
					}),
					(item) =>
						item.kind === "release"
							? { ...item, state: "failed", version: event.payload.version, error: event.payload.error }
							: item,
				),
			};
			break;
		case "stream.error":
			status(`事件流错误：${event.payload.message}`, "error");
			break;
		default:
			break;
	}
	return next;
}

/** composer 左下角的状态文案。 */
export function composerStatusText(state: TimelineState): string {
	if (state.turnActive && state.runState !== null) return runStateLabel(state.runState);
	if (state.runState === "succeeded") return "已完成";
	if (state.runState === "failed") return "上一轮失败";
	if (state.runState === "cancelled") return "上一轮已取消";
	return "空闲";
}
