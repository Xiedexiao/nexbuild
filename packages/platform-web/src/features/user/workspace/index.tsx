// 工作台 /p/:projectId：GET project → 目标会话（?c= 或项目默认会话）→ SSE 订阅（历史重放+增量同一通道）
// → 时间线投影；布局：顶栏（会话切换 / 可见性 / 导出源码）+ 左侧会话信息栏 + 中区时间线&Composer +
// 右侧 Inspector（预览、代码、发布），两侧带折叠按钮。
import {
	ArrowLeftOutlined,
	InfoCircleOutlined,
	MenuFoldOutlined,
	MenuUnfoldOutlined,
	ReloadOutlined,
} from "@ant-design/icons";
import type { CodeSnapshotDto, ConversationDto, ModelOptionDto, ProjectDto } from "@nexbuild/platform-shared";
import { App, Button, Drawer, Result, Segmented, Spin } from "antd";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type PointerEvent as ReactPointerEvent,
	useCallback,
	useEffect,
	useMemo,
	useReducer,
	useRef,
	useState,
	useSyncExternalStore,
} from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import { ApiError } from "../../../api/client";
import {
	cancelTurn,
	getConversation,
	getProject,
	listCodeSnapshots,
	listModels,
	respondInteraction,
	selectModel,
	sendMessage,
} from "../../../api/resources";
import type { SseHandle } from "../../../api/sse";
import { subscribeConversationEvents } from "../../../api/sse";
import type { DocAttachment } from "../../../lib/doc-attachments";
import { isEmbed } from "../../../lib/embed";
import { ThemeToggle } from "../../../theme/theme-toggle";
import { UserMenu } from "../user-menu";
import { errorText } from "../util";
import { Composer, type ComposerImage } from "./composer";
import { ConversationSwitcher } from "./conversations";
import { WorkspaceHeaderActions } from "./header-actions";
import { Inspector, type InspectorTab } from "./inspector";
import {
	type AnyPlatformEvent,
	type ConnectionPhase,
	composerStatusText,
	initialTimelineState,
	timelineReducer,
} from "./projection";
import { SidePanel } from "./side-panel";
import { StageBar } from "./stage-bar";
import { Timeline } from "./timeline";

const INSPECTOR_WIDTH_KEY = "nb-inspector-width";
const INSPECTOR_MIN_WIDTH = 320;
const INSPECTOR_MAX_WIDTH = 1600;
const MAIN_MIN_WIDTH = 320;
const INSPECTOR_MAX_RATIO = 0.85;

function inspectorMaxWidth(containerWidth: number): number {
	const available = Math.max(INSPECTOR_MIN_WIDTH, containerWidth - MAIN_MIN_WIDTH);
	return Math.min(INSPECTOR_MAX_WIDTH, available, containerWidth * INSPECTOR_MAX_RATIO);
}

function useMediaQuery(query: string): boolean {
	const subscribe = useCallback(
		(onChange: () => void) => {
			const media = window.matchMedia(query);
			media.addEventListener("change", onChange);
			return () => media.removeEventListener("change", onChange);
		},
		[query],
	);
	const getSnapshot = useCallback(() => window.matchMedia(query).matches, [query]);
	return useSyncExternalStore(subscribe, getSnapshot, () => false);
}

