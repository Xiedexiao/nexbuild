// Token 用量：GET /admin/token-usage?bucket=&user_id=（兼容 from/to 双参数，见 api.ts）
// → 汇总卡片（含缓存读取/写入/命中率）+ 按天趋势条 + 按模型/用户/项目表；bucket 切换 + 用户筛选。
import type { TokenUsageSummaryDto, UserDto } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import { Alert, Card, Col, Row, Segmented, Select, Space, Statistic, Table, Tooltip, Typography } from "antd";
import { useCallback, useEffect, useState } from "react";
import type { UsageBucket } from "../api";
import { fetchTokenUsage, fetchUsers } from "../api";
import { errorText, formatNumber, MONO_STYLE } from "../shared";

type UsageRow = {
	inputTokens: number;
	outputTokens: number;
	cacheReadTokens: number;
	cacheWriteTokens: number;
	turns: number;
};
type ModelRow = TokenUsageSummaryDto["byModel"][number];
type UserRow = TokenUsageSummaryDto["byUser"][number];
type ProjectRow = TokenUsageSummaryDto["byProject"][number];
type DayRow = TokenUsageSummaryDto["byDay"][number];

const BUCKET_OPTIONS: { label: string; value: UsageBucket }[] = [
	{ label: "日（24 小时）", value: "day" },
	{ label: "周（近 7 天）", value: "week" },
	{ label: "月（近 30 天）", value: "month" },
];

const fmt = (value: number) => formatNumber(value);

/** 缓存命中率 = 缓存读取 / (缓存读取 + 非缓存输入)；分母为 0 时不可计算。 */
function hitRate(row: UsageRow): string {
	const denominator = row.cacheReadTokens + row.inputTokens;
	if (denominator <= 0) return "—";
	return `${((row.cacheReadTokens / denominator) * 100).toFixed(1)}%`;
}

/** 汇总卡命中率：与表格列同一口径（分母为 0 显示 —，而不是误导性的 0%）。 */
function totalHitRate(data: TokenUsageSummaryDto | null | undefined): string {
	const read = data?.totalCacheReadTokens ?? 0;
	const denominator = read + (data?.totalInputTokens ?? 0);
	if (denominator <= 0) return "—";
	return `${((read / denominator) * 100).toFixed(1)}%`;
}

function tokenColumns<T extends UsageRow>(first: TableColumnsType<T>[number]): TableColumnsType<T> {
	return [
		first,
		{ title: "轮次", dataIndex: "turns", width: 80, align: "right" },
		{ title: "输入 Tokens", dataIndex: "inputTokens", width: 120, align: "right", render: fmt },
		{ title: "输出 Tokens", dataIndex: "outputTokens", width: 120, align: "right", render: fmt },
		{ title: "缓存读取", dataIndex: "cacheReadTokens", width: 110, align: "right", render: fmt },
		{ title: "缓存写入", dataIndex: "cacheWriteTokens", width: 110, align: "right", render: fmt },
		{
			title: (
				<Tooltip title="缓存命中率 = 缓存读取 / (缓存读取 + 输入)。越高说明 prompt 前缀复用越充分。">
					<span>命中率</span>
				</Tooltip>
			),
			key: "hitRate",
			width: 90,
			align: "right",
			render: (_, row) => hitRate(row),
		},
		{
			title: "合计",
			key: "total",
			width: 120,
			align: "right",
			render: (_, row) => fmt(row.inputTokens + row.outputTokens),
		},
	];
}

