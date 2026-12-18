// 时间线渲染：对齐主流 AI 工具的对话体验 —— 用户气泡（右对齐 + 悬停时间）、助手消息（品牌头像 +
// 名称 + 流式徽标 + 悬停复制）、思考块（流式尾部预览 + 平滑展开）、工具行（状态着色 + 可展开详情）、
// 文件变更卡（增/改/删徽标）、细状态行、交互卡、轮次卡、预览/编译门/发布卡。
// 自动滚动：rAF 钉底 + ResizeObserver 跟随内容增高（图片加载/展开折叠不跳动），用户上滚即暂停，
// 出现"回到底部"按钮；本轮活跃但还没有流式内容时显示打字指示。
import {
	BulbOutlined,
	CheckCircleOutlined,
	CheckOutlined,
	ClockCircleOutlined,
	CloseCircleOutlined,
	CodeOutlined,
	CopyOutlined,
	DownOutlined,
	EditOutlined,
	EyeOutlined,
	FileOutlined,
	FileTextOutlined,
	FolderOpenOutlined,
	LinkOutlined,
	LoadingOutlined,
	QuestionCircleOutlined,
	RocketOutlined,
	ToolOutlined,
	VerticalAlignBottomOutlined,
} from "@ant-design/icons";
import { Alert, App, Button, Input, Tag } from "antd";
import { memo, type ReactNode, useCallback, useEffect, useRef, useState } from "react";
import { getMessageImage } from "../../../api/resources";
import { copyToClipboard } from "../../../lib/clipboard";
import { openAppInDesktop } from "../../../lib/embed-bridge";
import { relUrl } from "../../../lib/rel-url";
import { renderRichText } from "../markdown";
import { formatDuration } from "../util";
import type { ConnectionPhase, RunState, TimelineItem } from "./projection";
import { useTypewriter } from "./use-typewriter";

export interface TimelineProps {
	items: TimelineItem[];
	connection: ConnectionPhase;
	/** 当前会话 id：用户气泡附图经消息图片通道拉取（Bearer 鉴权，<img> 带不了 Authorization）。 */
	conversationId: string | null;
	lastUserContent: string | null;
	/** 当前预览行是否 ready：决定历史"预览已就绪"卡片按钮的文案与语义。 */
	previewLive: boolean;
	/** 本轮是否仍在跑：决定状态行 loading 图标与阶段条动效。 */
	turnActive: boolean;
	/** 本轮运行状态：打字指示的文案与是否显示（waiting_user 时交互卡已在等待，不叠加指示）。 */
	runState: RunState | null;
	onOpenFile: (path: string) => void;
	onOpenPreview: () => void;
	/** "预览此轮"：按 turnId 匹配快照并启动快照预览（匹配/启动/提示由上层负责），promise 结束即解除 loading。 */
	onPreviewTurn: (turnId: string) => Promise<void>;
	onRetry: (content: string) => void;
	onRespondInteraction: (interactionId: string, answer: unknown) => Promise<void>;
}

function toolIcon(tool: string) {
	const name = tool.toLowerCase();
	if (name.includes("bash") || name.includes("shell") || name.includes("exec")) return <CodeOutlined />;
	if (name.includes("read")) return <FileOutlined />;
	if (name.includes("write") || name.includes("edit")) return <EditOutlined />;
	return <ToolOutlined />;
}

