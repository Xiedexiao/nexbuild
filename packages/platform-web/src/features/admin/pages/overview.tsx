// 概览：GET /admin/overview → Statistic 卡片 + 项目状态分布；30s 自动刷新 + 手动刷新。
// F7 运行时计数（runningRuntimes/failedRuntimes）为服务端新增字段：未返回时按 0 渲染，不阻塞页面。
// 方向 A 运营洞察：GET /admin/insights → 漏斗（创建→首次预览→首次发布→上线被访问）+ 近 N 天趋势 + 应用访问 Top；
// 与概览同频刷新；insights 加载失败不阻塞基础卡片（副位 Alert 提示）。
import {
	AppstoreOutlined,
	CloudServerOutlined,
	ClusterOutlined,
	DashboardOutlined,
	EyeOutlined,
	GlobalOutlined,
	HistoryOutlined,
	ReloadOutlined,
	TeamOutlined,
	ThunderboltOutlined,
	WarningOutlined,
} from "@ant-design/icons";
import type { InsightsAppDto, InsightsDto } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import { Alert, Button, Card, Col, Progress, Row, Space, Statistic, Table, Tag, Tooltip, Typography } from "antd";
import type { ReactNode } from "react";
import { useCallback, useEffect, useState } from "react";
import type { AdminOverviewDto } from "../api";
import { fetchInsights, fetchOverview } from "../api";
import { errorText, formatDateTime } from "../shared";

const PROJECT_STATUS_META: Record<string, { label: string; color: string }> = {
	draft: { label: "草稿", color: "default" },
	generating: { label: "生成中", color: "processing" },
	preview_ready: { label: "预览就绪", color: "cyan" },
	published: { label: "已发布", color: "success" },
	failed: { label: "失败", color: "error" },
	archived: { label: "已归档", color: "warning" },
};

interface StatusRow {
	status: string;
	count: number;
}

const REFRESH_INTERVAL_MS = 30_000;

const FUNNEL_STEPS: Array<{ key: "created" | "previewed" | "published" | "visited"; label: string }> = [
	{ key: "created", label: "创建" },
	{ key: "previewed", label: "首次预览" },
	{ key: "published", label: "首次发布" },
	{ key: "visited", label: "上线被访问" },
];

/** 轻量柱状趋势图（纯 div，不引图表库）：每天一根，hover 由 title 提供数值；key 用 UTC 日字符串。 */
function TrendBars({ days, values, color, title }: { days: string[]; values: number[]; color: string; title: string }) {
	const max = Math.max(...values, 1);
	return (
		<div style={{ display: "flex", alignItems: "flex-end", gap: 2, height: 48 }}>
			{values.map((value, index) => (
				<Tooltip key={days[index]} title={`${days[index]} ${title}：${value}`}>
					<div
						style={{
							flex: 1,
							height: `${Math.max((value / max) * 100, value > 0 ? 6 : 1)}%`,
							minHeight: 2,
							background: color,
							opacity: value > 0 ? 1 : 0.25,
							borderRadius: 2,
							minWidth: 3,
						}}
					/>
				</Tooltip>
			))}
		</div>
	);
}

/** Sparkline：归一化折线 SVG。 */
function Sparkline({ values }: { values: number[] }) {
	const max = Math.max(...values, 1);
	const width = 120;
	const height = 28;
	const step = values.length > 1 ? width / (values.length - 1) : width;
	const points = values
		.map((value, index) => `${index * step},${height - (value / max) * (height - 4) - 2}`)
		.join(" ");
	return (
		<svg width={width} height={height} role="img" aria-label="访问趋势">
			<title>访问趋势</title>
			<polyline points={points} fill="none" stroke="var(--nb-accent)" strokeWidth={1.5} />
		</svg>
	);
}

/** 概览统计卡：渐变图标 + 原有 Statistic 内容（结构与数据逻辑不变，仅视觉包装）。 */
function StatCard({
	icon,
	hue,
	loading,
	children,
}: {
	icon: ReactNode;
	hue?: "violet" | "cyan" | "green" | "amber" | "red";
	loading: boolean;
	children: ReactNode;
}) {
	return (
		<Card size="small" loading={loading}>
			<div className="nb-admin-stat">
				<span className={`nb-admin-stat-icon${hue !== undefined ? ` ${hue}` : ""}`}>{icon}</span>
				<div className="nb-admin-stat-body">{children}</div>
			</div>
		</Card>
	);
}