export default function UsagePage() {
	const [bucket, setBucket] = useState<UsageBucket>("day");
	const [userId, setUserId] = useState<string | undefined>();
	const [users, setUsers] = useState<UserDto[]>([]);
	const [data, setData] = useState<TokenUsageSummaryDto | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);

	// 用户筛选选项 best-effort：用户列表加载失败时退化为"全部用户"。
	useEffect(() => {
		let cancelled = false;
		fetchUsers({ limit: 200, offset: 0 })
			.then((result) => {
				if (!cancelled) setUsers(result.items);
			})
			.catch(() => {
				if (!cancelled) setUsers([]);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const summary = await fetchTokenUsage({ bucket, userId });
			setData(summary);
			setLoadError(null);
		} catch (err) {
			// List-load errors render inline (Alert); no transient message spam.
			setData(null);
			setLoadError(errorText(err));
		} finally {
			setLoading(false);
		}
	}, [bucket, userId]);

	useEffect(() => {
		void load();
	}, [load]);

	const modelColumns = tokenColumns<ModelRow>({
		title: "模型",
		key: "model",
		render: (_, row) => (
			<Space direction="vertical" size={0}>
				<span>{row.displayName}</span>
				<Typography.Text style={{ ...MONO_STYLE, fontSize: 11 }}>{row.modelId}</Typography.Text>
			</Space>
		),
	});
	const userColumns = tokenColumns<UserRow>({ title: "用户名", dataIndex: "username" });
	const projectColumns = tokenColumns<ProjectRow>({ title: "项目", dataIndex: "projectName" });

	const totalTokens = (data?.totalInputTokens ?? 0) + (data?.totalOutputTokens ?? 0);
	const selectedUser = users.find((user) => user.id === userId);
	const days = data?.byDay ?? [];
	const maxDayTotal = Math.max(1, ...days.map((day) => day.inputTokens + day.outputTokens));

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Space style={{ width: "100%", justifyContent: "space-between" }} wrap>
				<Typography.Text type="secondary">
					按生成轮次聚合的 Token 消耗（含 prompt 缓存维度）
					{selectedUser ? `（已筛选用户：${selectedUser.displayName ?? selectedUser.username}）` : ""}。
				</Typography.Text>
				<Space wrap>
					<Select
						placeholder="按用户筛选"
						allowClear
						showSearch
						optionFilterProp="label"
						style={{ width: 200 }}
						value={userId}
						onChange={(value) => setUserId(value)}
						options={users.map((user) => ({
							value: user.id,
							label: user.displayName ? `${user.displayName}（${user.username}）` : user.username,
						}))}
						notFoundContent="用户列表不可用"
					/>
					<Segmented<UsageBucket> value={bucket} onChange={(value) => setBucket(value)} options={BUCKET_OPTIONS} />
				</Space>
			</Space>

			{loadError != null && (
				<Alert type="error" showIcon message="Token 用量加载失败" description={loadError} closable />
			)}

			<Row gutter={[16, 16]}>
				<Col xs={12} md={8} xl={4}>
					<Card size="small" loading={loading && data == null}>
						<Statistic title="输入 Tokens" value={data?.totalInputTokens ?? 0} />
					</Card>
				</Col>
				<Col xs={12} md={8} xl={4}>
					<Card size="small" loading={loading && data == null}>
						<Statistic title="输出 Tokens" value={data?.totalOutputTokens ?? 0} />
					</Card>
				</Col>
				<Col xs={12} md={8} xl={4}>
					<Card size="small" loading={loading && data == null}>
						<Statistic
							title="缓存读取 Tokens"
							value={data?.totalCacheReadTokens ?? 0}
							valueStyle={{ color: "var(--nb-success)" }}
						/>
					</Card>
				</Col>
				<Col xs={12} md={8} xl={4}>
					<Card size="small" loading={loading && data == null}>
						<Statistic title="缓存写入 Tokens" value={data?.totalCacheWriteTokens ?? 0} />
					</Card>
				</Col>
				<Col xs={12} md={8} xl={4}>
					<Card size="small" loading={loading && data == null}>
						<Tooltip title="缓存命中率 = 缓存读取 / (缓存读取 + 输入)">
							<div>
								<Statistic
									title="缓存命中率"
									value={totalHitRate(data)}
									valueStyle={{ color: "var(--nb-accent-soft)" }}
								/>
							</div>
						</Tooltip>
					</Card>
				</Col>
				<Col xs={12} md={8} xl={4}>
					<Card size="small" loading={loading && data == null}>
						<Statistic title="合计 Tokens" value={totalTokens} valueStyle={{ color: "var(--nb-accent-soft)" }} />
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							{data?.byModel.length ?? 0} 模型 · {data?.byUser.length ?? 0} 用户 · {data?.byProject.length ?? 0}{" "}
							项目
						</Typography.Text>
					</Card>
				</Col>
			</Row>

			<Card size="small" title="按天趋势（UTC）" loading={loading && data == null}>
				{days.length === 0 && <Typography.Text type="secondary">所选区间没有用量记录。</Typography.Text>}
				<Space direction="vertical" size={6} style={{ width: "100%" }}>
					{days.map((day: DayRow) => {
						const dayTotal = day.inputTokens + day.outputTokens;
						return (
							<Space key={day.day} style={{ width: "100%" }} size={8}>
								<Typography.Text style={{ ...MONO_STYLE, fontSize: 12, width: 90 }}>{day.day}</Typography.Text>
								<div
									style={{
										flex: 1,
										height: 14,
										background: "var(--nb-soft-overlay)",
										borderRadius: 4,
										overflow: "hidden",
									}}
								>
									<div
										style={{
											width: `${Math.max(2, (dayTotal / maxDayTotal) * 100)}%`,
											height: "100%",
											background: "var(--nb-gradient)",
											borderRadius: 4,
										}}
									/>
								</div>
								<Typography.Text style={{ fontSize: 12, width: 220 }} type="secondary">
									{fmt(dayTotal)} tokens · {day.turns} 轮 · 命中 {hitRate(day)}
								</Typography.Text>
							</Space>
						);
					})}
				</Space>
			</Card>

			<Card size="small" title="按模型">
				<Table<ModelRow>
					rowKey={(row) => `${row.modelId}:${row.displayName}`}
					size="small"
					loading={loading}
					columns={modelColumns}
					dataSource={data?.byModel ?? []}
					pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 条` }}
				/>
			</Card>

			<Card size="small" title="按用户">
				<Table<UserRow>
					rowKey="userId"
					size="small"
					loading={loading}
					columns={userColumns}
					dataSource={data?.byUser ?? []}
					pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 条` }}
				/>
			</Card>

			<Card size="small" title="按项目">
				<Table<ProjectRow>
					rowKey="projectId"
					size="small"
					loading={loading}
					columns={projectColumns}
					dataSource={data?.byProject ?? []}
					pagination={{ pageSize: 10, showTotal: (t) => `共 ${t} 条` }}
				/>
			</Card>
		</Space>
	);
}
