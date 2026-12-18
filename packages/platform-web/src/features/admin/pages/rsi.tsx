// 自改进（RSI 飞轮）：近周期生成 outcome 概览 + 失败簇 Top、策略制品 active/灰度状态、
// 最近提案 run（触发挖掘/评估/晋升/回滚）。
import type { RsiArtifactViewDto, RsiClusterDto, RsiOverviewDto, RsiRunDto } from "@nexbuild/platform-shared";
import { Alert, App, Button, Card, Col, Popconfirm, Row, Space, Spin, Table, Tag, Typography } from "antd";
import { useCallback, useEffect, useState } from "react";
import { evaluateRsiRun, fetchRsiOverview, promoteRsiRun, rollbackRsiArtifact, triggerRsiMine } from "../api";
import { formatDateTime, formatNumber, useReportError } from "../shared";

const STATUS_COLOR: Record<string, string> = {
	queued: "default",
	mining: "processing",
	proposed: "blue",
	evaluating: "processing",
	evaluated: "cyan",
	promoted: "green",
	rejected: "red",
	failed: "red",
	rolled_back: "orange",
};

function MetricCard({ title, value, hint }: { title: string; value: string; hint?: string }) {
	return (
		<Card size="small">
			<Typography.Text type="secondary">{title}</Typography.Text>
			<div style={{ fontSize: 24, fontWeight: 600, marginTop: 4 }}>{value}</div>
			{hint != null && <Typography.Text type="secondary">{hint}</Typography.Text>}
		</Card>
	);
}

