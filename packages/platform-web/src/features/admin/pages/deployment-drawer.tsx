// 部署详情抽屉（发布与运行）：三个页签 —— 资源清单（实时 Docker 清单）/ 日志（tail 200）/ 操作记录时间线。
// 所有请求都容忍服务端尚未提供 v3 端点：404 只在面板内以警示文案呈现，不弹全局错误。
// 页面在动作成功后通过 refreshNonce 让抽屉重拉资源与操作记录，从而直接看到该次操作的落库结果。
import { CopyOutlined, LinkOutlined, ReloadOutlined, WarningOutlined } from "@ant-design/icons";
import type {
	DeploymentDto,
	DeploymentLogsDto,
	DeploymentOperationDto,
	DeploymentResourcesDto,
} from "@nexbuild/platform-shared";
import type { DescriptionsProps, TableColumnsType, TimelineItemProps } from "antd";
import {
	Alert,
	App,
	Button,
	Collapse,
	Descriptions,
	Drawer,
	Empty,
	Pagination,
	Space,
	Spin,
	Table,
	Tabs,
	Tag,
	Timeline,
	Tooltip,
	Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { copyToClipboard } from "../../../lib/clipboard";
import { absoluteUrl, relUrl } from "../../../lib/rel-url";
import type { Page } from "../api";
import { fetchDeployment, fetchDeploymentLogs, fetchDeploymentOperations, fetchDeploymentResources } from "../api";
import { useAppAccess } from "../app-access";
import {
	ACTION_META,
	DESIRED_STATE_META,
	driftDetail,
	HEALTH_META,
	OBSERVED_STATE_META,
	OPERATION_STATE_META,
	shortDigest,
} from "../deployment-meta";
import { errorText, formatDateTime, isNotFoundError, MONO_STYLE, useReportError } from "../shared";

export type DeploymentDrawerTab = "resources" | "logs" | "operations";

export interface DeploymentDrawerProps {
	/** 列表行快照（点击“详情/操作记录”时传入）；null 表示抽屉关闭。 */
	deployment: DeploymentDto | null;
	open: boolean;
	/** 打开时激活的页签（行内动作后定位到“操作记录”）。 */
	initialTab: DeploymentDrawerTab;
	/** 动作完成后由页面自增，触发抽屉重拉资源/日志/操作记录。 */
	refreshNonce: number;
	onClose: () => void;
}

const LOG_TAIL = 200;
const OPS_PAGE_SIZE = 10;

/** 服务端未提供端点时的统一说明（v3 端点尚未部署 / 记录已被删除）。 */
const MISSING_ENDPOINT_HINT = "服务端未提供该接口（404）：部署管理端点可能尚未部署（旧构建），或该部署记录已被删除。";

/** 不可用面板的统一呈现（404 → 警示；其余错误 → 错误，并已通过 message 提示）。 */
function PanelError({ title, text }: { title: string; text: string }) {
	return (
		<Alert
			showIcon
			type={text.startsWith("服务端未提供该接口") ? "warning" : "error"}
			message={title}
			description={text}
		/>
	);
}

function actionLabel(action: string): string {
	return ACTION_META[action as keyof typeof ACTION_META]?.label ?? action;
}

function operationColor(state: DeploymentOperationDto["state"]): string {
	switch (state) {
		case "succeeded":
			return "green";
		case "failed":
			return "red";
		case "running":
			return "blue";
		default:
			return "gray";
	}
}

/** 详情头部信息（列表行 + 详情接口合并；详情接口失败时仍用行数据渲染）。 */
function buildSummaryItems(row: DeploymentDto): DescriptionsProps["items"] {
	const desired = DESIRED_STATE_META[row.desiredState];
	const observed = OBSERVED_STATE_META[row.observedState];
	const health = HEALTH_META[row.health];
	const digest = shortDigest(row.imageDigest);
	const network = row.networkName ?? "—";
	return [
		{
			key: "state",
			label: "期望 / 实测",
			children: (
				<Space size={4} wrap>
					<Tag color={desired?.color ?? "default"}>{desired?.label ?? row.desiredState}</Tag>
					<Tag color={observed?.color ?? "default"}>{observed?.label ?? row.observedState}</Tag>
					<Tag color={health?.color ?? "default"}>健康 {health?.label ?? row.health}</Tag>
				</Space>
			),
		},
		{
			key: "drift",
			label: "漂移",
			children: row.drift ? (
				<Tooltip title={driftDetail(row)}>
					<Tag color="error" icon={<WarningOutlined />}>
						漂移（协调器将自动修复）
					</Tag>
				</Tooltip>
			) : (
				<Tag color="success">一致</Tag>
			),
		},
		{
			key: "version",
			label: "版本",
			children: (
				<Space size={4} wrap>
					<span>期望 {row.activeReleaseVersion ?? "—"}</span>
					{row.observedReleaseVersion != null && row.observedReleaseVersion !== row.activeReleaseVersion ? (
						<Typography.Text type="warning">实测 {row.observedReleaseVersion}</Typography.Text>
					) : null}
				</Space>
			),
		},
		{
			key: "container",
			label: "容器名",
			children: row.containerName ? (
				<Typography.Text style={MONO_STYLE} copyable={{ text: row.containerName }}>
					{row.containerName}
				</Typography.Text>
			) : (
				"—"
			),
		},
		{
			key: "image",
			label: "镜像",
			children: row.imageRef ? (
				<Space direction="vertical" size={0}>
					<Typography.Text style={MONO_STYLE}>{row.imageRef}</Typography.Text>
					{digest ? (
						<Tooltip title={row.imageDigest}>
							<Typography.Text type="secondary" style={MONO_STYLE} copyable={{ text: row.imageDigest ?? "" }}>
								{digest}
							</Typography.Text>
						</Tooltip>
					) : null}
				</Space>
			) : (
				"—"
			),
		},
		{
			key: "network",
			label: "网络 / IP",
			children: (
				<Space direction="vertical" size={0}>
					<Typography.Text style={MONO_STYLE}>{network}</Typography.Text>
					{row.networkAlias ? (
						<Typography.Text type="secondary" style={MONO_STYLE}>
							{row.networkAlias}
						</Typography.Text>
					) : (
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							未分配 IP
						</Typography.Text>
					)}
				</Space>
			),
		},
		{
			key: "volume",
			label: "数据卷",
			children: row.volumeName ? (
				<Typography.Text style={MONO_STYLE} copyable={{ text: row.volumeName }}>
					{row.volumeName}
				</Typography.Text>
			) : (
				"—"
			),
		},
		{ key: "restart", label: "重启次数", children: row.restartCount },
		{
			key: "usage",
			label: "使用情况",
			children: row.usage ? (
				<Space direction="vertical" size={0}>
					<span>
						今日 {row.usage.requestsToday} 次 · 累计 {row.usage.requestsTotal} 次
					</span>
					<span>
						5xx 错误：今日 {row.usage.errorsToday} · 累计 {row.usage.errorsTotal}
					</span>
					<span>
						平均响应：今日 {row.usage.avgLatencyMsToday ?? "—"}ms · 累计 {row.usage.avgLatencyMsTotal ?? "—"}ms
					</span>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						最近访问 {formatDateTime(row.usage.lastRequestAt)}
					</Typography.Text>
				</Space>
			) : (
				<Typography.Text type="secondary">暂无访问记录</Typography.Text>
			),
		},
		{ key: "reconciled", label: "最近协调", children: formatDateTime(row.lastReconciledAt) },
		{ key: "updated", label: "更新时间", children: formatDateTime(row.updatedAt) },
	];
}

export function DeploymentDrawer({ deployment, open, initialTab, refreshNonce, onClose }: DeploymentDrawerProps) {
	const { message } = App.useApp();
	const report = useReportError();
	const deploymentId = deployment?.id ?? null;
	// B2：私有应用的 /apps/{slug} 需要登录态签发的短时令牌，打开前先解析（端点缺失时回退静态链接）。
	const appAccess = useAppAccess(deployment?.projectId, deployment?.projectSlug, open && deployment !== null);

	const [detail, setDetail] = useState<DeploymentDto | null>(null);
	const [activeTab, setActiveTab] = useState<DeploymentDrawerTab>(initialTab);
	const [resources, setResources] = useState<DeploymentResourcesDto | null>(null);
	const [resourcesError, setResourcesError] = useState<string | null>(null);
	const [resourcesLoading, setResourcesLoading] = useState(false);
	const [logs, setLogs] = useState<DeploymentLogsDto | null>(null);
	const [logsError, setLogsError] = useState<string | null>(null);
	const [logsLoading, setLogsLoading] = useState(false);
	const [logsNonce, setLogsNonce] = useState(0);
	const [operations, setOperations] = useState<Page<DeploymentOperationDto>>({ items: [], total: null });
	const [operationsError, setOperationsError] = useState<string | null>(null);
	const [operationsLoading, setOperationsLoading] = useState(false);
	const [operationsNonce, setOperationsNonce] = useState(0);
	const [operationsOffset, setOperationsOffset] = useState(0);

	// 打开抽屉 / 切换部署 / 页面动作后刷新：拉详情、资源、日志，并把操作记录退回第一页。
	// biome-ignore lint/correctness/useExhaustiveDependencies: refreshNonce / logsNonce 仅作刷新触发器，不在 effect 体内读取
	useEffect(() => {
		if (deploymentId === null) return;
		let cancelled = false;
		setDetail(null);
		setResources(null);
		setResourcesError(null);
		setLogs(null);
		setLogsError(null);
		setOperations({ items: [], total: null });
		setOperationsError(null);
		setActiveTab(initialTab);
		setOperationsOffset(0);
		setOperationsNonce((nonce) => nonce + 1);

		setResourcesLoading(true);
		fetchDeploymentResources(deploymentId)
			.then((value) => {
				if (!cancelled) setResources(value);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setResourcesError(isNotFoundError(err) ? MISSING_ENDPOINT_HINT : errorText(err));
				if (!isNotFoundError(err)) report(err);
			})
			.finally(() => {
				if (!cancelled) setResourcesLoading(false);
			});

		setLogsLoading(true);
		fetchDeploymentLogs(deploymentId, LOG_TAIL)
			.then((value) => {
				if (!cancelled) setLogs(value);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setLogsError(isNotFoundError(err) ? MISSING_ENDPOINT_HINT : errorText(err));
				if (!isNotFoundError(err)) report(err);
			})
			.finally(() => {
				if (!cancelled) setLogsLoading(false);
			});

		fetchDeployment(deploymentId)
			.then((value) => {
				if (!cancelled) setDetail(value);
			})
			.catch((err: unknown) => {
				// 详情接口失败不阻塞抽屉：继续用列表行快照渲染头部。
				if (!cancelled && !isNotFoundError(err)) report(err);
			});

		return () => {
			cancelled = true;
		};
	}, [deploymentId, initialTab, refreshNonce, logsNonce, report]);

	// 操作记录分页（服务端 limit/offset）：打开/刷新/翻页都走这里。
	// biome-ignore lint/correctness/useExhaustiveDependencies: operationsNonce 仅作重新拉取触发器，不在 effect 体内读取
	useEffect(() => {
		if (deploymentId === null) return;
		let cancelled = false;
		setOperationsLoading(true);
		fetchDeploymentOperations(deploymentId, { limit: OPS_PAGE_SIZE, offset: operationsOffset })
			.then((value) => {
				if (cancelled) return;
				setOperations(value);
				setOperationsError(null);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setOperations({ items: [], total: null });
				setOperationsError(isNotFoundError(err) ? MISSING_ENDPOINT_HINT : errorText(err));
				if (!isNotFoundError(err)) report(err);
			})
			.finally(() => {
				if (!cancelled) setOperationsLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [deploymentId, operationsOffset, operationsNonce, report]);

	const refresh = useCallback(() => {
		setLogsNonce((nonce) => nonce + 1);
	}, []);

	/** 复制访问链接（优先短时令牌 URL）；tokenized 时提示过期时间。 */
	const copyAppUrl = useCallback(async () => {
		const target = appAccess.url;
		if (target === null) return;
		// target 已相对化（relUrl）；复制到剪贴板需绝对地址，/apps/... 是服务端路径，
		// absoluteUrl 按文档 base（挂载点）解析，自动带上任意反代前缀。
		const absolute = target.startsWith("http") ? target : absoluteUrl(target);
		const expiry =
			appAccess.tokenized && appAccess.expiresAt !== null
				? `（短时链接，有效期至 ${formatDateTime(appAccess.expiresAt)}）`
				: "";
		// navigator.clipboard 仅在安全上下文存在（HTTP+IP 部署下为 undefined），copyToClipboard
		// 内部已做 execCommand 兜底。
		const copied = await copyToClipboard(absolute);
		if (copied) message.success(`链接已复制${expiry}`);
		else message.warning(`复制失败，请手动复制：${absolute}`);
	}, [appAccess.url, appAccess.tokenized, appAccess.expiresAt, message]);

	const row = detail ?? deployment;
	const lastError = row?.lastError ?? null;

	const networkColumns: TableColumnsType<DeploymentResourcesDto["networks"][number]> = [
		{
			title: "网络名称",
			dataIndex: "name",
			width: 180,
			render: (value: string) => <Typography.Text style={MONO_STYLE}>{value}</Typography.Text>,
		},
		{
			title: "容器 IP",
			dataIndex: "ipAddress",
			width: 140,
			render: (value: string | null) =>
				value ? <Typography.Text style={MONO_STYLE}>{value}</Typography.Text> : "—",
		},
		{
			title: "别名",
			dataIndex: "aliases",
			render: (aliases: string[]) =>
				aliases.length > 0 ? (
					<Space size={4} wrap>
						{aliases.map((alias) => (
							<Tag key={alias} style={MONO_STYLE}>
								{alias}
							</Tag>
						))}
					</Space>
				) : (
					"—"
				),
		},
		{
			title: "子网",
			dataIndex: "subnet",
			width: 150,
			render: (value: string | null) => value ?? "—",
		},
	];

	const volumeColumns: TableColumnsType<DeploymentResourcesDto["volumes"][number]> = [
		{
			title: "卷名",
			dataIndex: "name",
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
			title: "容器内目标",
			dataIndex: "destination",
			width: 200,
			render: (value: string) => <Typography.Text style={MONO_STYLE}>{value}</Typography.Text>,
		},
		{ title: "模式", dataIndex: "mode", width: 120, render: (value: string) => <Tag>{value || "rw"}</Tag> },
	];

	const kvColumns = (
		keyTitle: string,
		valueTitle: string,
		mono: boolean,
	): TableColumnsType<{ key: string; value: string }> => [
		{
			title: keyTitle,
			dataIndex: "key",
			width: 280,
			render: (value: string) => <Typography.Text style={MONO_STYLE}>{value}</Typography.Text>,
		},
		{
			title: valueTitle,
			dataIndex: "value",
			render: (value: string) =>
				mono ? <Typography.Text style={{ ...MONO_STYLE, wordBreak: "break-all" }}>{value}</Typography.Text> : value,
		},
	];

	const timelineItems: TimelineItemProps[] = operations.items.map((operation) => {
		const meta = OPERATION_STATE_META[operation.state];
		return {
			color: operationColor(operation.state),
			children: (
				<Space direction="vertical" size={2} style={{ width: "100%" }}>
					<Space size={8} wrap>
						<Typography.Text strong>{actionLabel(operation.action)}</Typography.Text>
						<Tag color={meta?.color ?? "default"}>{meta?.label ?? operation.state}</Tag>
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							{operation.requestedByName ?? operation.requestedBy ?? "系统"}
						</Typography.Text>
					</Space>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						提交 {formatDateTime(operation.createdAt)}
						{operation.startedAt ? ` · 开始 ${formatDateTime(operation.startedAt)}` : ""}
						{operation.finishedAt ? ` · 结束 ${formatDateTime(operation.finishedAt)}` : ""}
					</Typography.Text>
					{operation.releaseId ? (
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							目标版本 {operation.releaseId}
						</Typography.Text>
					) : null}
					{operation.error ? (
						<pre
							style={{
								...MONO_STYLE,
								margin: 0,
								padding: "6px 8px",
								background: "var(--nb-danger-wash)",
								border: "1px solid var(--nb-danger-border)",
								color: "var(--nb-danger)",
								borderRadius: 4,
								whiteSpace: "pre-wrap",
							}}
						>
							{operation.error}
						</pre>
					) : null}
					{operation.payload != null || operation.result != null ? (
						<Collapse
							size="small"
							ghost
							items={[
								{
									key: "json",
									label: "payload / result",
									children: (
										<pre style={{ ...MONO_STYLE, margin: 0, maxHeight: 240, overflow: "auto" }}>
											{JSON.stringify({ payload: operation.payload, result: operation.result }, null, 2)}
										</pre>
									),
								},
							]}
						/>
					) : null}
				</Space>
			),
		};
	});

	const resourcesPane = (
		<Space direction="vertical" size={12} style={{ width: "100%" }}>
			{resourcesError != null && <PanelError title="资源清单不可用" text={resourcesError} />}
			{resourcesLoading && resources == null ? (
				<div style={{ textAlign: "center", padding: 24 }}>
					<Spin />
				</div>
			) : null}
			{resources != null && resources.containerId == null ? (
				<Empty
					image={Empty.PRESENTED_IMAGE_SIMPLE}
					description="Docker 中不存在该容器（尚未部署、已下线或已删除）"
				/>
			) : null}
			{resources != null && resources.containerId != null ? (
				<>
					<Descriptions
						size="small"
						column={2}
						bordered
						items={[
							{
								key: "id",
								label: "容器 ID",
								children: (
									<Typography.Text style={MONO_STYLE} copyable={{ text: resources.containerId }}>
										{resources.containerId.slice(0, 12)}
									</Typography.Text>
								),
							},
							{
								key: "name",
								label: "容器名",
								children: (
									<Typography.Text style={MONO_STYLE} copyable={{ text: resources.containerName ?? "" }}>
										{resources.containerName ?? "—"}
									</Typography.Text>
								),
							},
							{
								key: "image",
								label: "镜像",
								children: <Typography.Text style={MONO_STYLE}>{resources.image ?? "—"}</Typography.Text>,
							},
							{
								key: "digest",
								label: "镜像摘要",
								children: resources.imageDigest ? (
									<Tooltip title={resources.imageDigest}>
										<Typography.Text style={MONO_STYLE} copyable={{ text: resources.imageDigest }}>
											{shortDigest(resources.imageDigest)}
										</Typography.Text>
									</Tooltip>
								) : (
									"—"
								),
							},
							{
								key: "state",
								label: "状态",
								children: (
									<Space size={4}>
										<Tag>{resources.state ?? "—"}</Tag>
										{resources.status ? (
											<Typography.Text type="secondary" style={{ fontSize: 12 }}>
												{resources.status}
											</Typography.Text>
										) : null}
									</Space>
								),
							},
							{
								key: "health",
								label: "健康",
								children: resources.health ? (
									<Tag color={resources.health === "healthy" ? "success" : "warning"}>{resources.health}</Tag>
								) : (
									"—"
								),
							},
							{ key: "startedAt", label: "启动时间", children: formatDateTime(resources.startedAt) },
							{ key: "finishedAt", label: "结束时间", children: formatDateTime(resources.finishedAt) },
							{ key: "restartCount", label: "重启次数", children: resources.restartCount },
							{ key: "platform", label: "平台", children: resources.platform ?? "—" },
							{
								key: "limits",
								label: "限额",
								children: (
									<Space size={8} wrap>
										<span>
											{resources.limits.cpus != null ? `CPU ${resources.limits.cpus}` : "CPU 未限制"}
										</span>
										<span>
											{resources.limits.memoryMb != null
												? `内存 ${resources.limits.memoryMb} MB`
												: "内存未限制"}
										</span>
										<span>
											{resources.limits.pidsLimit != null
												? `PIDs ${resources.limits.pidsLimit}`
												: "PIDs 未限制"}
										</span>
									</Space>
								),
							},
							{
								key: "ports",
								label: "端口",
								children:
									resources.ports.length > 0 ? (
										<Space direction="vertical" size={0}>
											<Space size={4} wrap>
												{resources.ports.map((port) => (
													<Tag key={`${port.containerPort}/${port.protocol}`} style={MONO_STYLE}>
														{port.containerPort}/{port.protocol}
													</Tag>
												))}
											</Space>
											<Typography.Text type="secondary" style={{ fontSize: 12 }}>
												应用容器不映射宿主端口，仅经 /apps/&#123;slug&#125; 反代访问
											</Typography.Text>
										</Space>
									) : (
										"—"
									),
							},
						]}
					/>
					<Typography.Text strong>网络</Typography.Text>
					<Table
						rowKey={(item) => `${item.name}-${item.ipAddress ?? ""}`}
						size="small"
						columns={networkColumns}
						dataSource={resources.networks}
						pagination={false}
						locale={{ emptyText: "容器未接入任何网络" }}
					/>
					<Typography.Text strong>数据卷</Typography.Text>
					<Table
						rowKey={(item) => `${item.name ?? "anonymous"}-${item.destination}`}
						size="small"
						columns={volumeColumns}
						dataSource={resources.volumes}
						pagination={false}
						locale={{ emptyText: "未挂载数据卷" }}
					/>
					<Typography.Text strong>标签</Typography.Text>
					<Table
						rowKey="key"
						size="small"
						columns={kvColumns("标签键", "值", true)}
						dataSource={Object.entries(resources.labels).map(([key, value]) => ({ key, value }))}
						pagination={false}
						locale={{ emptyText: "无标签" }}
					/>
					<Typography.Text strong>环境变量</Typography.Text>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						部署契约保证容器环境变量不含平台密钥，仅注入应用自身配置。
					</Typography.Text>
					<Table
						rowKey="key"
						size="small"
						columns={kvColumns("变量名", "值", true)}
						dataSource={resources.env.map((item) => ({ key: item.key, value: item.value }))}
						pagination={false}
						locale={{ emptyText: "无环境变量" }}
					/>
				</>
			) : null}
		</Space>
	);

	const logsPane = (
		<Space direction="vertical" size={12} style={{ width: "100%" }}>
			<Space style={{ width: "100%", justifyContent: "space-between" }} wrap>
				<Typography.Text type="secondary">
					容器 {logs?.containerName ?? row?.containerName ?? "—"} 最近 {LOG_TAIL} 行日志
				</Typography.Text>
				<Button size="small" icon={<ReloadOutlined />} loading={logsLoading} onClick={refresh}>
					刷新日志
				</Button>
			</Space>
			{logs?.truncated ? (
				<Alert
					showIcon
					type="warning"
					message={`日志已截断：仅显示最近 ${LOG_TAIL} 行`}
					description="需要更早的输出时，请在宿主机执行 docker logs 查看完整日志。"
				/>
			) : null}
			{logsError != null && <PanelError title="日志不可用" text={logsError} />}
			{logsLoading && logs == null ? (
				<div style={{ textAlign: "center", padding: 24 }}>
					<Spin />
				</div>
			) : null}
			{logs != null && logs.lines.length === 0 ? (
				<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="暂无日志输出" />
			) : null}
			{logs != null && logs.lines.length > 0 ? (
				<pre
					style={{
						...MONO_STYLE,
						margin: 0,
						padding: 12,
						background: "#0b1020",
						color: "#d7e0ff",
						borderRadius: 6,
						maxHeight: 520,
						overflow: "auto",
						whiteSpace: "pre-wrap",
						wordBreak: "break-all",
					}}
				>
					{logs.lines.join("\n")}
				</pre>
			) : null}
		</Space>
	);

	const operationsPane = (
		<Space direction="vertical" size={12} style={{ width: "100%" }}>
			{operationsError != null && <PanelError title="操作记录不可用" text={operationsError} />}
			{operationsLoading && operations.items.length === 0 && operationsError == null ? (
				<div style={{ textAlign: "center", padding: 24 }}>
					<Spin />
				</div>
			) : null}
			{!operationsLoading && operations.items.length === 0 && operationsError == null ? (
				<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="还没有部署操作记录" />
			) : null}
			{operations.items.length > 0 ? (
				<>
					<Timeline items={timelineItems} />
					<Space style={{ width: "100%", justifyContent: "space-between" }} wrap>
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							共 {operations.total ?? operations.items.length} 条操作记录
						</Typography.Text>
						<Pagination
							size="small"
							current={Math.floor(operationsOffset / OPS_PAGE_SIZE) + 1}
							pageSize={OPS_PAGE_SIZE}
							total={operations.total ?? operationsOffset + operations.items.length}
							showSizeChanger={false}
							onChange={(page) => setOperationsOffset((page - 1) * OPS_PAGE_SIZE)}
						/>
					</Space>
				</>
			) : null}
		</Space>
	);

	return (
		<Drawer
			title={row ? `部署详情 · ${row.projectName ?? row.projectSlug ?? row.id}` : "部署详情"}
			width={880}
			open={open}
			onClose={onClose}
			destroyOnHidden
			extra={
				<Space>
					<Button icon={<ReloadOutlined />} onClick={refresh}>
						刷新
					</Button>
					<Button icon={<CopyOutlined />} disabled={appAccess.url === null} onClick={() => void copyAppUrl()}>
						复制链接
					</Button>
					<Tooltip
						title={
							appAccess.tokenized && appAccess.expiresAt !== null
								? `短时访问链接，有效期至 ${formatDateTime(appAccess.expiresAt)}`
								: "公开应用可匿名访问；私有应用通过短时令牌链接打开"
						}
					>
						<Button
							type="primary"
							icon={<LinkOutlined />}
							href={appAccess.url ?? (row?.url != null ? relUrl(row.url) : undefined)}
							target="_blank"
							disabled={appAccess.url === null && row?.url == null}
						>
							打开应用
						</Button>
					</Tooltip>
				</Space>
			}
		>
			{row != null ? (
				<Space direction="vertical" size={16} style={{ width: "100%" }}>
					{lastError != null && lastError !== "" ? (
						<Alert
							showIcon
							type="error"
							message="最近错误"
							description={<pre style={{ ...MONO_STYLE, margin: 0, whiteSpace: "pre-wrap" }}>{lastError}</pre>}
						/>
					) : null}
					<Descriptions size="small" column={2} bordered items={buildSummaryItems(row)} />
					<Tabs
						activeKey={activeTab}
						onChange={(key) => setActiveTab(key as DeploymentDrawerTab)}
						items={[
							{ key: "resources", label: "资源清单", children: resourcesPane },
							{ key: "logs", label: "日志", children: logsPane },
							{
								key: "operations",
								label: `操作记录${operations.total != null ? `（${operations.total}）` : ""}`,
								children: operationsPane,
							},
						]}
					/>
				</Space>
			) : null}
		</Drawer>
	);
}
