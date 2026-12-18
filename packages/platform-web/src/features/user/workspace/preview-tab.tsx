// 预览 tab：启动 → 轮询至 ready → iframe（sandbox + no-referrer）→ 20s 心跳；设备宽度切换与刷新；
// stopped/failed 显示“重新启动”。preview.ready 事件（timelinePreview）与轮询互为补充。
// 含后端（F1/F2）：检测到 backend/ 或预览带 apiPort 时展示“含后端”徽标（/api 由平台反代，无需额外接线）。
// B4：配额占满（429 QUOTA_EXCEEDED）时给出「我的预览」自助入口，可查看并停止自己的历史预览。
import {
	CloudServerOutlined,
	DesktopOutlined,
	EyeOutlined,
	HistoryOutlined,
	LinkOutlined,
	MobileOutlined,
	PoweroffOutlined,
	ReloadOutlined,
	StopOutlined,
	TabletOutlined,
} from "@ant-design/icons";
import type { CodeSnapshotDto, PreviewDto, ProjectDto } from "@nexbuild/platform-shared";
import { Alert, App, Button, Drawer, Empty, Popconfirm, Segmented, Select, Spin, Tag, Tooltip } from "antd";
import { useCallback, useEffect, useRef, useState } from "react";
import { ApiError } from "../../../api/client";
import {
	getPreview,
	heartbeatPreview,
	listCodeSnapshots,
	listReleases,
	listWorkspaceFiles,
	reportPreviewClientErrors,
	restoreCodeSnapshot,
	startPreview,
	stopPreview,
} from "../../../api/resources";
import { openExternal } from "../../../lib/embed-bridge";
import { relUrl } from "../../../lib/rel-url";
import { errorText, formatDateTime } from "../util";
import { PreviewErrorRelay } from "./preview-error-relay";
import { type PreviewCapability, previewCapability, previewPermissionNotice } from "./preview-permissions";
import { PreviewManagerDrawer } from "./previews-drawer";
import type { PreviewRestartState } from "./projection";

export interface PreviewTabProps {
	project: ProjectDto;
	/** 来自时间线的 preview.ready / preview.stopped 投影（含历史重放）。 */
	timelinePreview: { id: string; url: string; state: "ready" | "stopped" } | null;
	/** agent.file.changed 计数：代码落盘后自动刷新 iframe，HMR 断连时也能看到新代码。 */
	fileSignal: number;
	/** 递增时：若预览不在 ready/starting，自动（重）启动预览。 */
	startNonce: number;
	/** worker 预览启动进度（step=preview 的最新 progress 消息）；空则回退默认文案。 */
	previewProgress: string | null;
	/** "预览指定快照"请求（时间线"预览此轮"/发布页"预览此版本"发起）：nonce 变化即切换到该快照版本。 */
	snapshotRequest: { snapshotId: string; nonce: number } | null;
	/** preview.backend.restart 投影（修复项 1）：后端热重启状态条，只归属当前 preview.id。 */
	restart: PreviewRestartState | null;
}

type DeviceKey = "desktop" | "tablet" | "phone";

/** shim postMessage 上报的应用侧错误（t=error/elerr/reject/http；s=stack，u=文件:行列）。 */
interface PreviewErrorReport {
	id: number;
	kind: "error" | "elerr" | "reject" | "http";
	message: string;
	detail: string;
}

const ERROR_KIND_LABEL: Record<PreviewErrorReport["kind"], string> = {
	error: "脚本错误",
	elerr: "资源加载失败",
	reject: "未捕获的 Promise 拒绝",
	http: "接口异常",
};

const MAX_APP_ERRORS = 8;

/** 拼装可粘贴的报错反馈文本（对话区/工单通用）：带类型、消息与堆栈。 */
function formatErrorReport(reports: PreviewErrorReport[]): string {
	return reports
		.map(
			(report, index) =>
				`[错误 ${index + 1}·${ERROR_KIND_LABEL[report.kind]}] ${report.message}${
					report.detail === "" ? "" : `\n${report.detail}`
				}`,
		)
		.join("\n\n");
}

const DEVICE_WIDTH: Record<DeviceKey, string> = { desktop: "100%", tablet: "720px", phone: "390px" };

const HEARTBEAT_INTERVAL_MS = 20_000;
const POLL_INTERVAL_MS = 2_000;