export default function RsiPage() {
	const { message } = App.useApp();
	const report = useReportError();
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [days, setDays] = useState(7);
	const [data, setData] = useState<RsiOverviewDto | null>(null);
	const [busy, setBusy] = useState<string | null>(null);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const overview = await fetchRsiOverview(days);
			setData(overview);
			setLoadError(null);
		} catch (err) {
			setLoadError(report(err));
		} finally {
			setLoading(false);
		}
	}, [days, report]);

	useEffect(() => {
		void load();
	}, [load]);

	const runAction = async (key: string, action: () => Promise<unknown>, okText: string) => {
		setBusy(key);
		try {
			await action();
			message.success(okText);
			await load();
		} catch (err) {
			report(err);
		} finally {
			setBusy(null);
		}
	};

	if (loading && data == null) {
		return (
			<div style={{ padding: 64, textAlign: "center" }}>
				<Spin size="large" />
			</div>
		);
	}

	const clusterColumns = [
		{ title: "失败签名", dataIndex: "signature", key: "signature" },
		{
			title: "类别",
			dataIndex: "code",
			key: "code",
			width: 120,
			render: (code: string | null) => (code == null ? "—" : <Tag>{code}</Tag>),
		},
		{ title: "次数", dataIndex: "count", key: "count", width: 100 },
	];
	const artifactColumns = [
		{ title: "制品 kind", dataIndex: "kind", key: "kind" },
		{ title: "active 版本", dataIndex: "version", key: "version", width: 120 },
		{
			title: "灰度候选",
			key: "candidate",
			width: 200,
			render: (_: unknown, record: RsiArtifactViewDto) =>
				record.candidateVersion == null ? "—" : `v${record.candidateVersion}（${record.canaryPercent}%）`,
		},
		{ title: "来源", dataIndex: "source", key: "source", width: 100 },
		{ title: "更新时间", dataIndex: "updatedAt", key: "updatedAt", render: (value: string) => formatDateTime(value) },
		{
			title: "操作",
			key: "actions",
			width: 120,
			render: (_: unknown, record: RsiArtifactViewDto) =>
				record.candidateVersion == null ? (
					"—"
				) : (
					<Popconfirm
						title={`回滚 ${record.kind} 的灰度候选？`}
						onConfirm={() =>
							runAction(`rollback:${record.kind}`, () => rollbackRsiArtifact(record.kind), "已提交回滚任务")
						}
					>
						<Button size="small" danger loading={busy === `rollback:${record.kind}`}>
							回滚
						</Button>
					</Popconfirm>
				),
		},
	];
	const runColumns = [
		{
			title: "状态",
			dataIndex: "status",
			key: "status",
			width: 120,
			render: (status: string) => <Tag color={STATUS_COLOR[status] ?? "default"}>{status}</Tag>,
		},
		{ title: "时间", dataIndex: "createdAt", key: "createdAt", width: 180, render: (v: string) => formatDateTime(v) },
		{ title: "失败簇", dataIndex: "clusterCount", key: "clusterCount", width: 90 },
		{
			title: "摘要 / 提案",
			key: "summary",
			render: (_: unknown, record: RsiRunDto) => (
				<Space direction="vertical" size={2}>
					<span>{record.summary ?? "—"}</span>
					{record.proposal != null && record.proposal.patches.length > 0 && (
						<Typography.Text type="secondary">
							候选补丁：{record.proposal.patches.map((patch) => patch.kind).join("、")}
						</Typography.Text>
					)}
					{record.evalReport != null && (
						<Typography.Text type="secondary">
							评估结论：{record.evalReport.decision}（基线{" "}
							{(record.evalReport.baseline.passRate * 100).toFixed(0)}% → 候选{" "}
							{(record.evalReport.candidate.passRate * 100).toFixed(0)}%）
						</Typography.Text>
					)}
					{record.error != null && <Typography.Text type="danger">{record.error}</Typography.Text>}
				</Space>
			),
		},
		{
			title: "操作",
			key: "actions",
			width: 220,
			render: (_: unknown, record: RsiRunDto) => (
				<Space size={8}>
					{record.status === "proposed" && (
						<Button
							size="small"
							type="primary"
							loading={busy === `evaluate:${record.id}`}
							onClick={() =>
								runAction(`evaluate:${record.id}`, () => evaluateRsiRun(record.id), "已提交评估任务")
							}
						>
							评估
						</Button>
					)}
					{record.status === "evaluated" && record.evalReport?.decision === "promote" && (
						<Button
							size="small"
							type="primary"
							loading={busy === `promote:${record.id}`}
							onClick={() => runAction(`promote:${record.id}`, () => promoteRsiRun(record.id), "已提交晋升任务")}
						>
							晋升
						</Button>
					)}
				</Space>
			),
		},
	];

	const failureHint =
		data == null || data.totalOutcomes === 0
			? "暂无生成 outcome（worker 新版本上线后逐轮写入）"
			: `失败率 ${(data.failureRate * 100).toFixed(1)}%`;

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Alert
				type="info"
				showIcon
				message="RSI 飞轮（生成质量自改进）"
				description="生产 outcome 失败聚类 → LLM 提案最小策略补丁 → 基线与候选在固定评测集上配对评估（零回归 + 胜出才通过）→ 人工确认晋升为 active 制品或按百分比灰度 → 生产劣化自动回滚。需先在「平台设置」开启 rsi_enabled。"
			/>
			{loadError != null && <Alert type="error" showIcon message="加载失败" description={loadError} closable />}
			<Space wrap>
				<Button
					type="primary"
					loading={busy === "mine"}
					onClick={() => runAction("mine", () => triggerRsiMine(days), "已提交挖掘任务")}
				>
					触发失败挖掘与提案
				</Button>
				<Button onClick={() => setDays((current) => (current === 7 ? 30 : 7))}>窗口：近 {days} 天</Button>
				<Button onClick={() => void load()} loading={loading}>
					刷新
				</Button>
			</Space>
			<Row gutter={12}>
				<Col span={6}>
					<MetricCard
						title={`近 ${days} 天生成轮次`}
						value={formatNumber(data?.totalOutcomes ?? 0)}
						hint={failureHint}
					/>
				</Col>
				<Col span={6}>
					<MetricCard
						title="构建门分布"
						value={
							Object.entries(data?.buildGate ?? {})
								.map(([key, value]) => `${key}:${value}`)
								.join(" / ") || "—"
						}
					/>
				</Col>
				<Col span={6}>
					<MetricCard
						title="冒烟分布"
						value={
							Object.entries(data?.smoke ?? {})
								.map(([key, value]) => `${key}:${value}`)
								.join(" / ") || "—"
						}
					/>
				</Col>
				<Col span={6}>
					<MetricCard
						title="失败码分布"
						value={
							Object.entries(data?.outcomesByCode ?? {})
								.filter(([key]) => key !== "OK")
								.map(([key, value]) => `${key}:${value}`)
								.join(" / ") || "—"
						}
					/>
				</Col>
			</Row>
			<Card size="small" title="Top 失败簇">
				<Table<RsiClusterDto>
					size="small"
					rowKey="signature"
					dataSource={data?.topClusters ?? []}
					columns={clusterColumns}
					pagination={false}
				/>
			</Card>
			<Card size="small" title="策略制品（active / 灰度候选）">
				<Table<RsiArtifactViewDto>
					size="small"
					rowKey="kind"
					dataSource={data?.artifacts ?? []}
					columns={artifactColumns}
					pagination={false}
				/>
			</Card>
			<Card size="small" title="最近提案与评估">
				<Table<RsiRunDto>
					size="small"
					rowKey="id"
					dataSource={data?.runs ?? []}
					columns={runColumns}
					pagination={false}
				/>
			</Card>
		</Space>
	);
}
