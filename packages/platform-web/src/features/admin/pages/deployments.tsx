// 发布与运行：GET /admin/deployments 服务端分页列表（应用/版本/期望·实测状态/健康/容器/镜像摘要/
// 网络·IP/重启次数/最近协调/漂移），筛选期望·实测·健康·漂移·项目搜索，行内动作走
// POST /admin/deployments/:id/actions（上线/下线/重启/重部署/回滚选版本/删除+可选删卷）。
// 动作成功后刷新表格并打开右侧抽屉的「操作记录」页签；抽屉负责资源清单/日志/操作时间线。
import {
	DeleteOutlined,
	InfoCircleOutlined,
	ReloadOutlined,
	RocketOutlined,
	RollbackOutlined,
	SearchOutlined,
	ThunderboltOutlined,
	WarningOutlined,
} from "@ant-design/icons";
import type { DeploymentDto, ReleaseDto } from "@nexbuild/platform-shared";
import { DEPLOYMENT_DESIRED_STATES, DEPLOYMENT_OBSERVED_STATES } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import {
	Alert,
	App,
	Button,
	Card,
	Checkbox,
	Input,
	Modal,
	Popconfirm,
	Select,
	Space,
	Switch,
	Table,
	Tag,
	Tooltip,
	Typography,
} from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useSearchParams } from "react-router-dom";
import { resolveAppAccess } from "../../../api/resources";
import { openExternal } from "../../../lib/embed-bridge";
import { absoluteUrl } from "../../../lib/rel-url";
import type { DeploymentActionInput, DeploymentHealth, Page } from "../api";
import { deploymentAction, fetchAdminDeployments, fetchDeploymentReleaseOptions } from "../api";
import {
	ACTION_META,
	DESIRED_STATE_META,
	driftDetail,
	HEALTH_META,
	OBSERVED_STATE_META,
	RELEASE_STATE_LABEL,
	shortDigest,
} from "../deployment-meta";
import { formatDateTime, isNotFoundError, MONO_STYLE, serverPagination, useReportError } from "../shared";
import type { DeploymentDrawerTab } from "./deployment-drawer";
import { DeploymentDrawer } from "./deployment-drawer";

const AUTO_REFRESH_INTERVAL_MS = 10_000;

type DriftFilter = "all" | "drift" | "ok";

/** 单个动作的可用性 + 不可用原因（禁用时以 title 提示，避免必然失败的请求）。 */
function actionAvailability(row: DeploymentDto): Record<string, { disabled: boolean; reason?: string }> {
	const hasRelease = row.activeReleaseId != null;
	const isDeleted = row.desiredState === "deleted";
	return {
		deploy: {
			disabled: !hasRelease || isDeleted || (row.desiredState === "online" && row.observedState === "running"),
			reason: !hasRelease
				? "该项目还没有线上版本，先在用户端发布一个版本"
				: isDeleted
					? "部署已删除，请先在用户端重新发布"
					: undefined,
		},
		stop: {
			disabled: isDeleted || (row.desiredState === "offline" && row.observedState !== "running"),
			reason: isDeleted ? "部署已删除" : undefined,
		},
		restart: {
			disabled: row.observedState !== "running",
			reason: row.observedState !== "running" ? "容器未运行，无法重启（可先上线或重部署）" : undefined,
		},
		redeploy: {
			disabled: !hasRelease || isDeleted,
			reason: !hasRelease ? "该项目还没有线上版本" : isDeleted ? "部署已删除" : undefined,
		},
		rollback: { disabled: isDeleted, reason: isDeleted ? "部署已删除" : undefined },
		remove: { disabled: isDeleted, reason: isDeleted ? "部署已删除" : undefined },
	};
}