export function WorkspacePage({ projectId }: { projectId: string }) {
	const { message } = App.useApp();
	const navigate = useNavigate();
	const [searchParams, setSearchParams] = useSearchParams();
	const [project, setProject] = useState<ProjectDto | null>(null);
	const [conversation, setConversation] = useState<ConversationDto | null>(null);
	const [models, setModels] = useState<ModelOptionDto[]>([]);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [reloadNonce, setReloadNonce] = useState(0);
	const [timeline, dispatch] = useReducer(timelineReducer, initialTimelineState);
	const [connection, setConnection] = useState<ConnectionPhase>("connecting");
	const [inspectorTab, setInspectorTab] = useState<InspectorTab>("preview");
	const [inspectorCollapsed, setInspectorCollapsed] = useState(false);
	const [inspectorWidth, setInspectorWidth] = useState<number | null>(() => {
		const saved = Number(window.localStorage.getItem(INSPECTOR_WIDTH_KEY));
		return Number.isFinite(saved) && saved >= INSPECTOR_MIN_WIDTH ? saved : null;
	});
	const [isResizing, setIsResizing] = useState(false);
	const wsBodyRef = useRef<HTMLDivElement | null>(null);
	const [sideCollapsed, setSideCollapsed] = useState(false);
	const [sideDrawerOpen, setSideDrawerOpen] = useState(false);
	const [mobileView, setMobileView] = useState<"conversation" | "inspector">("conversation");
	const compactSide = useMediaQuery("(max-width: 1199px)");
	const stacked = useMediaQuery("(max-width: 899px)");
	const [codeFocus, setCodeFocus] = useState<{ path: string; nonce: number } | null>(null);
	const [previewStartNonce, setPreviewStartNonce] = useState(0);
	// "预览指定快照"请求通道（时间线"预览此轮"/发布页"预览此版本"共用）：nonce 变化触发 PreviewTab 切换版本。
	const [previewSnapshotRequest, setPreviewSnapshotRequest] = useState<{
		snapshotId: string;
		nonce: number;
	} | null>(null);
	const previewSnapshotNonce = useRef(0);
	const focusNonce = useRef(0);
	const inspectorRef = useRef<HTMLElement | null>(null);

	// ?c=<conversationId> 指定当前会话（会话切换器写入，可分享/刷新保持）。
	const requestedConversationId = searchParams.get("c");
	const projectLoaded = project !== null;
	const defaultConversationId = project?.conversationId ?? null;

	// 1) 项目元数据（与会话无关，切换会话不重复拉取）。
	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadNonce 是错误页“重试”的重新拉取触发器，effect 内不读取
	useEffect(() => {
		let cancelled = false;
		setProject(null);
		setLoadError(null);
		setConnection("connecting");
		(async () => {
			try {
				const proj = await getProject(projectId);
				if (cancelled) return;
				setProject(proj);
				// 模型列表 best-effort：失败仅影响选择器可用性。
				listModels()
					.then((list) => {
						if (!cancelled) setModels(list);
					})
					.catch(() => {});
			} catch (err) {
				if (cancelled) return;
				// 404（不存在/已归档/无权限可见）→ 提示并回首页。
				if (err instanceof ApiError && err.status === 404) {
					message.error("项目不存在或已归档");
					navigate("/", { replace: true });
					return;
				}
				setLoadError(errorText(err));
				setConnection("error");
			}
		})();
		return () => {
			cancelled = true;
		};
	}, [projectId, reloadNonce, message, navigate]);

	// 2) 订阅当前会话事件流：切换会话（?c= 变化）即重置时间线并按新会话重放。
	useEffect(() => {
		if (!projectLoaded) return;
		const targetId = requestedConversationId ?? defaultConversationId;
		let cancelled = false;
		let handle: SseHandle | null = null;
		dispatch({ type: "reset" });
		setConversation(null);
		setLoadError(null);
		setConnection("connecting");
		if (targetId === null) {
			setLoadError("该项目还没有关联会话，请返回首页重新创建。");
			return;
		}
		(async () => {
			try {
				const conv = await getConversation(targetId);
				if (cancelled) return;
				setConversation(conv);
				dispatch({ type: "conversation-init", conversation: conv });
				handle = subscribeConversationEvents(conv.id, {
					after: 0,
					onEvent: (event) => {
						if (!cancelled) dispatch({ type: "event", event: event as AnyPlatformEvent });
					},
					onConnectionState: (state) => {
						if (!cancelled) setConnection(state);
					},
					onUnauthorized: () => {
						if (!cancelled) message.error("登录已失效，请重新登录");
					},
				});
			} catch (err) {
				if (cancelled) return;
				if (err instanceof ApiError && err.status === 404) {
					// 会话被归档/删除 → 回到项目默认会话。
					message.warning("该会话不存在或已归档，已切换回默认会话");
					setSearchParams({}, { replace: true });
					return;
				}
				setLoadError(errorText(err));
				setConnection("error");
			}
		})();
		return () => {
			cancelled = true;
			handle?.close();
		};
	}, [projectLoaded, requestedConversationId, defaultConversationId, message, setSearchParams]);

	const handleSwitchConversation = useCallback(
		(conversationId: string) => {
			setSearchParams({ c: conversationId }, { replace: true });
		},
		[setSearchParams],
	);

	// conversation.renamed 只更新 timeline.title；同步回写会话快照，顶栏切换器标题才不会停留在旧名。
	useEffect(() => {
		const title = timeline.title;
		if (title === null) return;
		setConversation((prev) => (prev !== null && prev.title !== title ? { ...prev, title } : prev));
	}, [timeline.title]);

	const handleSend = useCallback(
		(content: string, images: ComposerImage[] = [], docs: DocAttachment[] = []) => {
			const conv = conversation;
			if (conv === null) return;
			const tempKey = `local-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
			// 本地气泡先用 composer 的 objectURL 预览，message.created 确认后改用服务端附图通道。
			dispatch({
				type: "pending-user",
				tempKey,
				content,
				localImages: images.map((image) => image.previewUrl),
				localDocs: docs.map((doc) => doc.fileName),
			});
			sendMessage(
				conv.id,
				content,
				images.map((image) => ({ mimeType: image.mimeType, dataBase64: image.dataBase64 })),
				docs.map((doc) => ({ fileName: doc.fileName, dataBase64: doc.dataBase64 })),
			).catch((err: unknown) => {
				dispatch({ type: "drop-pending", tempKey });
				message.error(`发送失败：${errorText(err)}`);
			});
		},
		[conversation, message],
	);

	const handleStop = useCallback(async () => {
		const turnId = timeline.currentTurnId ?? conversation?.currentTurnId ?? null;
		if (turnId === null) return;
		try {
			await cancelTurn(turnId);
			message.info("已请求停止，等待引擎在安全点中止…");
		} catch (err) {
			message.error(`停止失败：${errorText(err)}`);
		}
	}, [timeline.currentTurnId, conversation, message]);

	const handleRetry = useCallback(
		(content: string) => {
			handleSend(content);
		},
		[handleSend],
	);

	const handleSelectModel = useCallback(
		async (modelId: string) => {
			const conv = conversation;
			if (conv === null) return;
			try {
				await selectModel(conv.id, modelId);
				const next = await getConversation(conv.id);
				setConversation(next);
				const selected = next.pendingModel ?? next.activeModel;
				if (next.pendingModel !== null) message.success(`已选择 ${selected?.displayName ?? modelId}，下一轮生效`);
				else message.success(`模型已切换为 ${selected?.displayName ?? modelId}`);
			} catch (err) {
				message.error(`切换模型失败：${errorText(err)}`);
			}
		},
		[conversation, message],
	);

	// 嵌入适配：默认模型跟随桌面当前选择（跨侧契约 7）
	// 注：嵌入态不做主动模型切换——平台可关闭用户模型选择
	// （model selection is disabled by the platform administrator），
	// 模型归属由 worker 兜底保证（resolveModel 优先 desktop:<工号> 目录）。

	const handleRespondInteraction = useCallback(
		async (interactionId: string, answer: unknown) => {
			try {
				await respondInteraction(interactionId, answer);
				dispatch({ type: "interaction-answered", interactionId, answer });
			} catch (err) {
				message.error(`提交回答失败：${errorText(err)}`);
				throw err;
			}
		},
		[message],
	);

	const handleOpenFile = useCallback((path: string) => {
		focusNonce.current += 1;
		setCodeFocus({ path, nonce: focusNonce.current });
		setInspectorCollapsed(false);
		setInspectorTab("code");
		setMobileView("inspector");
	}, []);

	const handleOpenPreview = useCallback(() => {
		setInspectorCollapsed(false);
		setInspectorTab("preview");
		setMobileView("inspector");
		// 预览行不在 ready（failed/stopped/从未启动）时，"打开预览"同时负责拉起预览。
		setPreviewStartNonce((n) => n + 1);
	}, []);
	const handleOpenCode = useCallback(() => {
		setInspectorCollapsed(false);
		setInspectorTab("code");
		setMobileView("inspector");
	}, []);

	// 分隔条支持鼠标、触控和键盘；宽度 clamp 后持久化。
	const resizeCleanupRef = useRef<(() => void) | null>(null);
	const startInspectorResize = useCallback((event: ReactPointerEvent<HTMLDivElement>) => {
		event.preventDefault();
		setIsResizing(true);
		const move = (pointer: PointerEvent) => {
			const body = wsBodyRef.current;
			if (body === null) return;
			const rect = body.getBoundingClientRect();
			const max = inspectorMaxWidth(rect.width);
			const width = Math.round(Math.min(max, Math.max(INSPECTOR_MIN_WIDTH, rect.right - pointer.clientX)));
			setInspectorWidth(width);
		};
		const finish = () => {
			setIsResizing(false);
			cleanup();
			resizeCleanupRef.current = null;
			setInspectorWidth((width) => {
				if (width !== null) window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(width));
				return width;
			});
		};
		const cleanup = () => {
			window.removeEventListener("pointermove", move);
			window.removeEventListener("pointerup", finish);
			window.removeEventListener("pointercancel", finish);
		};
		resizeCleanupRef.current?.();
		resizeCleanupRef.current = cleanup;
		window.addEventListener("pointermove", move);
		window.addEventListener("pointerup", finish);
		window.addEventListener("pointercancel", finish);
	}, []);
	// 拖拽中途卸载（切走页面）时兜底摘掉全局监听，避免泄漏到下一个会话。
	useEffect(() => () => resizeCleanupRef.current?.(), []);

	const resizeInspectorWithKeyboard = useCallback(
		(event: ReactKeyboardEvent<HTMLDivElement>) => {
			if (event.key !== "ArrowLeft" && event.key !== "ArrowRight") return;
			const body = wsBodyRef.current;
			if (body === null) return;
			event.preventDefault();
			const rect = body.getBoundingClientRect();
			const max = inspectorMaxWidth(rect.width);
			const current = inspectorWidth ?? Math.round(rect.width * 0.4);
			const direction = event.key === "ArrowLeft" ? 1 : -1;
			const step = event.shiftKey ? 48 : 16;
			const next = Math.round(Math.min(max, Math.max(INSPECTOR_MIN_WIDTH, current + direction * step)));
			setInspectorWidth(next);
			window.localStorage.setItem(INSPECTOR_WIDTH_KEY, String(next));
		},
		[inspectorWidth],
	);

	// 顶栏「发布」入口：展开检查器 → 切到发布页签 → 滚动到发布区（对齐 smart-build 顶栏发布按钮）。
	const handleOpenReleases = useCallback(() => {
		setInspectorCollapsed(false);
		setInspectorTab("releases");
		setMobileView("inspector");
		window.requestAnimationFrame(() => {
			inspectorRef.current?.scrollIntoView({ behavior: "smooth", block: "nearest" });
		});
	}, []);

	// 用指定快照启动预览并切到预览页签：实际启动与提示由 PreviewTab 的 switchVersion 负责（同一 nonce 通道）。
	const handlePreviewSnapshot = useCallback((snapshotId: string) => {
		previewSnapshotNonce.current += 1;
		setPreviewSnapshotRequest({ snapshotId, nonce: previewSnapshotNonce.current });
		setInspectorCollapsed(false);
		setInspectorTab("preview");
		setMobileView("inspector");
	}, []);

	// 时间线"预览此轮"：turn.completed 不含 snapshotId 且快照晚于事件落库 → 点击时按 turnId 惰性匹配。
	const handlePreviewTurn = useCallback(
		async (turnId: string) => {
			const pid = project?.id;
			if (pid === undefined) return;
			let snapshots: CodeSnapshotDto[];
			try {
				snapshots = await listCodeSnapshots(pid);
			} catch (err) {
				message.error(`获取代码快照失败：${errorText(err)}`);
				return;
			}
			// 同一 turn 理论上只有一份终态快照；工作区恢复等场景可能多条，取 turnIndex 最新的一条。
			const match = snapshots
				.filter((snap) => snap.turnId === turnId)
				.reduce<CodeSnapshotDto | null>(
					(best, snap) => (best === null || snap.turnIndex > best.turnIndex ? snap : best),
					null,
				);
			if (match === null) {
				message.warning("该轮快照已超出保留范围（平台仅保留最近 10 份代码快照），无法预览");
				return;
			}
			handlePreviewSnapshot(match.id);
		},
		[project, message, handlePreviewSnapshot],
	);

	// worker 预览启动进度（step=preview 的 progress 事件，同 step 原地更新）透传到预览面板，
	// 启动慢时用户能看到具体卡在哪一步（装依赖/拉后端/就绪探测），而不是干等。
	const previewProgress = useMemo(() => {
		const prefix = "preview：";
		for (let i = timeline.items.length - 1; i >= 0; i--) {
			const item = timeline.items[i];
			if (item.kind === "status" && item.text.startsWith(prefix)) {
				return item.text.slice(prefix.length);
			}
		}
		return null;
	}, [timeline.items]);

	if (loadError !== null) {
		return (
			<div className="nb-error-page">
				<Result
					status="warning"
					title="无法加载项目"
					subTitle={loadError}
					extra={[
						<Button key="home" type="primary" onClick={() => navigate("/")}>
							返回首页
						</Button>,
						<Button key="retry" icon={<ReloadOutlined />} onClick={() => setReloadNonce((n) => n + 1)}>
							重试
						</Button>,
					]}
				/>
			</div>
		);
	}

	if (project === null) {
		return (
			<div className="nb-error-page">
				<Spin size="large" />
			</div>
		);
	}

	const projectName = timeline.title ?? project.name;
	const inspectorHidden = stacked ? mobileView !== "inspector" : inspectorCollapsed;
	const mainHidden = stacked && mobileView !== "conversation";
	const sidePanel = (
		<SidePanel
			project={project}
			projectName={projectName}
			runState={timeline.runState}
			turnActive={timeline.turnActive}
			items={timeline.items}
			onOpenPreview={() => {
				setSideDrawerOpen(false);
				handleOpenPreview();
			}}
			onOpenCode={() => {
				setSideDrawerOpen(false);
				handleOpenCode();
			}}
		/>
	);

	return (
		<div className={`nb-workspace${isResizing ? " nb-resizing" : ""}`}>
			<header className="nb-ws-header">
				<div className="nb-ws-header-brand">
					<Button
						className="nb-ws-back"
						type="text"
						icon={<ArrowLeftOutlined />}
						onClick={() => navigate("/")}
						aria-label="返回首页"
						title="返回首页"
					/>
					<span className="nb-logo-dot nb-ws-brand-mark" aria-hidden />
					{compactSide && (
						<Button
							type="text"
							icon={<InfoCircleOutlined />}
							onClick={() => setSideDrawerOpen(true)}
							aria-label="查看项目详情"
							title="项目详情"
						/>
					)}
					<ConversationSwitcher
						projectId={project.id}
						conversation={conversation}
						displayTitle={projectName}
						onSwitch={handleSwitchConversation}
					/>
				</div>
				<div className="nb-ws-header-actions">
					<WorkspaceHeaderActions
						project={project}
						onProjectChange={setProject}
						onOpenReleases={handleOpenReleases}
					/>
					{!isEmbed() && (
						<div className="nb-ws-account">
							<ThemeToggle className="nb-ws-theme-toggle" />
							<UserMenu />
						</div>
					)}
				</div>
			</header>
			<div className="nb-ws-mobile-switch">
				<Segmented
					value={mobileView}
					onChange={(value) => setMobileView(value as "conversation" | "inspector")}
					options={[
						{ value: "conversation", label: "对话" },
						{ value: "inspector", label: "预览与代码" },
					]}
				/>
			</div>
			<div className="nb-ws-body" ref={wsBodyRef}>
				<aside className={`nb-side${compactSide || sideCollapsed ? " collapsed" : ""}`}>{sidePanel}</aside>
				<main
					className={`nb-main${timeline.turnActive ? " generating" : ""}${mainHidden ? " nb-mobile-hidden" : ""}`}
				>
					{!compactSide && !stacked && (
						<button
							type="button"
							className="nb-collapse-handle nb-collapse-left"
							title={sideCollapsed ? "展开项目详情" : "折叠项目详情"}
							aria-label={sideCollapsed ? "展开项目详情" : "折叠项目详情"}
							onClick={() => setSideCollapsed((value) => !value)}
						>
							{sideCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
						</button>
					)}
					{!stacked && (
						<button
							type="button"
							className="nb-collapse-handle nb-collapse-right"
							title={inspectorCollapsed ? "展开检查器" : "折叠检查器"}
							aria-label={inspectorCollapsed ? "展开检查器" : "折叠检查器"}
							onClick={() => setInspectorCollapsed((value) => !value)}
						>
							{inspectorCollapsed ? <MenuUnfoldOutlined /> : <MenuFoldOutlined />}
						</button>
					)}
					<StageBar
						runState={timeline.runState}
						turnActive={timeline.turnActive}
						currentTurnId={timeline.currentTurnId}
						turnStartedAt={timeline.turnStartedAt}
						items={timeline.items}
					/>
					<Timeline
						items={timeline.items}
						connection={connection}
						conversationId={conversation?.id ?? null}
						lastUserContent={timeline.lastUserContent}
						previewLive={timeline.preview?.state === "ready"}
						turnActive={timeline.turnActive}
						runState={timeline.runState}
						onOpenFile={handleOpenFile}
						onOpenPreview={handleOpenPreview}
						onPreviewTurn={handlePreviewTurn}
						onRetry={handleRetry}
						onRespondInteraction={handleRespondInteraction}
					/>
					<Composer
						connection={connection}
						statusText={composerStatusText(timeline)}
						turnActive={timeline.turnActive}
						currentTurnId={timeline.currentTurnId}
						runState={timeline.runState}
						models={models}
						activeModel={conversation?.activeModel ?? null}
						pendingModel={conversation?.pendingModel ?? null}
						onSend={handleSend}
						onStop={handleStop}
						onSelectModel={(modelId) => void handleSelectModel(modelId)}
					/>
				</main>
				{!stacked && !inspectorCollapsed && (
					<div
						className={`nb-resize-handle${isResizing ? " active" : ""}`}
						role="separator"
						tabIndex={0}
						aria-label="调整检查器宽度"
						aria-orientation="vertical"
						aria-valuemin={INSPECTOR_MIN_WIDTH}
						aria-valuemax={INSPECTOR_MAX_WIDTH}
						aria-valuenow={inspectorWidth ?? undefined}
						title="拖动或使用左右方向键调整宽度，双击恢复默认"
						onPointerDown={startInspectorResize}
						onKeyDown={resizeInspectorWithKeyboard}
						onDoubleClick={() => {
							setInspectorWidth(null);
							window.localStorage.removeItem(INSPECTOR_WIDTH_KEY);
						}}
					/>
				)}
				<section
					ref={inspectorRef}
					aria-label="项目检查器"
					className={`nb-inspector${inspectorHidden ? " collapsed" : ""}`}
					style={!stacked && inspectorWidth !== null ? { width: inspectorWidth, flex: "0 0 auto" } : undefined}
				>
					<Inspector
						project={project}
						activeTab={inspectorTab}
						onTabChange={setInspectorTab}
						timelinePreview={timeline.preview}
						fileSignal={timeline.fileSignal}
						previewRestart={timeline.previewRestart}
						releaseSignal={timeline.releaseSignal}
						codeFocus={codeFocus}
						previewStartNonce={previewStartNonce}
						previewProgress={previewProgress}
						previewSnapshot={previewSnapshotRequest}
						onPreviewSnapshot={handlePreviewSnapshot}
						onProjectChange={setProject}
					/>
				</section>
			</div>
			<Drawer
				title="项目详情"
				placement="left"
				width={320}
				open={compactSide && sideDrawerOpen}
				onClose={() => setSideDrawerOpen(false)}
				className="nb-side-drawer"
			>
				{sidePanel}
			</Drawer>
		</div>
	);
}