export default function OverviewPage() {
	const [data, setData] = useState<AdminOverviewDto | null>(null);
	const [insights, setInsights] = useState<InsightsDto | null>(null);
	const [insightsError, setInsightsError] = useState<string | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [updatedAt, setUpdatedAt] = useState<Date | null>(null);

	const load = useCallback(async (silent: boolean) => {
		if (!silent) setLoading(true);
		try {
			// 概览与洞察并行拉取；洞察失败只提示副位，不拖垮基础卡片。
			const [overview, insightsData] = await Promise.all([
				fetchOverview(),
				fetchInsights().catch((err: unknown) => {
					setInsightsError(errorText(err));
					return null;
				}),
			]);
			setData(overview);
			if (insightsData !== null) {
				setInsights(insightsData);
				setInsightsError(null);
			}
			setLoadError(null);
			setUpdatedAt(new Date());
		} catch (err) {
			// Background ticks only update the inline Alert; no message spam every 30s.
			setLoadError(errorText(err));
		} finally {
			if (!silent) setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load(false);
	}, [load]);

	useEffect(() => {
		const timer = window.setInterval(() => void load(true), REFRESH_INTERVAL_MS);
		return () => window.clearInterval(timer);
	}, [load]);

	const statusRows: StatusRow[] = Object.entries(data?.projectsByStatus ?? {})
		.map(([status, count]) => ({ status, count }))
		.sort((a, b) => b.count - a.count);
	const projectTotal = statusRows.reduce((sum, row) => sum + row.count, 0);

	const statusColumns: TableColumnsType<StatusRow> = [
		{
			title: "状态",
			dataIndex: "status",
			render: (status: string) => {
				const meta = PROJECT_STATUS_META[status];
				return <Tag color={meta?.color ?? "default"}>{meta?.label ?? status}</Tag>;
			},
		},
		{ title: "数量", dataIndex: "count", width: 120 },
		{
			title: "占比",
			key: "ratio",
			render: (_, row) => (
				<Progress
					percent={projectTotal > 0 ? Math.round((row.count / projectTotal) * 100) : 0}
					size="small"
					style={{ maxWidth: 280 }}
				/>
			),
		},
	];

	const statLoading = loading && data == null;

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Space style={{ width: "100%", justifyContent: "space-between" }}>
				<Typography.Text type="secondary">
					平台运行概况{updatedAt ? `（更新于 ${formatDateTime(updatedAt.toISOString())}，每 30 秒自动刷新）` : ""}
				</Typography.Text>
				<Button icon={<ReloadOutlined />} loading={loading} onClick={() => void load(false)}>
					刷新
				</Button>
			</Space>

			{loadError != null && (
				<Alert
					type="error"
					showIcon
					message="概览数据加载失败"
					description={`${loadError}（后端未启动或网络异常时可稍后重试，页面会每 30 秒自动重试）`}
				/>
			)}

			<Row gutter={[16, 16]}>
				<Col xs={12} md={6}>
					<StatCard icon={<TeamOutlined />} loading={statLoading}>
						<Statistic title="用户" value={data?.users ?? 0} />
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							活跃 {data?.activeUsers ?? 0}
						</Typography.Text>
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<AppstoreOutlined />} hue="violet" loading={statLoading}>
						<Statistic title="项目" value={data?.projects ?? 0} />
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<ThunderboltOutlined />} hue="cyan" loading={statLoading}>
						<Statistic
							title="生成中"
							value={data?.runningTurns ?? 0}
							valueStyle={{ color: "var(--nb-accent-2)" }}
						/>
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<HistoryOutlined />} hue="amber" loading={statLoading}>
						<Statistic title="排队中" value={data?.queuedTurns ?? 0} />
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<EyeOutlined />} hue="violet" loading={statLoading}>
						<Statistic title="预览中" value={data?.activePreviews ?? 0} />
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<CloudServerOutlined />} hue="green" loading={statLoading}>
						<Statistic
							title="运行中运行时"
							value={data?.runningRuntimes ?? 0}
							valueStyle={{ color: "var(--nb-success)" }}
						/>
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							Node 制品受管进程
						</Typography.Text>
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<WarningOutlined />} hue="red" loading={statLoading}>
						<Statistic
							title="异常运行时"
							value={data?.failedRuntimes ?? 0}
							valueStyle={(data?.failedRuntimes ?? 0) > 0 ? { color: "var(--nb-danger)" } : undefined}
						/>
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							{(data?.failedRuntimes ?? 0) > 0 ? (
								<Tooltip title="运行时启动失败或健康检查未通过，可在「发布管理」重启对应版本的运行时">
									<span>需在发布管理中重启处理</span>
								</Tooltip>
							) : (
								"健康检查失败或启动失败"
							)}
						</Typography.Text>
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<GlobalOutlined />} hue="green" loading={statLoading}>
						<Statistic
							title="已发布应用"
							value={data?.publishedApps ?? 0}
							valueStyle={{ color: "var(--nb-success)" }}
						/>
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<DashboardOutlined />} hue="cyan" loading={statLoading}>
						<Statistic title="发布总数" value={data?.releases ?? 0} />
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<ClusterOutlined />} hue="violet" loading={statLoading}>
						{/* 部署计数（v3）为服务端新增字段：未返回时显示 “—”，不按 0 渲染以免误判“无部署”。 */}
						<Statistic title="部署" value={data?.deployments ?? "—"} />
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							{data?.deployments == null ? (
								"服务端未提供部署计数"
							) : (data?.driftedDeployments ?? 0) > 0 ? (
								<Tooltip title="有部署与期望状态不一致（协调器会自动修复），可在「发布与运行」查看">
									<span style={{ color: "var(--nb-danger)" }}>漂移 {data?.driftedDeployments}</span>
								</Tooltip>
							) : (
								"受管应用容器（Docker）"
							)}
						</Typography.Text>
					</StatCard>
				</Col>
				<Col xs={12} md={6}>
					<StatCard icon={<ThunderboltOutlined />} loading={statLoading}>
						<Statistic title="生成并发上限" value={data?.generationConcurrency ?? 0} />
					</StatCard>
				</Col>
			</Row>

			<Card size="small" title="项目状态分布">
				<Table<StatusRow>
					rowKey="status"
					size="small"
					columns={statusColumns}
					dataSource={statusRows}
					pagination={false}
					loading={loading}
				/>
			</Card>

			{insightsError != null && (
				<Alert type="warning" showIcon message="运营洞察数据加载失败" description={insightsError} />
			)}

			{insights !== null && insights.alerts.length > 0 && (
				<Alert
					type={insights.alerts.some((alert) => alert.level === "critical") ? "error" : "warning"}
					showIcon
					message="监控告警"
					description={
						<ul style={{ margin: 0, paddingLeft: 18 }}>
							{insights.alerts.map((alert) => (
								<li key={`${alert.kind}:${alert.appProjectId ?? alert.message}`}>{alert.message}</li>
							))}
						</ul>
					}
				/>
			)}

			{insights !== null && (
				<>
					<Card
						size="small"
						title="运营漏斗"
						extra={<Typography.Text type="secondary">创建 → 首次预览 → 首次发布 → 上线被访问</Typography.Text>}
					>
						<Row gutter={[16, 8]}>
							{FUNNEL_STEPS.map((step) => {
								const value = insights.funnel[step.key];
								const base = insights.funnel.created;
								return (
									<Col key={step.key} xs={12} md={6}>
										<Statistic title={step.label} value={value} />
										<Progress
											percent={base > 0 ? Math.round((value / base) * 100) : 0}
											size="small"
											showInfo={false}
										/>
									</Col>
								);
							})}
						</Row>
					</Card>

					<Card
						size="small"
						title={`平台趋势（近 ${insights.days} 天）`}
						extra={
							<Typography.Text type="secondary">
								窗口 token 消耗：输入{" "}
								{insights.daily.reduce((sum, point) => sum + point.inputTokens, 0).toLocaleString()} / 输出{" "}
								{insights.daily.reduce((sum, point) => sum + point.outputTokens, 0).toLocaleString()}
							</Typography.Text>
						}
					>
						<Row gutter={[24, 12]}>
							<Col xs={24} md={8}>
								<Typography.Text type="secondary">每日新建项目</Typography.Text>
								<TrendBars
									days={insights.daily.map((point) => point.day)}
									values={insights.daily.map((point) => point.newProjects)}
									color="var(--nb-accent)"
									title="新建项目"
								/>
							</Col>
							<Col xs={24} md={8}>
								<Typography.Text type="secondary">每日应用访问（已上线应用请求）</Typography.Text>
								<TrendBars
									days={insights.daily.map((point) => point.day)}
									values={insights.daily.map((point) => point.appRequests)}
									color="var(--nb-success)"
									title="应用访问"
								/>
							</Col>
							<Col xs={24} md={8}>
								<Typography.Text type="secondary">每日应用 5xx 错误</Typography.Text>
								<TrendBars
									days={insights.daily.map((point) => point.day)}
									values={insights.daily.map((point) => point.appErrors)}
									color="var(--nb-danger)"
									title="5xx 错误"
								/>
							</Col>
						</Row>
					</Card>

					<Card size="small" title="应用访问趋势 Top">
						<Table<InsightsAppDto>
							rowKey="projectId"
							size="small"
							pagination={false}
							dataSource={insights.topApps}
							locale={{ emptyText: "窗口内暂无应用访问" }}
							columns={[
								{ title: "应用", dataIndex: "name" },
								{ title: `近 ${insights.days} 天访问`, dataIndex: "requestsWindow", width: 130 },
								{ title: "累计访问", dataIndex: "requestsTotal", width: 110 },
								{
									title: "5xx 错误率",
									key: "errorRate",
									width: 120,
									render: (_, app) =>
										app.requestsWindow > 0
											? `${((app.errorsWindow / app.requestsWindow) * 100).toFixed(1)}% (${app.errorsWindow})`
											: "—",
								},
								{
									title: "平均响应",
									key: "avgLatency",
									width: 110,
									render: (_, app) => (app.avgLatencyMs !== null ? `${app.avgLatencyMs}ms` : "—"),
								},
								{
									title: `近 ${insights.days} 天趋势`,
									key: "series",
									width: 150,
									render: (_, app) => <Sparkline values={app.series} />,
								},
							]}
						/>
					</Card>
				</>
			)}
		</Space>
	);
}