/** 工作区绝对路径（/data/workspaces/<id>/…）展示为相对路径，完整路径留在 title 提示。 */
function displayPath(path: string): string {
	return path.replace(/^\/?data\/workspaces\/[^/]+\//, "").replace(/^\/+/, "");
}

function answerText(kind: "select" | "confirm" | "input", answer: unknown): string {
	if (kind === "confirm") return answer === true || answer === "true" ? "已确认" : "已取消";
	if (answer === null || answer === undefined) return "（空）";
	if (typeof answer === "string") return answer;
	return JSON.stringify(answer);
}

function clockTime(iso: string): string {
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return "";
	return `${String(date.getHours()).padStart(2, "0")}:${String(date.getMinutes()).padStart(2, "0")}`;
}

function charCount(length: number): string {
	return length >= 1000 ? `${(length / 1000).toFixed(1)}k 字` : `${length} 字`;
}

/** 品牌头像：蓝色圆角方块 + 四芒星；流式期间外圈呼吸。 */
function BrandAvatar({ live = false }: { live?: boolean }) {
	return (
		<span className={`nb-avatar${live ? " live" : ""}`} aria-hidden>
			<svg viewBox="0 0 24 24" width="13" height="13" fill="currentColor">
				<title>NexBuild</title>
				<path d="M12 2l2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5z" />
			</svg>
		</span>
	);
}

/** 平滑展开容器：grid-template-rows 0fr→1fr 过渡，内容始终挂载（思考块需要持续跟随滚动）。 */
function Collapsible({ open, children }: { open: boolean; children: ReactNode }) {
	return (
		<div className={`nb-collapse${open ? " open" : ""}`}>
			<div className="nb-collapse-inner">{children}</div>
		</div>
	);
}

function TypingDots() {
	return (
		<span className="nb-typing-dots" aria-hidden>
			<span className="nb-typing-dot" />
			<span className="nb-typing-dot" />
			<span className="nb-typing-dot" />
		</span>
	);
}

/** objectURL 会话级缓存：同一附图在重渲染/切页回来时只拉一次。 */
const messageImageUrlCache = new Map<string, Promise<string>>();

const MessageImage = memo(function MessageImage({
	conversationId,
	messageId,
	imageId,
}: {
	conversationId: string | null;
	messageId: string;
	imageId: string;
}) {
	const [src, setSrc] = useState<string | null>(null);
	const [failed, setFailed] = useState(false);
	useEffect(() => {
		if (conversationId === null) {
			setFailed(true);
			return;
		}
		let cancelled = false;
		const cacheKey = `${conversationId}/${messageId}/${imageId}`;
		let pending = messageImageUrlCache.get(cacheKey);
		if (pending === undefined) {
			const created = getMessageImage(conversationId, messageId, imageId).then((blob) => URL.createObjectURL(blob));
			created.catch(() => messageImageUrlCache.delete(cacheKey));
			messageImageUrlCache.set(cacheKey, created);
			pending = created;
		}
		pending.then(
			(url) => {
				if (!cancelled) setSrc(url);
			},
			() => {
				if (!cancelled) setFailed(true);
			},
		);
		return () => {
			cancelled = true;
		};
	}, [conversationId, messageId, imageId]);
	if (failed) return <span className="nb-msg-image-missing">图片加载失败</span>;
	if (src === null) return <span className="nb-msg-image nb-msg-image-loading" />;
	return <img className="nb-msg-image" src={src} alt="消息附图" />;
});

const UserMessage = memo(function UserMessage({
	item,
	conversationId,
}: {
	item: Extract<TimelineItem, { kind: "user-message" }>;
	conversationId: string | null;
}) {
	const messageId = item.messageId;
	return (
		<div className="nb-msg-row user">
			<div className="nb-user-wrap">
				<div className={`nb-bubble user${item.pending ? " pending" : ""}`}>
					{!item.pending && item.images.length > 0 && conversationId !== null && messageId !== null && (
						<div className="nb-msg-images">
							{item.images.map((imageId) => (
								<MessageImage
									key={imageId}
									conversationId={conversationId}
									messageId={messageId}
									imageId={imageId}
								/>
							))}
						</div>
					)}
					{item.localImages.length > 0 && (
						<div className="nb-msg-images">
							{item.localImages.map((url) => (
								<img key={url} className="nb-msg-image" src={url} alt="待发送图片" />
							))}
						</div>
					)}
					{(item.files.length > 0 || item.localDocs.length > 0) && (
						<div className="nb-msg-docs">
							{item.files.map((file) => (
								<span key={file.id} className="nb-msg-doc">
									<FileTextOutlined className="nb-msg-doc-icon" />
									{file.name}
								</span>
							))}
							{item.localDocs.map((name) => (
								<span key={name} className="nb-msg-doc">
									<FileTextOutlined className="nb-msg-doc-icon" />
									{name}
								</span>
							))}
						</div>
					)}
					{item.content}
				</div>
				<div className={`nb-user-meta${item.pending ? " pending" : ""}`}>
					{item.pending ? "发送中…" : item.createdAt !== null ? clockTime(item.createdAt) : ""}
				</div>
			</div>
		</div>
	);
});

const AssistantMessage = memo(function AssistantMessage({
	item,
}: {
	item: Extract<TimelineItem, { kind: "assistant-message" }>;
}) {
	const { message } = App.useApp();
	const [copied, setCopied] = useState(false);
	const resetRef = useRef(0);
	useEffect(() => () => window.clearTimeout(resetRef.current), []);
	// SSE delta 常整句批量到达：打字机平滑器以自适应字符速率追平，呈现逐字流式观感；定稿立即全文。
	const displayed = useTypewriter(item.content, item.streaming);
	// 模型偶尔发出空文本消息：定稿后不渲染空气泡；流式空内容先显示打字点。
	const empty = item.content.trim() === "";
	if (!item.streaming && empty) return null;
	const copy = async () => {
		if (!(await copyToClipboard(item.content))) {
			message.error("复制失败，请手动选择文本复制");
			return;
		}
		setCopied(true);
		window.clearTimeout(resetRef.current);
		resetRef.current = window.setTimeout(() => setCopied(false), 1600);
	};
	return (
		<div className="nb-msg-row assistant">
			<BrandAvatar live={item.streaming} />
			<div className="nb-msg-body">
				<div className="nb-msg-head">
					<span className="nb-msg-name">NexBuild</span>
					{item.streaming && (
						<span className="nb-msg-live">
							<span className="nb-live-dot" aria-hidden />
							生成中
						</span>
					)}
				</div>
				{item.streaming && displayed.trim() === "" ? (
					<div className="nb-typing" role="status" aria-label="正在生成回复">
						<TypingDots />
					</div>
				) : (
					<div className={`nb-md${item.streaming ? " streaming" : ""}`}>
						{renderRichText(displayed, item.streaming)}
					</div>
				)}
				{!item.streaming && !empty && (
					<div className="nb-msg-actions">
						<button type="button" className="nb-msg-action" onClick={() => void copy()}>
							{copied ? <CheckOutlined /> : <CopyOutlined />}
							{copied ? "已复制" : "复制"}
						</button>
					</div>
				)}
			</div>
		</div>
	);
});

const ReasoningBlock = memo(function ReasoningBlock({ item }: { item: Extract<TimelineItem, { kind: "reasoning" }> }) {
	// 思考中默认展开露出流式思考；思考结束自动折叠（清除手动状态），手动展开/折叠始终可用；
	// 打字机平滑器让批量 delta 也呈现逐字思考观感。折叠态不露出原文尾部（避免与正文混淆），
	// 状态徽标明确区分“思考中 / 已完成”。
	const [manualOpen, setManualOpen] = useState<boolean | null>(null);
	const open = manualOpen ?? item.streaming;
	const bodyRef = useRef<HTMLDivElement>(null);
	const displayed = useTypewriter(item.content, item.streaming);
	useEffect(() => {
		if (!item.streaming) setManualOpen(null);
	}, [item.streaming]);
	// biome-ignore lint/correctness/useExhaustiveDependencies: displayed 是刻意触发器——思考内容增长时跟随滚动
	useEffect(() => {
		const el = bodyRef.current;
		if (el !== null && open && item.streaming) el.scrollTop = el.scrollHeight;
	}, [displayed, item.streaming, open]);
	return (
		<div className={`nb-reasoning${item.streaming ? " live" : ""}`}>
			<button type="button" className="nb-reasoning-head" onClick={() => setManualOpen(!open)} aria-expanded={open}>
				<BulbOutlined className="nb-reasoning-icon" />
				<span className="nb-reasoning-title">深度思考</span>
				{item.streaming ? (
					<span className="nb-reasoning-status live">
						<span className="nb-live-dot" aria-hidden />
						思考中
					</span>
				) : (
					<span className="nb-reasoning-status">
						<CheckOutlined />
						已完成{item.content.length > 0 ? ` · ${charCount(item.content.length)}` : ""}
					</span>
				)}
				<DownOutlined className={`nb-chevron${open ? " open" : ""}`} />
			</button>
			<Collapsible open={open}>
				<div className="nb-reasoning-body" ref={bodyRef}>
					{displayed}
					{item.streaming && <span className="nb-stream-cursor" aria-hidden />}
				</div>
			</Collapsible>
		</div>
	);
});

const ToolRow = memo(function ToolRow({ item }: { item: Extract<TimelineItem, { kind: "tool" }> }) {
	const [open, setOpen] = useState(false);
	const expandable = item.resultSummary !== null || (item.argsSummary !== null && item.argsSummary !== "");
	const argText = item.path !== null ? displayPath(item.path) : (item.argsSummary ?? "");
	const argTitle = item.path ?? item.argsSummary;
	return (
		<div className={`nb-tool-row ${item.state}`}>
			<div
				className="nb-tool-row-header"
				onClick={() => expandable && setOpen((v) => !v)}
				onKeyDown={(e) => {
					if ((e.key === "Enter" || e.key === " ") && expandable) {
						e.preventDefault();
						setOpen((v) => !v);
					}
				}}
				role={expandable ? "button" : undefined}
				tabIndex={expandable ? 0 : undefined}
				style={{ cursor: expandable ? "pointer" : "default" }}
			>
				<span className="nb-tool-state">
					{item.state === "running" ? (
						<LoadingOutlined spin />
					) : item.state === "ok" ? (
						<CheckCircleOutlined />
					) : (
						<CloseCircleOutlined />
					)}
				</span>
				<span className="nb-tool-pill">
					{toolIcon(item.tool)}
					<span className="nb-tool-name">{item.tool}</span>
				</span>
				<span className="nb-tool-args" title={argTitle ?? undefined}>
					{argText}
				</span>
				{item.durationMs !== null && <span className="nb-tool-duration">{formatDuration(item.durationMs)}</span>}
				{expandable && <DownOutlined className={`nb-chevron${open ? " open" : ""}`} />}
			</div>
			<Collapsible open={open && expandable}>
				<div className="nb-tool-detail">
					{item.argsSummary && (
						<div className="nb-tool-detail-section">
							<span className="nb-tool-detail-label">参数</span>
							{item.argsSummary}
						</div>
					)}
					{item.resultSummary && (
						<div className="nb-tool-detail-section">
							<span className="nb-tool-detail-label">结果</span>
							{item.resultSummary}
						</div>
					)}
				</div>
			</Collapsible>
		</div>
	);
});

const FilesBlock = memo(function FilesBlock({
	item,
	onOpenFile,
}: {
	item: Extract<TimelineItem, { kind: "files" }>;
	onOpenFile: (path: string) => void;
}) {
	const [open, setOpen] = useState(true);
	const created = item.files.filter((file) => file.change === "created").length;
	const modified = item.files.filter((file) => file.change === "modified").length;
	const deleted = item.files.filter((file) => file.change === "deleted").length;
	return (
		<div className="nb-files-card">
			<button type="button" className="nb-files-head" onClick={() => setOpen((v) => !v)} aria-expanded={open}>
				<FolderOpenOutlined className="nb-files-icon" />
				<span className="nb-files-title">已更新 {item.files.length} 个文件</span>
				<span className="nb-files-badges">
					{created > 0 && <span className="nb-files-badge created">+{created}</span>}
					{modified > 0 && <span className="nb-files-badge modified">~{modified}</span>}
					{deleted > 0 && <span className="nb-files-badge deleted">−{deleted}</span>}
				</span>
				<DownOutlined className={`nb-chevron${open ? " open" : ""}`} />
			</button>
			<Collapsible open={open}>
				<div className="nb-file-chips">
					{item.files.map((file) => {
						// 删除的文件不打开任何内容：保持可见但不是按钮。
						const openable = file.change !== "deleted";
						return (
							<span
								key={`${file.path}:${file.change}`}
								className={`nb-file-chip ${file.change}`}
								onClick={() => openable && onOpenFile(file.path)}
								onKeyDown={(e) => {
									if ((e.key === "Enter" || e.key === " ") && openable) {
										e.preventDefault();
										onOpenFile(file.path);
									}
								}}
								role={openable ? "button" : undefined}
								tabIndex={openable ? 0 : undefined}
								title={`${file.change === "created" ? "新建" : file.change === "modified" ? "修改" : "删除"}：${file.path}`}
							>
								<span className="nb-file-chip-badge">
									{file.change === "created" ? "+" : file.change === "modified" ? "~" : "−"}
								</span>
								<span className="nb-file-chip-path">{displayPath(file.path)}</span>
							</span>
						);
					})}
				</div>
			</Collapsible>
		</div>
	);
});

const StatusLine = memo(function StatusLine({
	item,
	live,
}: {
	item: Extract<TimelineItem, { kind: "status" }>;
	live: boolean;
}) {
	return (
		<div className={`nb-status-line ${item.tone}${live ? " live" : ""}`}>
			{item.tone === "error" ? (
				<CloseCircleOutlined />
			) : live ? (
				<LoadingOutlined />
			) : item.tone === "success" ? (
				<CheckCircleOutlined />
			) : (
				<CheckCircleOutlined className="nb-status-idle" />
			)}
			<span>{item.text}</span>
		</div>
	);
});

const InteractionCard = memo(function InteractionCard({
	item,
	onRespond,
}: {
	item: Extract<TimelineItem, { kind: "interaction" }>;
	onRespond: (interactionId: string, answer: unknown) => Promise<void>;
}) {
	const [inputValue, setInputValue] = useState("");
	const [busy, setBusy] = useState(false);
	const respond = useCallback(
		async (answer: unknown) => {
			setBusy(true);
			try {
				await onRespond(item.interactionId, answer);
			} catch {
				// 错误提示由上层负责
			} finally {
				setBusy(false);
			}
		},
		[item.interactionId, onRespond],
	);
	return (
		<div className={`nb-interaction-card${item.answered ? " answered" : ""}`}>
			<div className="nb-interaction-head">
				{item.answered ? (
					<CheckCircleOutlined className="nb-interaction-head-icon answered" />
				) : (
					<QuestionCircleOutlined className="nb-interaction-head-icon" />
				)}
				<span>{item.answered ? "已回答" : "需要你的回答"}</span>
				{item.auto && (
					<Tag style={{ marginInlineStart: "auto", marginInlineEnd: 0 }} color="default">
						已自动处理
					</Tag>
				)}
			</div>
			{item.prompt.title && <div className="nb-interaction-title">{item.prompt.title}</div>}
			<div className="nb-interaction-question">{item.prompt.question}</div>
			{item.answered ? (
				<div className="nb-interaction-answer">
					回答：<b>{answerText(item.interactionKind, item.answer)}</b>
				</div>
			) : (
				<div className="nb-interaction-actions">
					{item.interactionKind === "select" && (
						// 选项竖排整行 + 数字标号：等待回答时一眼可辨有几个选项、各是什么，点击即答。
						<div className="nb-interaction-options">
							{(item.prompt.options ?? []).map((option, index) => (
								<Button
									key={option}
									className="nb-interaction-option"
									disabled={busy}
									onClick={() => void respond(option)}
								>
									<span className="nb-interaction-option-no">{index + 1}</span>
									<span className="nb-interaction-option-text">{option}</span>
								</Button>
							))}
						</div>
					)}
					{item.interactionKind === "confirm" && (
						<div className="nb-interaction-options">
							<Button
								className="nb-interaction-option primary"
								loading={busy}
								onClick={() => void respond(true)}
							>
								<span className="nb-interaction-option-no">1</span>
								<span className="nb-interaction-option-text">确认</span>
							</Button>
							<Button
								className="nb-interaction-option danger"
								disabled={busy}
								onClick={() => void respond(false)}
							>
								<span className="nb-interaction-option-no">2</span>
								<span className="nb-interaction-option-text">取消</span>
							</Button>
						</div>
					)}
					{item.interactionKind === "input" && (
						<>
							<Input
								size="small"
								style={{ maxWidth: 320 }}
								value={inputValue}
								placeholder={item.prompt.required === false ? "可留空" : "输入你的回答"}
								onChange={(e) => setInputValue(e.target.value)}
								onPressEnter={() => void respond(inputValue)}
								disabled={busy}
							/>
							<Button size="small" type="primary" loading={busy} onClick={() => void respond(inputValue)}>
								提交
							</Button>
						</>
					)}
				</div>
			)}
		</div>
	);
});

/** 轮次完成卡：只读展示 + "预览此轮"（点击时惰性匹配快照，成功后上层切预览页签并启动快照预览）。 */
const TurnCompletedCard = memo(function TurnCompletedCard({
	item,
	onPreviewTurn,
}: {
	item: Extract<TimelineItem, { kind: "turn-completed" }>;
	onPreviewTurn: (turnId: string) => Promise<void>;
}) {
	const [previewing, setPreviewing] = useState(false);
	const previewTurn = useCallback(async () => {
		setPreviewing(true);
		try {
			await onPreviewTurn(item.turnId);
		} finally {
			setPreviewing(false);
		}
	}, [item.turnId, onPreviewTurn]);
	const numberFormat = new Intl.NumberFormat("zh-CN");
	return (
		<div className="nb-turn-card completed">
			<span className="nb-turn-complete-icon" aria-hidden>
				<CheckOutlined />
			</span>
			<div className="nb-turn-complete-copy">
				<div className="nb-turn-complete-title">本轮生成完成</div>
				<div className="nb-turn-complete-meta">
					{item.durationMs !== null && (
						<span className="nb-meta-chip">
							<ClockCircleOutlined />
							用时 {formatDuration(item.durationMs)}
						</span>
					)}
					{item.usage !== null && (
						<span className="nb-meta-chip" title="输入 / 输出 Tokens">
							Tokens {numberFormat.format(item.usage.inputTokens)} /{" "}
							{numberFormat.format(item.usage.outputTokens)}
						</span>
					)}
				</div>
			</div>
			<Button
				size="small"
				type="primary"
				ghost
				icon={<EyeOutlined />}
				loading={previewing}
				onClick={() => void previewTurn()}
			>
				预览此轮
			</Button>
		</div>
	);
});

const PreviewCard = memo(function PreviewCard({ live, onOpen }: { live: boolean; onOpen: () => void }) {
	return (
		<div className={`nb-preview-card${live ? " live" : ""}`}>
			<span className="nb-event-icon" aria-hidden>
				<EyeOutlined />
			</span>
			<div className="nb-event-copy">
				<div className="nb-event-title">{live ? "预览已就绪" : "预览已停止"}</div>
				<div className="nb-event-sub">{live ? "应用已可交互，打开查看实时效果" : "点击启动，恢复热预览"}</div>
			</div>
			<Button size="small" type="primary" ghost onClick={onOpen}>
				{live ? "打开预览" : "启动预览"}
			</Button>
		</div>
	);
});

const BuildGateCard = memo(function BuildGateCard({ item }: { item: Extract<TimelineItem, { kind: "build-gate" }> }) {
	const cls = item.status === "passed" ? " succeeded" : item.status === "failed" ? " failed" : "";
	const title =
		item.status === "running"
			? "编译门运行中"
			: item.status === "passed"
				? "编译门已通过"
				: item.status === "repairing"
					? "编译未通过，正在自动修复"
					: "编译门未通过";
	const sub =
		item.status === "running"
			? "正在执行 npm run build"
			: item.status === "passed"
				? "构建产物校验成功"
				: item.status === "repairing"
					? "引擎正在根据报错自动修正代码"
					: "自动修复后仍失败，本轮已终止";
	return (
		<div className={`nb-release-card${cls}`}>
			<span className="nb-event-icon" aria-hidden>
				{item.status === "passed" ? (
					<CheckCircleOutlined />
				) : item.status === "failed" ? (
					<CloseCircleOutlined />
				) : (
					<LoadingOutlined spin />
				)}
			</span>
			<div className="nb-event-copy">
				<div className="nb-event-title">{title}</div>
				<div className="nb-event-sub">{sub}</div>
			</div>
			{item.status === "failed" && item.errorTail !== null && (
				<div className="nb-release-log" style={{ flexBasis: "100%" }}>
					{item.errorTail}
				</div>
			)}
		</div>
	);
});

const ReleaseCard = memo(function ReleaseCard({ item }: { item: Extract<TimelineItem, { kind: "release" }> }) {
	const cls = item.state === "succeeded" ? " succeeded" : item.state === "failed" ? " failed" : "";
	const title =
		item.state === "started"
			? `开始发布${item.version ? ` ${item.version}` : ""}`
			: item.state === "progress"
				? `发布中${item.version ? ` ${item.version}` : ""}`
				: item.state === "succeeded"
					? `发布成功${item.version ? ` ${item.version}` : ""}`
					: `发布失败${item.version ? ` ${item.version}` : ""}`;
	return (
		<div className={`nb-release-card${cls}`}>
			<span className="nb-event-icon" aria-hidden>
				{item.state === "succeeded" ? (
					<CheckCircleOutlined />
				) : item.state === "failed" ? (
					<CloseCircleOutlined />
				) : (
					<RocketOutlined />
				)}
			</span>
			<div className="nb-event-copy">
				<div className="nb-event-title">{title}</div>
				{item.state === "progress" && (
					<div className="nb-event-sub">
						{item.step}
						{item.message ? `：${item.message}` : ""}
					</div>
				)}
				{item.state === "failed" && item.error !== null && <div className="nb-event-sub error">{item.error}</div>}
				{item.state === "succeeded" && item.url && (
					// item.url 为服务端事件负载的根相对 /apps/{slug}，href 与展示文本均经 relUrl 相对化（浏览器按文档 base 解析）。
					// 发布完成 ≠ 容器就绪：直链无法感知部署状态，title 提示用户稍候重试。
					<a
						className="nb-event-link"
						href={relUrl(item.url)}
						target="_blank"
						rel="noreferrer"
						title="若刚完成发布，应用容器可能仍在启动，打不开时请稍候重试"
						onClick={(e) => {
							// 嵌入态：桌面内部打开（物化工作台），拦截外部浏览器
							const m = /\/apps\/([^/"?#]+)/.exec(item.url ?? "");
							if (m !== null && openAppInDesktop(m[1])) e.preventDefault();
						}}
					>
						<LinkOutlined /> {relUrl(item.url)}
					</a>
				)}
			</div>
			{item.state === "started" && <span className="nb-live-dot" aria-hidden />}
		</div>
	);
});

function renderItem(
	item: TimelineItem,
	props: Pick<
		TimelineProps,
		| "conversationId"
		| "lastUserContent"
		| "onOpenFile"
		| "onOpenPreview"
		| "onPreviewTurn"
		| "onRetry"
		| "onRespondInteraction"
		| "previewLive"
		| "turnActive"
	> & { lastKey: string | null },
) {
	switch (item.kind) {
		case "user-message":
			return <UserMessage key={item.key} item={item} conversationId={props.conversationId} />;
		case "assistant-message":
			return <AssistantMessage key={item.key} item={item} />;
		case "reasoning":
			return (
				<div className="nb-msg-row nb-reasoning-row" key={item.key}>
					<ReasoningBlock item={item} />
				</div>
			);
		case "tool":
			return (
				<div className="nb-msg-row" key={item.key}>
					<ToolRow item={item} />
				</div>
			);
		case "files":
			return <FilesBlock key={item.key} item={item} onOpenFile={props.onOpenFile} />;
		case "status":
			// 历史状态行不再转圈：只有"最后一条且本轮仍在跑"才显示旋转 loading。
			return <StatusLine key={item.key} item={item} live={props.turnActive && item.key === props.lastKey} />;
		case "turn-completed":
			return <TurnCompletedCard key={item.key} item={item} onPreviewTurn={props.onPreviewTurn} />;
		case "turn-failed": {
			const retryContent = props.lastUserContent;
			return (
				<div className="nb-turn-card failed" key={item.key}>
					<span className="nb-turn-state-icon" aria-hidden>
						<CloseCircleOutlined />
					</span>
					<span className="nb-turn-error">生成失败：{item.error}</span>
					{retryContent !== null && (
						<Button size="small" danger onClick={() => props.onRetry(retryContent)}>
							重试
						</Button>
					)}
				</div>
			);
		}
		case "turn-cancelled":
			return (
				<div className="nb-turn-card cancelled" key={item.key}>
					<span className="nb-stop-glyph" aria-hidden />
					<span>已取消{item.reason ? `：${item.reason}` : ""}</span>
				</div>
			);
		case "interaction":
			return (
				<div className="nb-msg-row" key={item.key}>
					<InteractionCard item={item} onRespond={props.onRespondInteraction} />
				</div>
			);
		case "preview-ready":
			return <PreviewCard key={item.key} live={props.previewLive} onOpen={props.onOpenPreview} />;
		case "build-gate":
			return <BuildGateCard key={item.key} item={item} />;
		case "release":
			return <ReleaseCard key={item.key} item={item} />;
		default:
			return null;
	}
}

const TYPING_LABEL: Partial<Record<RunState, string>> = {
	queued: "排队等待执行",
	starting: "正在启动生成",
	running: "正在思考与执行",
	preview_ready: "正在收尾",
};

const HERO_SUGGESTIONS = [
	"优化整体视觉风格，让界面更现代",
	"补充移动端适配，手机上也要好用",
	"为应用增加一个数据统计面板",
];

export function Timeline({
	items,
	connection,
	conversationId,
	lastUserContent,
	previewLive,
	turnActive,
	runState,
	onOpenFile,
	onOpenPreview,
	onPreviewTurn,
	onRetry,
	onRespondInteraction,
}: TimelineProps) {
	const scrollRef = useRef<HTMLDivElement>(null);
	const innerRef = useRef<HTMLDivElement>(null);
	const stickRef = useRef(true);
	const smoothRef = useRef(false);
	const rafRef = useRef(0);
	const smoothTimerRef = useRef(0);
	const [stickToBottom, setStickToBottom] = useState(true);

	// 钉底：每次时间线更新后在下一帧统一滚动，避免流式 delta 高频触发同步布局。
	const pin = useCallback(() => {
		const el = scrollRef.current;
		if (el !== null && stickRef.current) el.scrollTop = el.scrollHeight;
	}, []);
	const schedulePin = useCallback(() => {
		cancelAnimationFrame(rafRef.current);
		rafRef.current = requestAnimationFrame(pin);
	}, [pin]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: items is an intentional trigger — re-pin after every timeline update
	useEffect(() => {
		schedulePin();
	}, [items, schedulePin]);

	// 内容自身增高（附图加载完成、折叠展开、代码块着色）也要跟随钉底。
	useEffect(() => {
		const inner = innerRef.current;
		if (inner === null) return;
		const observer = new ResizeObserver(schedulePin);
		observer.observe(inner);
		return () => {
			observer.disconnect();
			cancelAnimationFrame(rafRef.current);
			window.clearTimeout(smoothTimerRef.current);
		};
	}, [schedulePin]);

	// 切换会话：重置钉底状态，新会话从最新消息看起。
	// biome-ignore lint/correctness/useExhaustiveDependencies: conversationId 是刻意触发器——切换会话时重置钉底
	useEffect(() => {
		stickRef.current = true;
		smoothRef.current = false;
		setStickToBottom(true);
	}, [conversationId]);

	const onScroll = useCallback(() => {
		const el = scrollRef.current;
		if (el === null) return;
		const nearBottom = el.scrollHeight - el.scrollTop - el.clientHeight < 64;
		// 平滑回底过程中忽略中途位置，避免按钮闪烁。
		if (smoothRef.current) {
			if (!nearBottom) return;
			smoothRef.current = false;
		}
		stickRef.current = nearBottom;
		setStickToBottom(nearBottom);
	}, []);

	const scrollToBottom = useCallback(() => {
		const el = scrollRef.current;
		if (el === null) return;
		smoothRef.current = true;
		stickRef.current = true;
		setStickToBottom(true);
		el.scrollTo({ top: el.scrollHeight, behavior: "smooth" });
		// 兜底：平滑滚动被节流/冻结（后台标签页等）时强制钉底，保证点击必然回底。
		window.clearTimeout(smoothTimerRef.current);
		smoothTimerRef.current = window.setTimeout(() => {
			smoothRef.current = false;
			pin();
		}, 650);
	}, [pin]);

	const itemProps = {
		conversationId,
		lastUserContent,
		onOpenFile,
		onOpenPreview,
		onPreviewTurn,
		onRetry,
		onRespondInteraction,
		previewLive,
		turnActive,
		lastKey: items[items.length - 1]?.key ?? null,
	};

	// 本轮活跃但尾部还没有流式内容/运行中工具 → 打字指示；waiting_user 时交互卡已在等待，不叠加。
	const last = items[items.length - 1];
	const liveTail =
		last !== undefined &&
		(((last.kind === "assistant-message" || last.kind === "reasoning") && last.streaming) ||
			(last.kind === "tool" && last.state === "running"));
	const showTyping = turnActive && runState !== null && runState !== "waiting_user" && !liveTail;

	// 事件流横幅加宽限期：瞬时断连（容器重启/网络抖动）几秒内自愈时不打扰用户；
	// 重连带 Last-Event-ID 游标，历史事件不会丢。
	const [connBanner, setConnBanner] = useState(false);
	useEffect(() => {
		if (connection === "open" || connection === "closed") {
			setConnBanner(false);
			return;
		}
		const timer = setTimeout(() => setConnBanner(true), 6000);
		return () => clearTimeout(timer);
	}, [connection]);

	return (
		<>
			{connBanner && connection === "connecting" && (
				<Alert
					className="nb-conn-banner"
					type="info"
					showIcon
					banner
					title="正在连接事件流…"
					style={{ padding: "2px 12px" }}
				/>
			)}
			{connBanner && connection === "error" && (
				<Alert
					className="nb-conn-banner"
					type="warning"
					showIcon
					banner
					title="事件流连接中断，正在自动重连（历史事件不会丢失）…"
					style={{ padding: "2px 12px" }}
				/>
			)}
			<div className="nb-timeline" ref={scrollRef} onScroll={onScroll}>
				<div className="nb-timeline-inner" ref={innerRef}>
					{items.length === 0 ? (
						<div className="nb-timeline-hero">
							<span className="nb-hero-mark" aria-hidden>
								<svg viewBox="0 0 24 24" width="20" height="20" fill="currentColor">
									<title>NexBuild</title>
									<path d="M12 2l2.5 7.5L22 12l-7.5 2.5L12 22l-2.5-7.5L2 12l7.5-2.5z" />
								</svg>
							</span>
							<h2 className="nb-hero-title">继续完善这个应用</h2>
							<p className="nb-hero-sub">在下方描述修改需求。生成进度、文件变更和预览状态都会实时显示在这里。</p>
							<div className="nb-hero-chips">
								{HERO_SUGGESTIONS.map((suggestion) => (
									<button
										key={suggestion}
										type="button"
										className="nb-hero-chip"
										onClick={() =>
											window.dispatchEvent(new CustomEvent("nb-composer-append", { detail: suggestion }))
										}
									>
										{suggestion}
									</button>
								))}
							</div>
						</div>
					) : (
						items.map((item) => renderItem(item, itemProps))
					)}
					{showTyping && (
						<div className="nb-msg-row assistant nb-typing-row">
							<BrandAvatar live />
							<div className="nb-msg-body">
								<div className="nb-msg-head">
									<span className="nb-msg-name">NexBuild</span>
								</div>
								<div className="nb-typing" role="status" aria-label={TYPING_LABEL[runState] ?? "正在处理"}>
									<TypingDots />
									<span className="nb-typing-label">{TYPING_LABEL[runState] ?? "正在处理"}</span>
								</div>
							</div>
						</div>
					)}
				</div>
			</div>
			{!stickToBottom && items.length > 0 && (
				<Button
					className="nb-scroll-bottom"
					type="primary"
					shape="round"
					size="small"
					icon={<VerticalAlignBottomOutlined />}
					onClick={scrollToBottom}
					title="回到底部"
					aria-label="查看最新进展"
				>
					最新进展
				</Button>
			)}
		</>
	);
}