export function PreviewTab({
	project,
	timelinePreview,
	fileSignal,
	startNonce,
	previewProgress,
	snapshotRequest,
	restart,
}: PreviewTabProps) {
	const { message } = App.useApp();
	const [preview, setPreview] = useState<PreviewDto | null>(null);
	const [starting, setStarting] = useState(false);
	const [stopping, setStopping] = useState(false);
	const [device, setDevice] = useState<DeviceKey>("desktop");
	const [frameNonce, setFrameNonce] = useState(0);
	const [backendDir, setBackendDir] = useState(false);
	const [backendRelease, setBackendRelease] = useState(false);
	// B4：配额被占（启动预览 429）时保留服务端文案，并把「我的预览」入口推到最前。
	const [quotaBlocked, setQuotaBlocked] = useState<string | null>(null);
	const [manageOpen, setManageOpen] = useState(false);
	const [snapshots, setSnapshots] = useState<CodeSnapshotDto[] | null>(null);
	const [versionsOpen, setVersionsOpen] = useState(false);
	// starting 可能排在生成任务之后等 worker：给等待加上计时与动态进度，避免"卡死"观感。
	const [startingSince, setStartingSince] = useState<number | null>(null);
	const [nowTick, setNowTick] = useState(0);
	// iframe 注入 shim 上报的应用侧脚本错误（最近 8 条），与后端 lane 状态分开显示；
	// 展示具体错误 + 可复制/填入对话区，方便用户把错误反馈给引擎修复。
	const [appErrors, setAppErrors] = useState<PreviewErrorReport[]>([]);
	const [clientRelay] = useState(() => new PreviewErrorRelay(reportPreviewClientErrors));
	const [logError, setLogError] = useState<string | null>(null);
	// 后端 lane 探测结果：unreachable = api 端口在但进程不可达（502）；"ok" 为常态不显示。
	const [laneState, setLaneState] = useState<"ok" | "unreachable">("ok");
	// 应用实际尝试调用麦克风/摄像头/定位时由 shim 上报：内嵌沙箱与非 HTTPS 下这些能力受限。
	const [capability, setCapability] = useState<PreviewCapability | null>(null);
	const pollTimer = useRef<number | null>(null);
	const frameRef = useRef<HTMLIFrameElement | null>(null);

	useEffect(() => {
		if (preview?.state === "starting") setStartingSince((prev) => prev ?? Date.now());
		else setStartingSince(null);
	}, [preview?.state]);

	useEffect(() => {
		if (startingSince === null) return;
		const timer = window.setInterval(() => setNowTick(Date.now()), 1000);
		return () => window.clearInterval(timer);
	}, [startingSince]);

	// 工作区是否含 backend/（F1 全栈布局）：best-effort，失败静默。
	useEffect(() => {
		let cancelled = false;
		listWorkspaceFiles(project.id)
			.then((files) => {
				if (cancelled) return;
				setBackendDir(files.some((file) => file.dir && file.path.replace(/\/+$/, "") === "backend"));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [project.id]);

	// 线上版本是 node 制品 → 该应用同样“含后端”（F2 受管运行时）。
	useEffect(() => {
		if (project.activeReleaseId === null) {
			setBackendRelease(false);
			return;
		}
		let cancelled = false;
		listReleases(project.id)
			.then((rows) => {
				if (cancelled) return;
				setBackendRelease(rows.some((row) => row.id === project.activeReleaseId && row.artifactKind === "node"));
			})
			.catch(() => {});
		return () => {
			cancelled = true;
		};
	}, [project.id, project.activeReleaseId]);

	const apiPort = preview?.apiPort ?? null;
	const hasBackend = apiPort !== null || backendDir || backendRelease;
	const backendBadge = hasBackend ? (
		<Tooltip
			title={`该应用含后端（backend/）：预览时前端走 /preview/{id}/，接口走 /preview/{id}/api/，由平台反代${apiPort !== null ? ` · 后端端口 ${apiPort}` : ""}`}
		>
			<Tag color="blue" icon={<CloudServerOutlined />}>
				含后端
			</Tag>
		</Tooltip>
	) : null;

	const clearPoll = useCallback(() => {
		if (pollTimer.current !== null) {
			window.clearInterval(pollTimer.current);
			pollTimer.current = null;
		}
	}, []);

	const loadSnapshots = useCallback(() => {
		listCodeSnapshots(project.id)
			.then(setSnapshots)
			.catch(() => setSnapshots([]));
	}, [project.id]);

	useEffect(() => {
		loadSnapshots();
	}, [loadSnapshots]);

	// 时间线给出 previewId（历史重放或实时事件）→ 拉取当前状态。
	useEffect(() => {
		if (timelinePreview === null) return;
		let cancelled = false;
		getPreview(timelinePreview.id)
			.then((dto) => {
				if (!cancelled) setPreview(dto);
			})
			.catch(() => {
				// 后端不可达：退化为时间线携带的 url 信息
				if (!cancelled) {
					setPreview((prev) =>
						prev !== null && prev.id === timelinePreview.id
							? prev
							: {
									id: timelinePreview.id,
									projectId: project.id,
									state: timelinePreview.state,
									url: timelinePreview.url,
									apiPort: null,
									hasBackend: false,
									error: null,
									lastHeartbeatAt: null,
									snapshotId: null,
									smokeStatus: "pending",
									smokeErrors: null,
								},
					);
				}
			});
		return () => {
			cancelled = true;
		};
	}, [timelinePreview, project.id]);

	// preview.ready 事件把 starting 状态直接推进为 ready。
	useEffect(() => {
		if (timelinePreview === null || timelinePreview.state !== "ready") return;
		setPreview((prev) => {
			if (prev !== null && prev.id === timelinePreview.id && prev.state !== "ready") {
				return { ...prev, state: "ready", url: timelinePreview.url || prev.url };
			}
			if (prev === null) {
				return {
					id: timelinePreview.id,
					projectId: project.id,
					state: "ready",
					url: timelinePreview.url,
					apiPort: null,
					hasBackend: false,
					error: null,
					lastHeartbeatAt: null,
					snapshotId: null,
					smokeStatus: "pending",
					smokeErrors: null,
				};
			}
			return prev;
		});
	}, [timelinePreview, project.id]);

	useEffect(() => clearPoll, [clearPoll]);

	// starting → 轮询直到终态。
	useEffect(() => {
		if (preview === null || preview.state !== "starting") return;
		clearPoll();
		pollTimer.current = window.setInterval(() => {
			getPreview(preview.id)
				.then((dto) => {
					setPreview(dto);
					if (dto.state !== "starting") clearPoll();
				})
				.catch(() => {
					// 轮询失败静默，等待下一拍或 preview.ready 事件
				});
		}, POLL_INTERVAL_MS);
		return clearPoll;
	}, [preview, clearPoll]);

	// ready → 20s 心跳保活。
	useEffect(() => {
		if (preview === null || preview.state !== "ready") return;
		const timer = window.setInterval(() => {
			heartbeatPreview(preview.id).catch(() => {});
		}, HEARTBEAT_INTERVAL_MS);
		return () => window.clearInterval(timer);
	}, [preview]);

	// Retired previews still accept reports; preserve the original id across version switches.
	useEffect(() => {
		let active = true;
		const flush = () => {
			void clientRelay
				.flush()
				.then(() => {
					if (active) setLogError(null);
				})
				.catch((error: unknown) => {
					if (active) setLogError(errorText(error));
				});
		};
		const timer = window.setInterval(flush, 4000);
		window.addEventListener("pagehide", flush);
		return () => {
			active = false;
			window.clearInterval(timer);
			window.removeEventListener("pagehide", flush);
			flush();
		};
	}, [clientRelay]);

	// 修复项 2：iframe 内注入 shim（平台预览代理）通过 postMessage 上报诊断；
	// t=error/elerr/reject/http 是应用自身报错，与后端 lane 状态（探测）分开收集展示。
	useEffect(() => {
		let errorSeq = 0;
		function onMessage(event: MessageEvent) {
			// 只接受当前预览 iframe 的消息（排除浏览器扩展或其他窗口伪造的诊断）。
			if (event.source === null || event.source !== frameRef.current?.contentWindow) return;
			const data: unknown = event.data;
			if (typeof data !== "object" || data === null) return;
			const rec = data as { __nbPreview?: unknown; t?: unknown; m?: unknown; s?: unknown; u?: unknown };
			if (rec.__nbPreview !== 1 || typeof rec.t !== "string" || typeof rec.m !== "string") return;
			if (rec.t === "error" || rec.t === "elerr" || rec.t === "reject" || rec.t === "http") {
				const detail = [typeof rec.u === "string" ? rec.u : "", typeof rec.s === "string" ? rec.s : ""]
					.filter((part) => part !== "")
					.join("\n")
					.slice(0, 1500);
				errorSeq += 1;
				const report: PreviewErrorReport = {
					id: errorSeq,
					kind: rec.t,
					message: rec.m.slice(0, 500) || "未知应用错误",
					detail,
				};
				setAppErrors((prev) =>
					prev[0]?.message === report.message ? prev : [report, ...prev].slice(0, MAX_APP_ERRORS),
				);
				const previewId = frameRef.current?.dataset.previewId;
				if (previewId === undefined) return;
				clientRelay.append(previewId, {
					kind: rec.t,
					message: report.message,
					detail: report.detail,
					at: Date.now(),
				});
			} else if (rec.t === "cap") {
				const next = previewCapability(rec.m);
				if (next !== null) setCapability(next);
			}
		}
		window.addEventListener("message", onMessage);
		return () => window.removeEventListener("message", onMessage);
	}, [clientRelay]);

	// 刷新 iframe 或切换预览后，上一帧的诊断与探测结果不再有效（ref 记 key，仅在实际变化时重置）。
	const prevResetKey = useRef("");
	useEffect(() => {
		const key = `${preview?.id ?? ""}:${frameNonce}`;
		if (prevResetKey.current === key) return;
		prevResetKey.current = key;
		setAppErrors([]);
		setLaneState("ok");
		setCapability(null);
	}, [preview?.id, frameNonce]);

	// 后端 lane 探测：/preview/{id}/api/ 同源（nginx 反代）可达性。目标是“后端进程可达”：拿到
	// 任何 HTTP 响应（含 404/405——应用可能没有根路由，由应用自身回答）都证明 api_port 活着、
	// 代理链路走通；仅 fetch reject（超时/断连）或 502/503/504（平台代理因上游不可达而回的
	// 网关错误）判不可达。apiPort===null 的 409 场景直接由行数据推导，无需请求。
	// 重启期间先宽限 4s 再探测；探测恢复后 unreachable 自动清除（“正在自动恢复”轮询即此循环）。
	useEffect(() => {
		if (preview?.state !== "ready" || apiPort === null) return;
		const previewId = preview.id;
		let cancelled = false;
		let intervalTimer: number | null = null;
		let startTimer: number | null = null;
		const probe = async () => {
			try {
				const res = await fetch(relUrl(`/preview/${previewId}/api/`), {
					cache: "no-store",
					signal: AbortSignal.timeout(4000),
				});
				// 404 来自应用本身（无根路由）→ 后端活；502/503/504 来自平台代理（上游死）→ 不可达。
				const gatewayError = res.status === 502 || res.status === 503 || res.status === 504;
				if (!cancelled) setLaneState(gatewayError ? "unreachable" : "ok");
			} catch {
				if (!cancelled) setLaneState("unreachable");
			}
		};
		const begin = () => {
			if (cancelled) return;
			void probe();
			intervalTimer = window.setInterval(() => void probe(), 5000);
		};
		if (restart?.phase === "restarting") {
			startTimer = window.setTimeout(begin, 4000);
		} else {
			begin();
		}
		return () => {
			cancelled = true;
			if (startTimer !== null) window.clearTimeout(startTimer);
			if (intervalTimer !== null) window.clearInterval(intervalTimer);
		};
	}, [preview?.id, preview?.state, apiPort, restart?.phase]);

	// 代码落盘后自动刷新 iframe（去抖等本轮批量改动落定）：HMR 因基础设施重启等断连时也能看到新代码。
	const prevSignal = useRef(fileSignal);
	useEffect(() => {
		if (prevSignal.current === fileSignal) return;
		prevSignal.current = fileSignal;
		if (preview?.state !== "ready") return;
		const timer = window.setTimeout(() => setFrameNonce((n) => n + 1), 1200);
		return () => window.clearTimeout(timer);
	}, [fileSignal, preview?.state]);

	const start = useCallback(async () => {
		setStarting(true);
		try {
			const dto = await startPreview(project.id);
			setPreview(dto);
			setQuotaBlocked(null);
		} catch (err) {
			// B4：配额错误（429 / QUOTA_EXCEEDED）不是失败噪声，而是“需要释放配额”的可操作状态。
			const quota = err instanceof ApiError && (err.status === 429 || err.code === "QUOTA_EXCEEDED");
			if (quota) {
				setQuotaBlocked(errorText(err));
				message.warning("预览配额已满：可在「我的预览」中停止不再使用的预览");
			} else {
				setQuotaBlocked(null);
				message.error(`启动预览失败：${errorText(err)}`);
			}
		} finally {
			setStarting(false);
		}
	}, [project.id, message]);

	// 时间线"打开预览"按钮：nonce 递增且预览不在 ready/starting 时自动（重）启动。
	// starting 守卫：连点两次会在 start 请求在途时发出第二个并发 POST（幂等键不同，服务端不合并）。
	const prevStartNonce = useRef(startNonce);
	// 进页面恢复 ready 后自愈一次：worker 重启可能留下“DB=ready、进程已死”的僵尸预览
	// （心跳只刷时间戳救不了它），幂等 start 会让服务端校验心跳并把僵尸行拉回 starting 重拉进程。
	const revivedRef = useRef<string | null>(null);
	useEffect(() => {
		if (preview === null || preview.state !== "ready") return;
		if (revivedRef.current === preview.id) return;
		revivedRef.current = preview.id;
		void start();
	}, [preview, start]);
	useEffect(() => {
		if (prevStartNonce.current === startNonce) return;
		prevStartNonce.current = startNonce;
		if (starting) return;
		if (preview === null || preview.state === "failed" || preview.state === "stopped") {
			void start();
		}
	}, [startNonce, preview, start, starting]);

	const stop = useCallback(async () => {
		if (preview === null) return;
		setStopping(true);
		try {
			await stopPreview(preview.id);
			setPreview((prev) => (prev !== null ? { ...prev, state: "stopped" } : prev));
			message.info("预览已停止");
		} catch (err) {
			message.error(`停止预览失败：${errorText(err)}`);
		} finally {
			setStopping(false);
		}
	}, [preview, message]);

	// 契约约定预览地址为 /preview/{id}/（同 origin 直接拼路由）；后端未回填 url 时按约定兜底。
	// 服务端 url 与兜底字面量都是根相对地址，经 relUrl 相对化后作为 iframe src，浏览器按文档 base 解析。
	const iframeUrl = preview?.state === "ready" ? relUrl(preview.url ?? `/preview/${preview.id}/`) : null;

	// 版本切换：服务端会 retire 旧预览行并新建指向快照（或活工作区）的行，这里直接用返回值续轮询。
	const switchVersion = useCallback(
		async (snapshotId: string | null) => {
			if (starting) return;
			setStarting(true);
			try {
				const dto = await startPreview(project.id, snapshotId);
				setPreview(dto);
				message.info(
					snapshotId === null
						? "已切回实时工作区预览"
						: `正在启动 v${(snapshots ?? []).find((s) => s.id === snapshotId)?.turnIndex ?? "?"} 的预览（首次需解包与安装依赖，约 1-2 分钟）`,
				);
			} catch (err) {
				message.error(`切换预览版本失败：${errorText(err)}`);
			} finally {
				setStarting(false);
			}
		},
		[project.id, message, snapshots, starting],
	);

	// 时间线"预览此轮"/发布页"预览此版本"：nonce 变化即按快照切换版本（复用 switchVersion 的启动与提示）。
	const prevSnapshotRequestNonce = useRef(0);
	useEffect(() => {
		if (snapshotRequest === null) return;
		if (prevSnapshotRequestNonce.current === snapshotRequest.nonce) return;
		prevSnapshotRequestNonce.current = snapshotRequest.nonce;
		void switchVersion(snapshotRequest.snapshotId);
	}, [snapshotRequest, switchVersion]);

	const restore = useCallback(
		async (snapshotId: string) => {
			try {
				await restoreCodeSnapshot(project.id, snapshotId);
				message.success("恢复任务已入队：工作区将被替换为该版本代码（会先自动保存当前代码）");
				loadSnapshots();
			} catch (err) {
				message.error(`恢复失败：${errorText(err)}`);
			}
		},
		[project.id, message, loadSnapshots],
	);

	// 非安全上下文只在应用实际调用受限能力后提示，避免对不用麦克风的应用常驻横幅。
	const permissionNotice = capability !== null ? previewPermissionNotice(window.isSecureContext, capability) : null;
	const openStandalone = useCallback(() => {
		if (iframeUrl !== null) openExternal(iframeUrl);
	}, [iframeUrl]);

	const activeSnapshot =
		preview?.snapshotId != null ? (snapshots ?? []).find((s) => s.id === preview.snapshotId) : undefined;

	// 修复项 2：后端 lane 状态条文案（工具栏级细条，与应用自身 JS 错误 appError 分开显示）。
	// 优先级：重启中 > 重启失败 > 进程不可达 > 该版本无后端；restart 事件只归属当前 preview。
	let backendNotice: { text: string; color: string; bg: string } | null = null;
	if (hasBackend) {
		const myRestart = restart !== null && restart.previewId === preview?.id ? restart : null;
		if (myRestart?.phase === "restarting") {
			backendNotice = {
				text: "后端代码已更新，正在自动重启…",
				color: "var(--nb-accent-text)",
				bg: "var(--nb-accent-wash)",
			};
		} else if (myRestart?.phase === "failed") {
			backendNotice = {
				text: `后端自动重启失败：${myRestart.error ?? "未知原因"}（将在下次后端代码变更后自动重试）`,
				color: "var(--nb-danger)",
				bg: "var(--nb-danger-wash)",
			};
		} else if (laneState === "unreachable") {
			backendNotice = {
				text: "后端进程不可达，正在自动恢复…（若持续不可用，请刷新预览）",
				color: "var(--nb-warning)",
				bg: "rgba(217, 119, 6, 0.08)",
			};
		} else if (apiPort === null) {
			backendNotice = {
				text: activeSnapshot !== undefined ? "该版本无后端运行（历史版本可能不含后端）" : "该版本无后端运行",
				color: "var(--nb-text-3)",
				bg: "transparent",
			};
		}
	}

	return (
		<div className="nb-tab-pane">
			{quotaBlocked !== null && (
				<div style={{ padding: "8px 12px 0" }}>
					<Alert
						showIcon
						type="warning"
						message="预览配额已满"
						description={quotaBlocked}
						action={
							<Button size="small" type="primary" onClick={() => setManageOpen(true)}>
								管理我的预览
							</Button>
						}
					/>
				</div>
			)}
			{hasBackend && preview?.state !== "ready" && (
				<div className="nb-preview-toolbar">
					{backendBadge}
					<span className="nb-preview-url">检测到 backend/：启动预览会同时拉起后端，接口走 /preview/…/api/</span>
				</div>
			)}
			{preview === null && (
				<div className="nb-pane-placeholder">
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="预览未启动。生成一些代码后，启动实时预览。">
						<Button type="primary" icon={<PoweroffOutlined />} loading={starting} onClick={() => void start()}>
							启动预览
						</Button>
						<Button
							icon={<EyeOutlined />}
							onClick={() => {
								loadSnapshots();
								setVersionsOpen(true);
							}}
						>
							历史版本
						</Button>
						<Button icon={<HistoryOutlined />} onClick={() => setManageOpen(true)}>
							我的预览
						</Button>
					</Empty>
				</div>
			)}
			{preview !== null && preview.state === "starting" && (
				<div className="nb-pane-placeholder">
					<div className="nb-preview-starting">
						<div className="nb-preview-boot" aria-hidden>
							<div className="nb-preview-boot-bar">
								<i />
								<i />
								<i />
							</div>
							<div className="nb-preview-boot-screen">
								<span />
								<span />
								<span />
							</div>
						</div>
						<div className="nb-preview-starting-title">正在启动预览</div>
						<div className="nb-preview-starting-sub">
							{previewProgress ?? "正在分配端口并拉起 dev server…"}
							{startingSince !== null && ` 已等待 ${Math.max(0, Math.round((nowTick - startingSince) / 1000))}s`}
						</div>
						<span className="nb-stage-progress nb-stage-progress-wide" aria-hidden />
						{startingSince !== null && nowTick - startingSince > 150_000 && (
							<Alert
								type="info"
								showIcon
								message="启动时间较长"
								description="预览可能排在生成任务之后等待 worker 资源，可继续等待；确认无生成任务时也可重新启动。"
								style={{ maxWidth: 420 }}
							/>
						)}
					</div>
				</div>
			)}
			{preview !== null && (preview.state === "stopped" || preview.state === "failed") && (
				<div className="nb-pane-placeholder">
					<Empty
						image={Empty.PRESENTED_IMAGE_SIMPLE}
						description={
							preview.state === "failed"
								? `预览启动失败${preview.error ? `：${preview.error}` : ""}`
								: "预览已停止（可能因空闲超时回收）"
						}
					>
						<Button type="primary" icon={<ReloadOutlined />} loading={starting} onClick={() => void start()}>
							重新启动
						</Button>
					</Empty>
				</div>
			)}
			{preview !== null && preview.state === "ready" && (
				<>
					{activeSnapshot !== undefined && (
						<div className="nb-preview-snapshot-banner">
							当前预览：v{activeSnapshot.turnIndex} 快照代码（历史版本）；切回"实时代码"即恢复工作区最新代码
						</div>
					)}
					<div className="nb-preview-toolbar">
						<Segmented
							size="small"
							value={device}
							onChange={(value) => setDevice(value as DeviceKey)}
							options={[
								{ value: "desktop", icon: <DesktopOutlined />, title: "桌面" },
								{ value: "tablet", icon: <TabletOutlined />, title: "平板 720px" },
								{ value: "phone", icon: <MobileOutlined />, title: "手机 390px" },
							]}
						/>
						<Select
							size="small"
							style={{ minWidth: 160, maxWidth: 240 }}
							value={preview.snapshotId ?? "live"}
							loading={starting}
							disabled={starting}
							onChange={(value) => void switchVersion(value === "live" ? null : value)}
							options={[
								{ value: "live", label: "实时代码（当前工作区）" },
								...(preview.snapshotId !== null && !(snapshots ?? []).some((s) => s.id === preview.snapshotId)
									? [
											{
												value: preview.snapshotId,
												label: "历史版本（已超出保留范围）",
											},
										]
									: []),
								...(snapshots ?? []).map((snap) => ({
									value: snap.id,
									label: `v${snap.turnIndex} · ${formatDateTime(snap.createdAt)}`,
								})),
							]}
						/>
						{activeSnapshot !== undefined && <Tag color="purple">版本：v{activeSnapshot.turnIndex}</Tag>}
						<Tooltip title="代码版本（预览历史版本 / 恢复工作区）">
							<Button
								size="small"
								type="text"
								icon={<HistoryOutlined />}
								onClick={() => {
									loadSnapshots();
									setVersionsOpen(true);
								}}
							/>
						</Tooltip>
						{backendBadge}
						<Tooltip title={iframeUrl ?? ""}>
							<span className="nb-preview-url">
								<LinkOutlined /> {iframeUrl}
							</span>
						</Tooltip>
						<Tooltip title="刷新预览">
							<Button
								size="small"
								type="text"
								icon={<ReloadOutlined />}
								onClick={() => setFrameNonce((n) => n + 1)}
							/>
						</Tooltip>
						<Tooltip title="在新窗口打开">
							<Button
								size="small"
								type="text"
								icon={<LinkOutlined />}
								disabled={iframeUrl === null}
								onClick={openStandalone}
							/>
						</Tooltip>
						<Tooltip title="我的预览（配额管理）">
							<Button size="small" type="text" icon={<HistoryOutlined />} onClick={() => setManageOpen(true)} />
						</Tooltip>
						<Tooltip title="停止预览">
							<Button
								size="small"
								type="text"
								danger
								icon={<StopOutlined />}
								loading={stopping}
								onClick={() => void stop()}
							/>
						</Tooltip>
					</div>
					{backendNotice !== null && (
						<div
							className="nb-preview-snapshot-banner"
							style={{ color: backendNotice.color, background: backendNotice.bg }}
						>
							{backendNotice.text}
						</div>
					)}
					{appErrors.length > 0 && (
						<Alert
							type="error"
							showIcon
							closable
							onClose={() => setAppErrors([])}
							message={
								<span>
									{ERROR_KIND_LABEL[appErrors[0]!.kind]}（来自生成应用）：{appErrors[0]!.message}
									{appErrors.length > 1 && <Tag style={{ marginLeft: 8 }}>{`共 ${appErrors.length} 条`}</Tag>}
								</span>
							}
							description={
								<div className="nb-preview-error-detail">
									<pre>{formatErrorReport(appErrors)}</pre>
									{logError !== null && <div role="status">错误日志回传失败，正在重试：{logError}</div>}
									<div className="nb-preview-error-actions">
										<Button
											size="small"
											onClick={() => {
												void navigator.clipboard
													.writeText(formatErrorReport(appErrors))
													.then(() => message.success("错误详情已复制"))
													.catch(() => message.error("复制失败，请手动选择文本"));
											}}
										>
											复制错误详情
										</Button>
										<Button
											size="small"
											type="primary"
											onClick={() => {
												window.dispatchEvent(
													new CustomEvent("nb-composer-append", {
														detail: `预览报错，请修复（预览 ID：${preview.id}；日志：.nb-preview-logs/${preview.id}.log）：\n${formatErrorReport(appErrors)}`,
													}),
												);
												message.success("已填入下方对话区，补充说明后发送即可");
											}}
										>
											填入对话区反馈修复
										</Button>
									</div>
								</div>
							}
						/>
					)}
					{permissionNotice !== null && (
						<div style={{ padding: "8px 12px 0" }}>
							<Alert
								showIcon
								closable
								type={permissionNotice.type}
								message={permissionNotice.title}
								description={permissionNotice.description}
								onClose={() => setCapability(null)}
								action={
									<Button size="small" icon={<LinkOutlined />} onClick={openStandalone}>
										独立打开预览
									</Button>
								}
							/>
						</div>
					)}
					<div className="nb-preview-stage">
						<div className="nb-preview-frame-wrap" style={{ width: DEVICE_WIDTH[device] }}>
							{iframeUrl !== null && (
								<iframe
									key={`${iframeUrl}:${frameNonce}`}
									ref={frameRef}
									data-preview-id={preview.id}
									src={iframeUrl}
									title="应用预览"
									// Opaque sandbox (no allow-same-origin): generated code can never reach the
									// platform origin's localStorage/cookies. Apps that use localStorage still
									// work via the in-memory shim the preview proxy injects into their HTML.
									sandbox="allow-scripts allow-forms allow-modals allow-popups"
									referrerPolicy="no-referrer"
								/>
							)}
						</div>
					</div>
				</>
			)}
			<Drawer
				title="代码版本"
				open={versionsOpen}
				onClose={() => setVersionsOpen(false)}
				width={440}
				destroyOnHidden
			>
				<p style={{ color: "var(--nb-text-3)", fontSize: 12, marginTop: 0 }}>
					每轮生成结束后平台自动保存一份代码快照（保留最近 10
					份）。可预览任意历史版本，或把工作区恢复回去；恢复前会自动保存当前代码为一个新版本。
				</p>
				{snapshots === null && <Spin />}
				{snapshots !== null && snapshots.length === 0 && (
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有代码快照，完成一轮生成后会出现" />
				)}
				{(snapshots ?? []).map((snap) => (
					<div className="nb-snapshot-item" key={snap.id}>
						<div className="nb-snapshot-head">
							<b>v{snap.turnIndex}</b>
							<span>{formatDateTime(snap.createdAt)}</span>
							{preview?.snapshotId === snap.id && <Tag color="purple">预览中</Tag>}
						</div>
						{snap.label !== null && <div className="nb-snapshot-label">{snap.label}</div>}
						<div className="nb-snapshot-actions">
							<Button size="small" onClick={() => void switchVersion(snap.id)}>
								预览该版本
							</Button>
							<Popconfirm
								title="恢复到此版本？"
								description="当前工作区代码会被替换（替换前自动保存为一个新版本），进行中的生成需已停止。"
								okText="恢复"
								cancelText="取消"
								onConfirm={() => void restore(snap.id)}
							>
								<Button size="small" danger>
									恢复到此版本
								</Button>
							</Popconfirm>
						</div>
					</div>
				))}
			</Drawer>
			<PreviewManagerDrawer
				open={manageOpen}
				onClose={() => setManageOpen(false)}
				currentPreviewId={preview?.id ?? null}
				onStopped={(previewId) => {
					if (preview?.id === previewId) {
						setPreview((prev) => (prev !== null ? { ...prev, state: "stopped" } : prev));
					}
					setQuotaBlocked(null);
				}}
			/>
		</div>
	);
}
