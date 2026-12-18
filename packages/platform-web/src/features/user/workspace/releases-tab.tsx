// 发布 tab：版本列表 + 发布新版本（Modal：version 默认 v{n+1}、notes、visibility 默认项目可见性）
// + building/运行时启动中行 3s 轮询直到终态；行内展示可见性标签与 node 制品运行时徽标（含重启运行时）。
// v3：active 行同时展示部署（Docker 受管容器）状态 —— GET /projects/:id/deployment 的
// observedState/health/drift，漂移或失败红色提示并显示 lastError，online+running 绿色「运行中」，
// 并提供「重启部署」（POST /projects/:id/deployment/actions {action:"restart"}）与 /apps/{slug} 链接。
// active 行：访问链接（/apps/{slug}/ 新窗口）+ 复制；superseded/offline：回滚（Popconfirm）；active：下线。
import {
	CodeOutlined,
	CopyOutlined,
	EyeOutlined,
	LinkOutlined,
	LoadingOutlined,
	ReloadOutlined,
	RocketOutlined,
	RollbackOutlined,
	UploadOutlined,
	WarningOutlined,
} from "@ant-design/icons";
import type { CodeSnapshotDto, DeploymentDto, ProjectDto, ReleaseDto, Visibility } from "@nexbuild/platform-shared";
import {
	Alert,
	App,
	Button,
	Empty,
	Form,
	Input,
	Modal,
	Popconfirm,
	Radio,
	Select,
	Spin,
	Tag,
	Tooltip,
	Upload,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../../../api/client";
import type { ResolvedAppAccess } from "../../../api/resources";
import {
	createRelease,
	getProjectDeployment,
	listCodeSnapshots,
	listReleases,
	offlineRelease,
	projectDeploymentAction,
	resolveAppAccess,
	restartReleaseRuntime,
	restoreCodeSnapshot,
	rollbackRelease,
	updateProject,
	updateProjectVisibility,
} from "../../../api/resources";
import { useAuth } from "../../../app/auth";
import { copyToClipboard } from "../../../lib/clipboard";
import { openAppInDesktop } from "../../../lib/embed-bridge";
import { absoluteUrl, relUrl } from "../../../lib/rel-url";
import {
	artifactKindLabel,
	errorText,
	formatDateTime,
	releaseStatusTag,
	runtimeStateTag,
	visibilityTag,
} from "../util";

export interface ReleasesTabProps {
	project: ProjectDto;
	/** 时间线 release.succeeded/failed 计数；变化时刷新列表。 */
	releaseSignal: number;
	/** "预览此版本"：请求用 release.sourceSnapshotId 启动预览并切到预览页签（工作台提供，启动与提示在 PreviewTab）。 */
	onPreviewSnapshot: (snapshotId: string) => void;
	/** 发布时同步修改项目可见性后回写工作台顶栏。 */
	onProjectChange?: (project: ProjectDto) => void;
}

const POLL_INTERVAL_MS = 3_000;

function sortReleases(releases: ReleaseDto[]): ReleaseDto[] {
	return releases.slice().sort((a, b) => b.releaseSeq - a.releaseSeq);
}

function releaseUrl(release: ReleaseDto, project: ProjectDto): string {
	// release.url 为服务端根相对 /apps/{slug}，与字面量兜底一并经 relUrl 相对化。
	return relUrl(release.url ?? `/apps/${project.slug}/`);
}

/** 部署状态徽标：漂移/失败 → 红色；期望上线且实测运行 → 绿色「运行中」；其余为过渡/未部署态。 */
function deploymentTag(deployment: DeploymentDto): { label: string; color: string; bad: boolean } {
	if (deployment.drift || deployment.observedState === "failed" || deployment.health === "unhealthy") {
		return { label: deployment.drift ? "部署漂移" : "部署异常", color: "error", bad: true };
	}
	if (deployment.desiredState === "online" && deployment.observedState === "running") {
		return { label: "运行中", color: "success", bad: false };
	}
	if (deployment.desiredState === "offline") return { label: "已下线", color: "default", bad: false };
	if (deployment.observedState === "missing") return { label: "未部署", color: "default", bad: false };
	return { label: "部署中", color: "processing", bad: false };
}

const DEPLOYMENT_STATE_LABEL: Record<string, string> = {
	online: "期望上线",
	offline: "期望下线",
	deleted: "期望删除",
	running: "运行中",
	stopped: "已停止",
	missing: "不存在",
	failed: "失败",
	unknown: "未知",
	healthy: "健康",
	unhealthy: "不健康",
	starting: "启动中",
	none: "无健康检查",
};

/** 部署徽标的悬停说明：期望/实测/健康 + 容器/最近协调 + 最近错误。 */
function deploymentTooltip(deployment: DeploymentDto): string {
	const lines = [
		`期望：${DEPLOYMENT_STATE_LABEL[deployment.desiredState] ?? deployment.desiredState} · 实测：${
			DEPLOYMENT_STATE_LABEL[deployment.observedState] ?? deployment.observedState
		} · 健康：${DEPLOYMENT_STATE_LABEL[deployment.health] ?? deployment.health}`,
		deployment.activeReleaseVersion != null ? `版本：${deployment.activeReleaseVersion}` : null,
		// networkAlias 现在就是容器名（runtime 网的 DNS 别名），与上一行重复，不再单列；
		// docker 实际分配的地址在"资源清单"页签里看
		deployment.containerName != null ? `容器：${deployment.containerName}` : null,
		deployment.restartCount > 0 ? `重启次数：${deployment.restartCount}` : null,
		deployment.lastReconciledAt != null ? `最近协调：${formatDateTime(deployment.lastReconciledAt)}` : null,
		deployment.lastError != null && deployment.lastError !== "" ? `最近错误：${deployment.lastError}` : null,
	].filter((line): line is string => line !== null);
	return lines.join("\n");
}

/** node 制品运行时徽标的悬停说明（含失败原因与端口）。 */
function runtimeTooltip(release: ReleaseDto): string {
	const state = runtimeStateTag(release.runtimeState).label;
	const port = release.runtimePort !== null ? ` · 端口 ${release.runtimePort}` : "";
	if (release.runtimeError !== null && release.runtimeError !== "") {
		return `${state}${port}\n${release.runtimeError}`;
	}
	return `${state}${port}`;
}

export function ReleasesTab({ project, releaseSignal, onPreviewSnapshot, onProjectChange }: ReleasesTabProps) {
	const { message } = App.useApp();
	const [releases, setReleases] = useState<ReleaseDto[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [modalOpen, setModalOpen] = useState(false);
	// 下架仅管理员：普通用户不显示下线按钮（服务端同样 403）
	const { user } = useAuth();
	const isAdmin = user?.role === "admin";
	const [creating, setCreating] = useState(false);
	const [restartingId, setRestartingId] = useState<string | null>(null);
	const [deployment, setDeployment] = useState<DeploymentDto | null>(null);
	const [restartingDeployment, setRestartingDeployment] = useState(false);
	// B2：私有应用的访问链接需登录态签发的短时令牌；端点缺失（旧服务端）时回退静态 /apps/{slug}/。
	const [appAccess, setAppAccess] = useState<ResolvedAppAccess | null>(null);
	const [appAccessNonce, setAppAccessNonce] = useState(0);
	const [snapshots, setSnapshots] = useState<CodeSnapshotDto[] | null>(null);
	const [form] = Form.useForm<{
		version: string;
		notes?: string;
		visibility: Visibility;
		snapshotId?: string;
		displayName?: string;
		description?: string;
		logoData?: string;
	}>();

	/**
	 * 部署信息 best-effort：old server 未提供 /projects/:id/deployment（404）时静默忽略，
	 * 发布列表本身不受影响（部署徽标整体不渲染）。
	 */
	const loadDeployment = useCallback(async () => {
		try {
			setDeployment(await getProjectDeployment(project.id));
		} catch (err) {
			if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
				setDeployment(null);
				return;
			}
			setDeployment(null);
		}
	}, [project.id]);

	const load = useCallback(async () => {
		try {
			const [next] = await Promise.all([listReleases(project.id), loadDeployment()]);
			setReleases(sortReleases(next));
			setLoadError(null);
		} catch (err) {
			setLoadError(errorText(err));
		}
		listCodeSnapshots(project.id)
			.then(setSnapshots)
			.catch(() => setSnapshots([]));
	}, [project.id, loadDeployment]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: releaseSignal is an intentional event-driven refresh counter (bumped by timeline release.* events)
	useEffect(() => {
		void load();
	}, [load, releaseSignal]);

	// B2：已有线上版本时预取短时访问链接（一次/项目视图），供「访问/复制链接」直接使用。
	// biome-ignore lint/correctness/useExhaustiveDependencies: appAccessNonce 仅作重新铸取触发器
	useEffect(() => {
		if (project.activeReleaseId == null) {
			setAppAccess(null);
			return;
		}
		let cancelled = false;
		resolveAppAccess(project.id, project.slug)
			.then((value) => {
				if (!cancelled) setAppAccess(value);
			})
			.catch(() => {
				if (!cancelled) setAppAccess(null); // 其它错误不影响发布列表，按静态链接兜底
			});
		return () => {
			cancelled = true;
		};
	}, [project.id, project.slug, project.activeReleaseId, appAccessNonce]);

	// 有构建中 / 运行时启动中的行 → 3s 轮询整表直到全部到达终态。
	const hasPending = (releases ?? []).some(
		(release) =>
			release.state === "building" || (release.artifactKind === "node" && release.runtimeState === "starting"),
	);
	// 部署处于过渡态（期望上线但尚未运行 / 健康检查启动中）时同样轮询，直到状态收敛。
	const deploymentPending =
		deployment !== null &&
		deployment.desiredState !== "deleted" &&
		(deployment.health === "starting" ||
			(deployment.desiredState === "online" && deployment.observedState !== "running"));
	useEffect(() => {
		if (!hasPending && !deploymentPending) return;
		const timer = window.setInterval(() => {
			listReleases(project.id)
				.then((next) => setReleases(sortReleases(next)))
				.catch(() => {});
			void loadDeployment();
		}, POLL_INTERVAL_MS);
		return () => window.clearInterval(timer);
	}, [hasPending, deploymentPending, project.id, loadDeployment]);

	const nextVersion = `v${Math.max(0, ...(releases ?? []).map((release) => release.releaseSeq)) + 1}`;

	const onCreate = useCallback(async () => {
		let values: {
			version: string;
			notes?: string;
			visibility: Visibility;
			snapshotId?: string;
			displayName?: string;
			description?: string;
			logoData?: string;
		};
		try {
			values = await form.validateFields();
		} catch {
			return; // 校验不通过，Modal 保持打开
		}
		setCreating(true);
		try {
			// 发布快照的可见性来自项目（createReleaseRequest 无 visibility 字段）：
			// 选择与当前项目不同时先同步项目可见性，再冻结发布。
			const targetVisibility: Visibility = values.visibility ?? project.visibility;
			if (targetVisibility !== project.visibility) {
				const updated = await updateProjectVisibility(project.id, targetVisibility);
				onProjectChange?.({ ...project, visibility: updated?.visibility ?? targetVisibility });
			}
			const visibilityLabel = visibilityTag(targetVisibility).label;
			// 发布可视化：名称/描述/图标先同步到项目（供技能市场与应用卡片展示）
			const patchBody: { name?: string; description?: string | null; logoData?: string } = {};
			const nameNext = (values.displayName ?? "").trim();
			if (nameNext !== "" && nameNext !== project.name) patchBody.name = nameNext;
			if ((values.description ?? "") !== (project.description ?? "")) {
				patchBody.description = values.description ?? null;
			}
			if (values.logoData) patchBody.logoData = values.logoData;
			if (Object.keys(patchBody).length > 0) {
				await updateProject(project.id, patchBody);
				onProjectChange?.({
					...project,
					name: patchBody.name ?? project.name,
					description: patchBody.description ?? project.description,
				});
			}
			const created = await createRelease(project.id, {
				version: values.version || undefined,
				notes: values.notes || undefined,
				// "live" 是下拉的哨兵值（实时代码）：映射为 null 才能通过服务端 snapshotId 的 uuid 校验。
				snapshotId: values.snapshotId === "live" ? null : values.snapshotId || null,
			});
			setReleases((prev) => sortReleases([...(prev ?? []), created]));
			setModalOpen(false);
			form.resetFields();
			message.success(`已提交发布 ${created.version}（${visibilityLabel}），构建完成后进入管理员审核…`);
		} catch (err) {
			message.error(`发布失败：${errorText(err)}`);
		} finally {
			setCreating(false);
		}
	}, [form, project, message, onProjectChange]);

	const onRollback = useCallback(
		async (release: ReleaseDto) => {
			try {
				await rollbackRelease(release.id);
				message.success(`已回滚到 ${release.version}`);
				await load();
			} catch (err) {
				message.error(`回滚失败：${errorText(err)}`);
			}
		},
		[message, load],
	);

	/** 基于已发布版本二次开发：把该版本冻结的源码快照恢复到工作区（先自动保存当前代码），
	 *  之后用户在对话区描述定制需求，引擎就能在发布版的代码上继续改造。 */
	const onForkFromRelease = useCallback(
		async (release: ReleaseDto, snapshotId: string) => {
			try {
				await restoreCodeSnapshot(project.id, snapshotId);
				message.success(
					`已提交切换：工作区将替换为 ${release.version} 的源码（当前代码会先自动存为快照）；回到对话区描述你的定制需求即可继续开发`,
				);
			} catch (err) {
				message.error(`切换失败：${errorText(err)}`);
			}
		},
		[project.id, message],
	);

	const onOffline = useCallback(
		async (release: ReleaseDto) => {
			try {
				await offlineRelease(release.id);
				message.success(`${release.version} 已下线`);
				await load();
			} catch (err) {
				message.error(`下线失败：${errorText(err)}`);
			}
		},
		[message, load],
	);

	const onRestartRuntime = useCallback(
		async (release: ReleaseDto) => {
			setRestartingId(release.id);
			try {
				await restartReleaseRuntime(release.id);
				message.success(`${release.version} 已请求重启运行时`);
				await load();
			} catch (err) {
				message.error(`重启运行时失败：${errorText(err)}`);
			} finally {
				setRestartingId(null);
			}
		},
		[message, load],
	);

	/** 重启部署（Docker 容器）：POST /projects/:id/deployment/actions {action:"restart"}。 */
	const onRestartDeployment = useCallback(async () => {
		setRestartingDeployment(true);
		try {
			await projectDeploymentAction(project.id, { action: "restart" });
			message.success("已请求重启部署，状态刷新后可查看进度");
			await load();
		} catch (err) {
			message.error(`重启部署失败：${errorText(err)}`);
		} finally {
			setRestartingDeployment(false);
		}
	}, [project.id, message, load]);

	/** 访问链接：优先短时令牌 URL（private 应用必需，resolveAppAccess 已相对化），
	 *  失败/未预取时回退部署 URL / 发布记录里的静态地址（两者均根相对，在此统一 relUrl）。
	 *  返回相对串，供 href 直接使用；复制链接时再经 absoluteUrl 转绝对。 */
	const accessUrlFor = useCallback(
		(release: ReleaseDto, deploymentUrl?: string | null) =>
			appAccess?.url ?? (deploymentUrl != null ? relUrl(deploymentUrl) : releaseUrl(release, project)),
		[appAccess, project],
	);

	const onCopy = useCallback(
		async (release: ReleaseDto) => {
			let access = appAccess;
			if (access === null) {
				try {
					access = await resolveAppAccess(project.id, project.slug);
					setAppAccess(access);
				} catch {
					access = null; // 铸取失败 → 用静态链接，复制仍然可用
				}
			}
			// 复制到剪贴板需可直接粘贴打开的绝对地址：/apps/{slug} 是平台服务端路径（非 hash 路由），
			// absoluteUrl 按文档 base（挂载点）解析，自动带上任意反代前缀。
			const url = absoluteUrl(access?.url ?? releaseUrl(release, project));
			const expiryHint =
				access?.tokenized === true && access.expiresAt !== null
					? `（短时链接，有效期至 ${formatDateTime(access.expiresAt)}）`
					: "";
			// navigator.clipboard 仅在安全上下文存在（HTTP+IP 部署下为 undefined），copyToClipboard
			// 内部已做 execCommand 兜底，两栖环境都能复制成功。
			const copied = await copyToClipboard(url);
			if (copied) message.success(`链接已复制${expiryHint}`);
			else message.warning(`复制失败，请手动复制：${url}`);
		},
		[message, project, appAccess],
	);

	return (
		<div className="nb-tab-pane">
			<div className="nb-preview-toolbar">
				<Button
					type="primary"
					size="small"
					icon={<RocketOutlined />}
					onClick={() => {
						form.setFieldsValue({
							displayName: project.name,
							description: project.description ?? undefined,
							logoData: undefined,
						});
						setModalOpen(true);
					}}
				>
					发布新版本
				</Button>
				<span className="nb-preview-url">
					发布 = 冻结源码 → 构建 → 管理员审核 → 通过后通过 /apps/{project.slug}/ 对外服务
				</span>
				<Button size="small" type="text" icon={<ReloadOutlined />} onClick={() => void load()} />
			</div>
			<div className="nb-releases-pane">
				{releases === null && loadError === null && (
					<div className="nb-pane-placeholder">
						<Spin />
					</div>
				)}
				{loadError !== null && (
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`发布列表加载失败：${loadError}`}>
						<Button icon={<ReloadOutlined />} onClick={() => void load()}>
							重试
						</Button>
					</Empty>
				)}
				{releases !== null && releases.length === 0 && (
					<Empty
						image={Empty.PRESENTED_IMAGE_SIMPLE}
						description="还没有发布版本。应用生成满意后，点击“发布新版本”。"
					/>
				)}
				{(releases ?? []).map((release) => {
					const status = releaseStatusTag(release.state);
					const visibility = visibilityTag(release.visibility);
					const runtime = runtimeStateTag(release.runtimeState);
					const isNode = release.artifactKind === "node";
					// 快照预览：release 冻结的源码快照仍在保留范围内才可预览（超出保留范围则禁用）。
					const sourceSnapshotId = release.sourceSnapshotId;
					const sourceSnapshotAvailable =
						sourceSnapshotId !== null && (snapshots ?? []).some((snap) => snap.id === sourceSnapshotId);
					// 部署按项目唯一：只在该部署对应的（期望激活的）版本行上展示状态徽标。
					const activeDeployment =
						deployment !== null && (deployment.activeReleaseId ?? project.activeReleaseId) === release.id
							? deployment
							: null;
					const deploymentInfo = activeDeployment !== null ? deploymentTag(activeDeployment) : null;
					// B2：私有应用必须走短时令牌链接；否则回退部署 URL / 发布 URL / 静态 /apps/{slug}/。
					const url = accessUrlFor(release, activeDeployment?.url);
					// 发布完成 ≠ 容器就绪：部署未到「期望上线且实测运行」时禁用访问/复制——
					// 此时打开链接只会得到 APP_OFFLINE。部署过渡态的轮询会让按钮就绪后自动点亮。
					// deployment 为 null（旧服务端无端点）或该行无对应部署时保持兜底可用。
					const deploymentReady =
						deployment === null ||
						activeDeployment === null ||
						(deployment.desiredState === "online" && deployment.observedState === "running");
					return (
						<div key={release.id} className={`nb-release-item${release.state === "active" ? " active" : ""}`}>
							<div className="nb-release-item-head">
								<span className="nb-release-version">{release.version}</span>
								{release.sourceSnapshotId != null && (
									<Tag color="purple">
										源码：v
										{(snapshots ?? []).find((snap) => snap.id === release.sourceSnapshotId)?.turnIndex ?? "?"}
									</Tag>
								)}
								<Tag
									color={status.color}
									icon={release.state === "building" ? <LoadingOutlined spin /> : undefined}
								>
									{status.label}
								</Tag>
								<Tag color={visibility.color} variant="filled">
									{visibility.label}
								</Tag>
								{/* 运行时徽标只在进程监管（process 运行时）下有意义：docker 部署模式
									runtimeState 恒为 null（容器由 deployer 托管，状态看部署徽标），
									此时显示「未托管」是误导，不渲染。 */}
								{isNode && release.runtimeState !== null && (
									<Tooltip title={<span style={{ whiteSpace: "pre-line" }}>{runtimeTooltip(release)}</span>}>
										<Tag
											color={runtime.color}
											icon={release.runtimeState === "starting" ? <LoadingOutlined spin /> : undefined}
										>
											{runtime.label}
										</Tag>
									</Tooltip>
								)}
								{activeDeployment !== null && deploymentInfo !== null && (
									<Tooltip
										title={
											<span style={{ whiteSpace: "pre-line" }}>{deploymentTooltip(activeDeployment)}</span>
										}
									>
										<Tag
											color={deploymentInfo.color}
											icon={deploymentInfo.bad ? <WarningOutlined /> : undefined}
										>
											{deploymentInfo.label}
										</Tag>
									</Tooltip>
								)}
								<span className="nb-release-meta">
									#{release.releaseSeq} · {artifactKindLabel(release.artifactKind)} ·{" "}
									{formatDateTime(release.publishedAt ?? release.createdAt)}
								</span>
							</div>
							{release.notes && <div className="nb-release-notes">{release.notes}</div>}
							{release.state === "rejected" && (
								<div className="nb-release-notes">
									驳回原因：
									{release.reviewNote !== null && release.reviewNote !== "" ? release.reviewNote : "未填写"}
									{release.reviewedAt !== null ? `（${formatDateTime(release.reviewedAt)}）` : ""}
								</div>
							)}
							{release.state === "failed" && release.buildLog && (
								<pre className="nb-release-log">{release.buildLog}</pre>
							)}
							{isNode && release.runtimeState === "failed" && release.runtimeError && (
								<pre className="nb-release-log">{release.runtimeError}</pre>
							)}
							{activeDeployment !== null && deploymentInfo?.bad === true && (
								<Alert
									showIcon
									type="error"
									style={{ marginTop: 8 }}
									message={
										activeDeployment.drift
											? "部署与期望状态不一致（漂移），协调器会自动修复；也可立即重启部署。"
											: "部署异常：容器未按期望运行。"
									}
									description={
										activeDeployment.lastError != null && activeDeployment.lastError !== "" ? (
											<pre className="nb-release-log">{activeDeployment.lastError}</pre>
										) : undefined
									}
								/>
							)}
							<div className="nb-release-actions">
								{sourceSnapshotId !== null && (
									<Tooltip
										title={
											sourceSnapshotAvailable
												? "在预览页启动该版本源码快照的预览"
												: "该版本源码快照已超出保留范围（平台仅保留最近 10 份），无法预览"
										}
									>
										<Button
											size="small"
											icon={<EyeOutlined />}
											disabled={!sourceSnapshotAvailable}
											onClick={() => onPreviewSnapshot(sourceSnapshotId)}
										>
											预览
										</Button>
									</Tooltip>
								)}
								{sourceSnapshotId !== null && (
									<Tooltip
										title={
											sourceSnapshotAvailable
												? "把该版本源码恢复到工作区，继续定制开发"
												: "该版本源码快照已超出保留范围（平台仅保留最近 10 份），无法恢复开发"
										}
									>
										<Popconfirm
											title="基于此版本继续开发？"
											description={`工作区将被替换为 ${release.version} 的源码（当前代码会先自动存为快照）；之后回到对话区描述定制需求即可。`}
											okText="切换"
											cancelText="取消"
											onConfirm={() => void onForkFromRelease(release, sourceSnapshotId)}
										>
											<Button size="small" icon={<CodeOutlined />} disabled={!sourceSnapshotAvailable}>
												基于此版本开发
											</Button>
										</Popconfirm>
									</Tooltip>
								)}
								{release.state === "active" && (
									<>
										<Tooltip
											title={
												!deploymentReady
													? "容器正在构建/启动，就绪后即可访问（状态自动刷新）"
													: appAccess?.tokenized === true && appAccess.expiresAt !== null
														? `短时访问链接，有效期至 ${formatDateTime(appAccess.expiresAt)}`
														: "打开已发布应用"
											}
										>
											<Button
												size="small"
												type="primary"
												ghost
												icon={<LinkOutlined />}
												href={url}
												target="_blank"
												disabled={!deploymentReady}
												onClick={(e) => {
													// 嵌入态：桌面内部打开（物化工作台），拦截外部浏览器
													if (openAppInDesktop(project.slug)) e.preventDefault();
												}}
											>
												访问
											</Button>
										</Tooltip>
										{activeDeployment !== null && activeDeployment.desiredState !== "deleted" && (
											<Popconfirm
												title="重启部署？"
												description="重启应用容器（Docker），期间 /apps/{slug} 短暂不可用；数据卷保留。"
												okText="重启"
												cancelText="取消"
												onConfirm={() => void onRestartDeployment()}
											>
												{/* 重启部署对任何实测状态都有效：running→重建；missing/stopped/failed→这正是修复手段
													（后端对缺失容器会走完整重建），不禁用——漂移时它是唯一的手动修复出口。 */}
												<Button size="small" icon={<ReloadOutlined />} loading={restartingDeployment}>
													重启部署
												</Button>
											</Popconfirm>
										)}
										<Tooltip title={!deploymentReady ? "容器就绪后可复制" : "复制应用访问链接"}>
											<Button
												size="small"
												icon={<CopyOutlined />}
												disabled={!deploymentReady}
												onClick={() => void onCopy(release)}
											>
												复制链接
											</Button>
										</Tooltip>
										{appAccess?.tokenized === true && (
											<Tooltip title="重新铸取短时访问链接（旧链接到期后使用）">
												<Button
													size="small"
													type="text"
													icon={<ReloadOutlined />}
													onClick={() => setAppAccessNonce((value) => value + 1)}
												/>
											</Tooltip>
										)}
										{isAdmin && (
											<Popconfirm
												title="下线当前版本？"
												description="下线后 /apps 访问将返回 404，可随时回滚恢复。"
												okText="下线"
												okButtonProps={{ danger: true }}
												cancelText="取消"
												onConfirm={() => void onOffline(release)}
											>
												<Button size="small" danger>
													下线
												</Button>
											</Popconfirm>
										)}
									</>
								)}
								{(release.state === "superseded" || release.state === "offline") && (
									<Popconfirm
										title={`回滚到 ${release.version}？`}
										description="该版本将重新成为线上版本，当前线上版本转为历史版本。"
										okText="回滚"
										cancelText="取消"
										onConfirm={() => void onRollback(release)}
									>
										<Button size="small" icon={<RollbackOutlined />}>
											回滚到此版本
										</Button>
									</Popconfirm>
								)}
								{/* 重启运行时只对 active 版本有意义：下线/被取代的版本没有运行时，
									后端会 409（only the active release has a runtime to restart）。恢复下线版本用回滚。
									docker 部署模式（runtimeState null）没有受管 Node 进程，重启用「重启部署」。 */}
								{isNode && release.state === "active" && release.runtimeState !== null && (
									<Popconfirm
										title="重启运行时？"
										description="将重启该版本的受管 Node 进程，重启期间 /apps 访问会短暂失败。"
										okText="重启"
										cancelText="取消"
										onConfirm={() => void onRestartRuntime(release)}
									>
										<Button
											size="small"
											icon={<ReloadOutlined />}
											loading={restartingId === release.id}
											disabled={release.runtimeState === "starting"}
										>
											重启运行时
										</Button>
									</Popconfirm>
								)}
								{release.state === "building" && <span className="nb-release-meta">构建中，进度见时间线…</span>}
								{release.state === "pending_review" && (
									<span className="nb-release-meta">构建完成，等待管理员审核；通过后自动部署并上架…</span>
								)}
							</div>
						</div>
					);
				})}
			</div>
			<Modal
				title="发布新版本"
				open={modalOpen}
				onOk={() => void onCreate()}
				onCancel={() => setModalOpen(false)}
				okText="发布"
				cancelText="取消"
				confirmLoading={creating}
				destroyOnHidden
			>
				<Form
					form={form}
					layout="vertical"
					initialValues={{ version: nextVersion, visibility: project.visibility }}
					preserve={false}
				>
					<Form.Item
						name="version"
						label="版本号"
						rules={[{ pattern: /^[a-zA-Z0-9._-]+$/, message: "仅支持字母、数字、点、下划线、连字符" }]}
					>
						<Input placeholder={nextVersion} maxLength={32} />
					</Form.Item>
					<Form.Item name="notes" label="发布说明（可选）">
						<Input.TextArea rows={3} maxLength={2000} placeholder="这个版本改了什么？" />
					</Form.Item>
					<Form.Item name="displayName" label="应用名称（技能市场展示）">
						<Input maxLength={64} placeholder={project.name} />
					</Form.Item>
					<Form.Item name="description" label="应用描述（可选）">
						<Input.TextArea rows={2} maxLength={2000} placeholder="一句话介绍这个应用" />
					</Form.Item>
					<Form.Item name="logoData" label="应用图标（可选，png/jpg ≤1MB）">
						<Upload
							accept="image/png,image/jpeg"
							maxCount={1}
							showUploadList={false}
							beforeUpload={(file) => {
								if (file.size > 1024 * 1024) {
									void message.error("图标不能超过 1MB");
									return false;
								}
								const reader = new FileReader();
								reader.onload = () => form.setFieldValue("logoData", String(reader.result ?? ""));
								reader.readAsDataURL(file);
								return false;
							}}
						>
							<Button icon={<UploadOutlined />}>选择图片</Button>
						</Upload>
					</Form.Item>
					<Form.Item name="snapshotId" label="源码版本" initialValue="live">
						<Select
							options={[
								{ value: "live", label: "实时代码（当前工作区）" },
								...(snapshots ?? []).map((snap) => ({
									value: snap.id,
									label: `v${snap.turnIndex} · ${formatDateTime(snap.createdAt)}`,
								})),
							]}
						/>
					</Form.Item>
					<Form.Item name="visibility" label="可见性">
						<Radio.Group>
							<Radio.Button value="private">私有（仅自己可见）</Radio.Button>
							<Radio.Button value="public">公开（出现在应用市场）</Radio.Button>
						</Radio.Group>
					</Form.Item>
				</Form>
				<div className="nb-release-visibility-hint">
					发布快照继承所选可见性：构建完成后需管理员审核，通过后才部署上线；公开应用会出现在应用市场。
				</div>
			</Modal>
		</div>
	);
}