export default function DeploymentsPage() {
	const { message } = App.useApp();
	const report = useReportError();

	const [page, setPage] = useState<Page<DeploymentDto>>({ items: [], total: null });
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [limit, setLimit] = useState(20);
	const [offset, setOffset] = useState(0);
	const [reloadKey, setReloadKey] = useState(0);
	const [autoRefresh, setAutoRefresh] = useState(true);

	const [desiredFilter, setDesiredFilter] = useState<DeploymentDto["desiredState"] | undefined>();
	const [observedFilter, setObservedFilter] = useState<DeploymentDto["observedState"] | undefined>();
	const [healthFilter, setHealthFilter] = useState<DeploymentHealth | undefined>();
	const [driftFilter, setDriftFilter] = useState<DriftFilter>("all");
	// ?q= 深链初始搜索词：hash 路由下 query 在 location.hash 内，故用 react-router 的
	// useSearchParams（读 hash location），而非 window.location.search（hash 路由下为空）。
	const [searchParams] = useSearchParams();
	const [searchInput, setSearchInput] = useState(() => searchParams.get("q") ?? "");
	const [search, setSearch] = useState(() => searchParams.get("q") ?? "");

	const [acting, setActing] = useState<{ id: string; action: string } | null>(null);
	const [openingId, setOpeningId] = useState<string | null>(null);
	const [purgeChecked, setPurgeChecked] = useState(false);
	const [drawerRow, setDrawerRow] = useState<DeploymentDto | null>(null);
	const [drawerTab, setDrawerTab] = useState<DeploymentDrawerTab>("resources");
	const [drawerNonce, setDrawerNonce] = useState(0);

	const [rollbackRow, setRollbackRow] = useState<DeploymentDto | null>(null);
	const [rollbackReleases, setRollbackReleases] = useState<ReleaseDto[] | null>(null);
	const [rollbackReleasesError, setRollbackReleasesError] = useState<string | null>(null);
	const [rollbackLoading, setRollbackLoading] = useState(false);
	const [rollbackReleaseId, setRollbackReleaseId] = useState<string | undefined>();
	const [rollingBack, setRollingBack] = useState(false);

	const reload = useCallback(() => setReloadKey((key) => key + 1), []);

	const load = useCallback(
		async (silent: boolean) => {
			if (!silent) setLoading(true);
			try {
				const result = await fetchAdminDeployments({
					limit,
					offset,
					desiredState: desiredFilter,
					observedState: observedFilter,
					health: healthFilter,
					drift: driftFilter === "all" ? undefined : driftFilter === "drift",
					search: search || undefined,
				});
				setPage(result);
				setLoadError(null);
			} catch (err) {
				// 后端未部署 v3 端点（404）时按空列表 + 说明呈现，不弹全局错误。
				if (isNotFoundError(err)) {
					setPage({ items: [], total: null });
					setLoadError("服务端未提供 /admin/deployments（404）：部署管理端点可能尚未部署（旧构建）。");
					return;
				}
				setPage({ items: [], total: null });
				setLoadError(report(err));
			} finally {
				if (!silent) setLoading(false);
			}
		},
		[limit, offset, desiredFilter, observedFilter, healthFilter, driftFilter, search, report],
	);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 仅作手动/动作后刷新触发器，不在 effect 体内读取
	useEffect(() => {
		void load(false);
	}, [load, reloadKey]);

	useEffect(() => {
		if (!autoRefresh) return;
		const timer = window.setInterval(() => void load(true), AUTO_REFRESH_INTERVAL_MS);
		return () => window.clearInterval(timer);
	}, [autoRefresh, load]);

	// 服务端筛选参数是 best-effort（v3 查询参数未进冻结契约）：再对已加载页做一次本地过滤兜底。
	const items = useMemo(() => {
		const keyword = search.trim().toLowerCase();
		return page.items.filter((row) => {
			if (desiredFilter != null && row.desiredState !== desiredFilter) return false;
			if (observedFilter != null && row.observedState !== observedFilter) return false;
			if (healthFilter != null && row.health !== healthFilter) return false;
			if (driftFilter === "drift" && !row.drift) return false;
			if (driftFilter === "ok" && row.drift) return false;
			if (keyword !== "") {
				const haystack = `${row.projectName ?? ""} ${row.projectSlug ?? ""}`.toLowerCase();
				if (!haystack.includes(keyword)) return false;
			}
			return true;
		});
	}, [page.items, desiredFilter, observedFilter, healthFilter, driftFilter, search]);

	const runAction = useCallback(
		async (
			row: DeploymentDto,
			action: DeploymentActionInput["action"],
			extra?: Omit<DeploymentActionInput, "action">,
		) => {
			setActing({ id: row.id, action });
			try {
				await deploymentAction(row.id, { action, ...extra });
				message.success(`已提交「${ACTION_META[action]?.label ?? action}」，操作记录见右侧抽屉`);
				reload();
				setDrawerRow(row);
				setDrawerTab("operations");
				setDrawerNonce((nonce) => nonce + 1);
			} catch (err) {
				report(err);
			} finally {
				setActing(null);
			}
		},
		[message, reload, report],
	);

	/**
	 * B2：列表里的 /apps/{slug} 链接对 private 应用无效，改为点击时铸短时令牌再打开
	 * （端点缺失时 resolveAppAccess 回退静态链接）。
	 */
	const openApp = useCallback(
		async (row: DeploymentDto) => {
			if (row.projectSlug == null) return;
			setOpeningId(row.id);
			try {
				const access = await resolveAppAccess(row.projectId, row.projectSlug);
				openExternal(access.url);
				if (access.tokenized && access.expiresAt != null) {
					message.info(`短时访问链接，有效期至 ${formatDateTime(access.expiresAt)}`);
				}
			} catch (err) {
				report(err);
			} finally {
				setOpeningId(null);
			}
		},
		[message, report],
	);

	const openDrawer = useCallback((row: DeploymentDto, tab: DeploymentDrawerTab) => {
		setDrawerRow(row);
		setDrawerTab(tab);
		setDrawerNonce((nonce) => nonce + 1);
	}, []);

	// 回滚弹窗打开时拉该项目的 releases（版本选择）；服务端忽略 project_id 时按 projectId 兜底过滤。
	useEffect(() => {
		if (rollbackRow === null) return;
		let cancelled = false;
		setRollbackReleases(null);
		setRollbackReleasesError(null);
		setRollbackReleaseId(undefined);
		setRollbackLoading(true);
		fetchDeploymentReleaseOptions(rollbackRow.projectId)
			.then((releases) => {
				if (cancelled) return;
				setRollbackReleases(releases);
				// 默认选中第一个非当前期望版本的历史版本，避免默认“回滚”到正在运行的版本。
				const target = releases.find((release) => release.id !== rollbackRow.activeReleaseId);
				setRollbackReleaseId(target?.id);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setRollbackReleases([]);
				setRollbackReleasesError(
					isNotFoundError(err) ? "版本列表接口不可用（404），无法选择历史版本。" : report(err),
				);
			})
			.finally(() => {
				if (!cancelled) setRollbackLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [rollbackRow, report]);

	const onRollbackConfirm = useCallback(async () => {
		if (rollbackRow === null) return;
		const target = (rollbackReleases ?? []).find((release) => release.id === rollbackReleaseId);
		if (target === undefined) {
			message.warning("请选择要上线的版本");
			return;
		}
		setRollingBack(true);
		try {
			await deploymentAction(rollbackRow.id, { action: "deploy", releaseId: target.id });
			message.success(`已提交回滚到 ${target.version}，操作记录见右侧抽屉`);
			reload();
			setDrawerRow(rollbackRow);
			setDrawerTab("operations");
			setDrawerNonce((nonce) => nonce + 1);
			setRollbackRow(null);
		} catch (err) {
			report(err);
		} finally {
			setRollingBack(false);
		}
	}, [rollbackRow, rollbackReleases, rollbackReleaseId, message, reload, report]);

	const columns: TableColumnsType<DeploymentDto> = [
		{
			title: "应用",
			key: "project",
			width: 220,
			fixed: "left",
			render: (_, row) => (
				<Space direction="vertical" size={0}>
					<Typography.Text strong>{row.projectName ?? "—"}</Typography.Text>
					{row.projectSlug ? (
						<Button
							type="link"
							size="small"
							style={{ padding: 0, height: "auto" }}
							loading={openingId === row.id}
							onClick={() => void openApp(row)}
						>
							<Typography.Text style={{ fontSize: 12 }}>/{row.projectSlug}</Typography.Text>
						</Button>
					) : null}
					{row.projectSlug ? (
						<Tooltip title="稳定公网地址：首次发布时确定（slug 不变），不随上线/下线/回滚/重部署改变">
							<Typography.Text
								copyable={{
									// 复制完整公网 URL：/apps/{slug} 是平台服务端路径，absoluteUrl 按文档 base（挂载点）
									// 解析，自动带上任意反代前缀。
									text: absoluteUrl(`/apps/${row.projectSlug}`),
								}}
								style={{ fontSize: 11, color: "var(--nb-text-3)" }}
							>
								/apps/{row.projectSlug}
							</Typography.Text>
						</Tooltip>
					) : null}
				</Space>
			),
		},
		{
			title: "版本",
			key: "version",
			width: 130,
			render: (_, row) => (
				<Space direction="vertical" size={0}>
					<Typography.Text>{row.activeReleaseVersion ?? "—"}</Typography.Text>
					{row.observedReleaseVersion != null && row.observedReleaseVersion !== row.activeReleaseVersion ? (
						<Tooltip title="容器实测运行的版本与期望版本不一致">
							<Typography.Text type="warning" style={{ fontSize: 12 }}>
								实测 {row.observedReleaseVersion}
							</Typography.Text>
						</Tooltip>
					) : null}
				</Space>
			),
		},
		{
			title: "期望状态",
			dataIndex: "desiredState",
			width: 110,
			render: (state: DeploymentDto["desiredState"]) => {
				const meta = DESIRED_STATE_META[state];
				return (
					<Tooltip title={meta?.hint}>
						<Tag color={meta?.color ?? "default"}>{meta?.label ?? state}</Tag>
					</Tooltip>
				);
			},
		},
		{
			title: "实测状态",
			dataIndex: "observedState",
			width: 110,
			render: (state: DeploymentDto["observedState"]) => {
				const meta = OBSERVED_STATE_META[state];
				return (
					<Tooltip title={meta?.hint}>
						<Tag color={meta?.color ?? "default"}>{meta?.label ?? state}</Tag>
					</Tooltip>
				);
			},
		},
		{
			title: "健康",
			dataIndex: "health",
			width: 100,
			render: (health: DeploymentHealth) => {
				const meta = HEALTH_META[health];
				return (
					<Tooltip title={meta?.hint}>
						<Tag color={meta?.color ?? "default"}>{meta?.label ?? health}</Tag>
					</Tooltip>
				);
			},
		},
		{
			title: "容器名",
			dataIndex: "containerName",
			width: 200,
			ellipsis: true,
			render: (value: string | null) =>
				value ? (
					<Typography.Text style={MONO_STYLE} copyable={{ text: value }}>
						{value}
					</Typography.Text>
				) : (
					"—"
				),
		},
		{
			title: "镜像摘要",
			dataIndex: "imageDigest",
			width: 150,
			render: (digest: string | null) => {
				const short = shortDigest(digest);
				if (short == null || digest == null) return "—";
				return (
					<Tooltip title={digest}>
						<Typography.Text style={MONO_STYLE} copyable={{ text: digest }}>
							{short}
						</Typography.Text>
					</Tooltip>
				);
			},
		},
		{
			title: "网络 / IP",
			key: "network",
			width: 190,
			render: (_, row) => (
				<Space direction="vertical" size={0}>
					<Typography.Text style={MONO_STYLE}>{row.networkName ?? "—"}</Typography.Text>
					{row.networkAlias ? (
						<Typography.Text type="secondary" style={MONO_STYLE}>
							{row.networkAlias}
						</Typography.Text>
					) : null}
				</Space>
			),
		},
		{
			title: "重启次数",
			dataIndex: "restartCount",
			width: 100,
			render: (value: number) => <Typography.Text type={value > 0 ? "warning" : undefined}>{value}</Typography.Text>,
		},
		{
			title: "使用情况",
			key: "usage",
			width: 160,
			render: (_, row) =>
				row.usage == null ? (
					<Tooltip title="应用自统计上线以来还没有被访问过">
						<Typography.Text type="secondary">暂无访问</Typography.Text>
					</Tooltip>
				) : (
					<Space direction="vertical" size={0}>
						<Typography.Text>
							今日 {row.usage.requestsToday} / 累计 {row.usage.requestsTotal}
						</Typography.Text>
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							5xx {row.usage.errorsToday}/{row.usage.requestsToday || 0} · 均{" "}
							{row.usage.avgLatencyMsToday ?? "—"}ms
						</Typography.Text>
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							最近 {formatDateTime(row.usage.lastRequestAt)}
						</Typography.Text>
					</Space>
				),
		},
		{
			title: "最近协调",
			dataIndex: "lastReconciledAt",
			width: 170,
			render: formatDateTime,
		},
		{
			title: "漂移",
			dataIndex: "drift",
			width: 110,
			render: (drift: boolean, row) =>
				drift ? (
					<Tooltip title={`${driftDetail(row)}；协调器 30s 内会自动修复`}>
						<Tag color="error" icon={<WarningOutlined />}>
							漂移
						</Tag>
					</Tooltip>
				) : (
					<Tooltip title={driftDetail(row)}>
						<Tag color="success">一致</Tag>
					</Tooltip>
				),
		},
		{
			title: "操作",
			key: "actions",
			width: 340,
			fixed: "right",
			render: (_, row) => {
				const availability = actionAvailability(row);
				const isActing = acting?.id === row.id;
				return (
					<Space size={0} wrap>
						<Button
							type="link"
							size="small"
							icon={<InfoCircleOutlined />}
							onClick={() => openDrawer(row, "resources")}
						>
							详情
						</Button>
						<Tooltip title={availability.deploy.reason}>
							<Button
								type="link"
								size="small"
								icon={<RocketOutlined />}
								disabled={availability.deploy.disabled}
								loading={isActing && acting?.action === "deploy"}
								onClick={() => void runAction(row, "deploy")}
							>
								上线
							</Button>
						</Tooltip>
						<Popconfirm
							title="下线该部署？"
							description="容器将停止，/apps/{slug} 返回 503；数据卷保留，可随时重新上线。"
							okText="下线"
							cancelText="取消"
							okButtonProps={{ danger: true }}
							disabled={availability.stop.disabled}
							onConfirm={() => void runAction(row, "stop")}
						>
							<Button
								type="link"
								size="small"
								danger
								disabled={availability.stop.disabled}
								title={availability.stop.reason}
								loading={isActing && acting?.action === "stop"}
							>
								下线
							</Button>
						</Popconfirm>
						<Popconfirm
							title="重启容器？"
							description="期间 /apps/{slug} 短暂不可用；重启次数会 +1。"
							okText="重启"
							cancelText="取消"
							disabled={availability.restart.disabled}
							onConfirm={() => void runAction(row, "restart")}
						>
							<Button
								type="link"
								size="small"
								icon={<ReloadOutlined />}
								disabled={availability.restart.disabled}
								title={availability.restart.reason}
								loading={isActing && acting?.action === "restart"}
							>
								重启
							</Button>
						</Popconfirm>
						<Popconfirm
							title="重部署（同镜像重建容器）？"
							description="停止并移除现有容器后按当前镜像重建，期间服务短暂不可用。"
							okText="重部署"
							cancelText="取消"
							disabled={availability.redeploy.disabled}
							onConfirm={() => void runAction(row, "redeploy")}
						>
							<Button
								type="link"
								size="small"
								icon={<ThunderboltOutlined />}
								disabled={availability.redeploy.disabled}
								title={availability.redeploy.reason}
								loading={isActing && acting?.action === "redeploy"}
							>
								重部署
							</Button>
						</Popconfirm>
						<Button
							type="link"
							size="small"
							icon={<RollbackOutlined />}
							disabled={availability.rollback.disabled}
							title={availability.rollback.reason}
							onClick={() => setRollbackRow(row)}
						>
							回滚
						</Button>
						<Popconfirm
							title="删除该部署？"
							description={
								<Space direction="vertical" size={4}>
									<span>容器将被移除；应用数据卷默认保留。</span>
									<Checkbox checked={purgeChecked} onChange={(event) => setPurgeChecked(event.target.checked)}>
										同时删除数据卷（数据不可恢复）
									</Checkbox>
								</Space>
							}
							okText={purgeChecked ? "删除并删卷" : "删除"}
							cancelText="取消"
							okButtonProps={{ danger: true }}
							disabled={availability.remove.disabled}
							onOpenChange={(open) => {
								if (open) setPurgeChecked(false);
							}}
							onConfirm={() => void runAction(row, "remove", { purgeVolume: purgeChecked })}
						>
							<Button
								type="link"
								size="small"
								danger
								icon={<DeleteOutlined />}
								disabled={availability.remove.disabled}
								title={availability.remove.reason}
								loading={isActing && acting?.action === "remove"}
							>
								删除
							</Button>
						</Popconfirm>
					</Space>
				);
			},
		},
	];

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Card size="small">
				<Space wrap>
					<Select<DeploymentDto["desiredState"] | "all">
						value={desiredFilter ?? "all"}
						style={{ width: 150 }}
						onChange={(value) => {
							setDesiredFilter(value === "all" ? undefined : value);
							setOffset(0);
						}}
						options={[
							{ value: "all" as const, label: "全部期望状态" },
							...DEPLOYMENT_DESIRED_STATES.map((state) => ({
								value: state,
								label: DESIRED_STATE_META[state].label,
							})),
						]}
					/>
					<Select<DeploymentDto["observedState"] | "all">
						value={observedFilter ?? "all"}
						style={{ width: 150 }}
						onChange={(value) => {
							setObservedFilter(value === "all" ? undefined : value);
							setOffset(0);
						}}
						options={[
							{ value: "all" as const, label: "全部实测状态" },
							...DEPLOYMENT_OBSERVED_STATES.map((state) => ({
								value: state,
								label: OBSERVED_STATE_META[state].label,
							})),
						]}
					/>
					<Select<DeploymentHealth | "all">
						value={healthFilter ?? "all"}
						style={{ width: 130 }}
						onChange={(value) => {
							setHealthFilter(value === "all" ? undefined : value);
							setOffset(0);
						}}
						options={[
							{ value: "all" as const, label: "全部健康度" },
							...Object.entries(HEALTH_META).map(([value, meta]) => ({
								value: value as DeploymentHealth,
								label: meta.label,
							})),
						]}
					/>
					<Select<DriftFilter>
						value={driftFilter}
						style={{ width: 130 }}
						onChange={(value) => {
							setDriftFilter(value);
							setOffset(0);
						}}
						options={[
							{ value: "all", label: "全部漂移" },
							{ value: "drift", label: "仅漂移" },
							{ value: "ok", label: "仅一致" },
						]}
					/>
					<Input
						placeholder="项目名称或 slug"
						allowClear
						style={{ width: 240 }}
						prefix={<SearchOutlined />}
						value={searchInput}
						onChange={(event) => setSearchInput(event.target.value)}
						onPressEnter={() => {
							setSearch(searchInput.trim());
							setOffset(0);
						}}
						onBlur={() => {
							setSearch(searchInput.trim());
							setOffset(0);
						}}
					/>
					<Button
						onClick={() => {
							setSearch(searchInput.trim());
							setOffset(0);
							reload();
						}}
					>
						查询
					</Button>
					<Button
						onClick={() => {
							setSearchInput("");
							setSearch("");
							setDesiredFilter(undefined);
							setObservedFilter(undefined);
							setHealthFilter(undefined);
							setDriftFilter("all");
							setOffset(0);
							reload();
						}}
					>
						重置
					</Button>
					<Space size={4}>
						<Switch size="small" checked={autoRefresh} onChange={setAutoRefresh} />
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							自动刷新（10s）
						</Typography.Text>
					</Space>
					<Button icon={<ReloadOutlined />} loading={loading} onClick={reload}>
						刷新
					</Button>
				</Space>
			</Card>

			<Space style={{ width: "100%", justifyContent: "space-between" }} wrap>
				<Typography.Text type="secondary">
					每个版本一镜像一容器：期望状态由控制面写入、实测状态与健康由部署器回写；漂移由协调器（30s）自动修复。
					行内动作会写入操作记录并入队执行。
				</Typography.Text>
			</Space>

			{loadError != null && (
				<Alert type="error" showIcon message="部署列表加载失败" description={loadError} closable />
			)}

			<Table<DeploymentDto>
				rowKey="id"
				size="middle"
				loading={loading}
				columns={columns}
				dataSource={items}
				scroll={{ x: 2060 }}
				expandable={{
					rowExpandable: (row) => row.lastError != null || row.drift || row.volumeName != null,
					expandedRowRender: (row) => (
						<Space direction="vertical" size={8} style={{ width: "100%" }}>
							{row.lastError != null && row.lastError !== "" ? (
								<div>
									<Typography.Text type="danger">最近错误</Typography.Text>
									<pre style={{ ...MONO_STYLE, margin: 0, whiteSpace: "pre-wrap" }}>{row.lastError}</pre>
								</div>
							) : null}
							{row.drift ? (
								<Typography.Text type="warning">
									漂移：{driftDetail(row)}；协调器会在 30s 内自动修复，也可手动「重部署」。
								</Typography.Text>
							) : null}
							<Space size={16} wrap>
								<Typography.Text type="secondary" style={{ fontSize: 12 }}>
									部署 ID：
									<Typography.Text style={MONO_STYLE} copyable={{ text: row.id }}>
										{row.id}
									</Typography.Text>
								</Typography.Text>
								<Typography.Text type="secondary" style={{ fontSize: 12 }}>
									数据卷：{row.volumeName ?? "—"}
								</Typography.Text>
								<Typography.Text type="secondary" style={{ fontSize: 12 }}>
									更新时间：{formatDateTime(row.updatedAt)}
								</Typography.Text>
							</Space>
						</Space>
					),
				}}
				pagination={serverPagination(page.total, offset, limit, page.items.length, (nextOffset, nextLimit) => {
					setLimit(nextLimit);
					setOffset(nextOffset);
				})}
			/>

			<DeploymentDrawer
				deployment={drawerRow}
				open={drawerRow != null}
				initialTab={drawerTab}
				refreshNonce={drawerNonce}
				onClose={() => setDrawerRow(null)}
			/>

			<Modal
				title={
					rollbackRow != null ? `回滚 ${rollbackRow.projectName ?? rollbackRow.projectSlug ?? ""}` : "回滚版本"
				}
				open={rollbackRow != null}
				onOk={() => void onRollbackConfirm()}
				onCancel={() => setRollbackRow(null)}
				okText="回滚"
				cancelText="取消"
				confirmLoading={rollingBack}
				okButtonProps={{ disabled: rollbackReleases == null || rollbackReleases.length === 0 }}
				destroyOnHidden
			>
				<Space direction="vertical" size={12} style={{ width: "100%" }}>
					<Typography.Text type="secondary">
						选择该项目的一个版本上线（回滚 = 部署指定 release）：部署器停止当前容器、按目标版本的镜像启动新容器。
					</Typography.Text>
					{rollbackReleasesError != null && (
						<Alert type="warning" showIcon message="版本列表不可用" description={rollbackReleasesError} />
					)}
					<Select
						style={{ width: "100%" }}
						placeholder="选择版本"
						loading={rollbackLoading}
						value={rollbackReleaseId}
						onChange={setRollbackReleaseId}
						options={(rollbackReleases ?? []).map((release) => ({
							value: release.id,
							label: `${release.version} · ${RELEASE_STATE_LABEL[release.state] ?? release.state} · #${release.releaseSeq}${
								release.id === rollbackRow?.activeReleaseId ? "（当前期望版本）" : ""
							}`,
						}))}
						notFoundContent={rollbackLoading ? "加载中…" : "该项目没有可用版本"}
					/>
					{rollbackReleases != null && rollbackReleases.length === 0 && rollbackReleasesError == null ? (
						<Typography.Text type="secondary">该项目还没有发布版本，请先在用户端发布。</Typography.Text>
					) : null}
				</Space>
			</Modal>
		</Space>
	);
}
