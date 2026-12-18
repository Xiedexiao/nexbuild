// 发布管理：GET /admin/releases 全平台发布列表（项目名/slug/版本/状态/可见性/制品/运行时/创建人/时间/链接），
// 操作：回滚（superseded/offline → active）、下线（active → offline）、重启运行时（node 制品，F7）。
// 运行时的重启/回滚语义与用户端发布页一致，区别是这里跨项目，故每次都 reload 列表刷新状态。
import type { ReleaseDto, ReleaseRuntimeState, ReleaseState } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import { Alert, App, Button, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography } from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { absoluteUrl } from "../../../lib/rel-url";
import type { Page } from "../api";
import { fetchAdminReleases, offlineRelease, restartReleaseRuntime, rollbackRelease } from "../api";
import { formatDateTime, MONO_STYLE, serverPagination, useReportError } from "../shared";

const RELEASE_STATE_META: Record<ReleaseState, { label: string; color: string }> = {
	building: { label: "构建中", color: "processing" },
	pending_review: { label: "待审核", color: "warning" },
	active: { label: "线上", color: "success" },
	failed: { label: "失败", color: "error" },
	superseded: { label: "已取代", color: "default" },
	offline: { label: "已下线", color: "warning" },
	rejected: { label: "已驳回", color: "error" },
};

/** node 制品运行时的监管状态标签（running=绿 / starting=处理中 / failed=红 / stopped=默认）。 */
const RUNTIME_STATE_META: Record<ReleaseRuntimeState, { label: string; color: string; hint: string }> = {
	starting: { label: "启动中", color: "processing", hint: "运行时进程正在启动，等待健康检查通过" },
	running: { label: "运行中", color: "success", hint: "运行时进程健康，/apps/{slug} 与 /api 均可访问" },
	failed: { label: "异常", color: "error", hint: "运行时启动失败或健康检查未通过" },
	stopped: { label: "已停止", color: "default", hint: "运行时进程未运行（已下线或尚未拉起）" },
};

const VISIBILITY_META: Record<"private" | "public", { label: string; color: string }> = {
	private: { label: "私有", color: "default" },
	public: { label: "公开", color: "green" },
};

/**
 * 列表行视图：frozen ReleaseDto 已声明 visibility/runtimeState/runtimePort/runtimeError，
 * 但运行中的服务端可能是旧构建（字段缺失），故本地按可选读取，缺失一律渲染 “—”。
 */
type ReleaseRowView = Omit<ReleaseDto, "visibility" | "runtimeState" | "runtimePort" | "runtimeError"> & {
	visibility?: "private" | "public" | null;
	runtimeState?: ReleaseRuntimeState | null;
	runtimePort?: number | null;
	runtimeError?: string | null;
};

/**
 * 仅 node 制品有受管运行时，且服务端只接受 active 版本的重启（其余状态返回 409 CONFLICT），
 * UI 启用条件与之对齐，避免必然失败的请求。
 */
function canRestartRuntime(row: ReleaseRowView): boolean {
	return row.artifactKind === "node" && row.state === "active";
}

export default function ReleasesPage() {
	const navigate = useNavigate();
	const { message } = App.useApp();
	const report = useReportError();

	const [page, setPage] = useState<Page<ReleaseDto>>({ items: [], total: null });
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [limit, setLimit] = useState(20);
	const [offset, setOffset] = useState(0);
	const [reloadKey, setReloadKey] = useState(0);
	const [actingId, setActingId] = useState<string | null>(null);
	const [runtimeActingId, setRuntimeActingId] = useState<string | null>(null);
	const [stateFilter, setStateFilter] = useState<ReleaseState | undefined>();

	const reload = useCallback(() => setReloadKey((key) => key + 1), []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 仅作手动刷新触发器，不在 effect 体内读取
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		fetchAdminReleases({ limit, offset, state: stateFilter })
			.then((result) => {
				if (cancelled) return;
				setPage(result);
				setLoadError(null);
			})
			.catch((err) => {
				if (cancelled) return;
				setPage({ items: [], total: null });
				setLoadError(report(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [limit, offset, stateFilter, reloadKey, report]);

	// state 过滤为双保险：state 参数不在冻结契约内，服务端未实现时在已加载页内本地过滤兜底。
	const items = useMemo(
		() => (stateFilter ? page.items.filter((row) => row.state === stateFilter) : page.items),
		[page.items, stateFilter],
	);

	const onRollback = async (row: ReleaseRowView) => {
		setActingId(row.id);
		try {
			await rollbackRelease(row.id);
			message.success(`已回滚到 ${row.version}`);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setActingId(null);
		}
	};

	const onOffline = async (row: ReleaseRowView) => {
		setActingId(row.id);
		try {
			await offlineRelease(row.id);
			message.success(`${row.version} 已下线`);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setActingId(null);
		}
	};

	const onRestartRuntime = async (row: ReleaseRowView) => {
		setRuntimeActingId(row.id);
		try {
			await restartReleaseRuntime(row.id);
			message.success(`已请求重启 ${row.version} 的运行时，状态刷新后可查看进度`);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setRuntimeActingId(null);
		}
	};

	const columns: TableColumnsType<ReleaseRowView> = [
		{
			title: "项目",
			key: "project",
			width: 220,
			render: (_, row) => (
				<Space direction="vertical" size={0}>
					<Typography.Text strong>{row.projectName ?? "—"}</Typography.Text>
					{row.projectSlug ? (
						<Typography.Text type="secondary" style={{ fontSize: 12 }}>
							/{row.projectSlug}
						</Typography.Text>
					) : null}
				</Space>
			),
		},
		{
			title: "版本",
			key: "version",
			width: 120,
			render: (_, row) => (
				<Space direction="vertical" size={0}>
					<Typography.Text>{row.version}</Typography.Text>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						#{row.releaseSeq}
					</Typography.Text>
				</Space>
			),
		},
		{
			title: "状态",
			dataIndex: "state",
			width: 100,
			render: (state: ReleaseState) => {
				const meta = RELEASE_STATE_META[state];
				return <Tag color={meta?.color ?? "default"}>{meta?.label ?? state}</Tag>;
			},
		},
		{
			title: "可见性",
			dataIndex: "visibility",
			width: 100,
			render: (visibility: ReleaseRowView["visibility"]) => {
				const meta = visibility === "public" || visibility === "private" ? VISIBILITY_META[visibility] : null;
				if (meta === null) return "—";
				return (
					<Tooltip title={visibility === "public" ? "发布快照对应用市场可见" : "仅项目所有者可访问"}>
						<Tag color={meta.color}>{meta.label}</Tag>
					</Tooltip>
				);
			},
		},
		{
			title: "制品",
			dataIndex: "artifactKind",
			width: 100,
			render: (value: string | null) =>
				value === "static" ? (
					<Tag>静态</Tag>
				) : value === "node" ? (
					<Tag color="geekblue">Node 服务</Tag>
				) : value ? (
					<Tag>{value}</Tag>
				) : (
					"—"
				),
		},
		{
			title: "运行时",
			key: "runtime",
			width: 170,
			render: (_, row) => {
				if (row.artifactKind !== "node") return "—";
				const runtime = row.runtimeState;
				const meta = runtime != null ? RUNTIME_STATE_META[runtime] : null;
				if (meta == null) return "—";
				const port = row.runtimePort != null ? `端口 ${row.runtimePort}` : null;
				const tooltip = (
					<Space direction="vertical" size={2}>
						<span>{meta.hint}</span>
						{row.runtimeError ? <span>{`错误：${row.runtimeError}`}</span> : null}
						{port ? <span>{port}</span> : null}
					</Space>
				);
				return (
					<Tooltip title={tooltip}>
						<Space direction="vertical" size={0}>
							<Tag color={meta.color}>{meta.label}</Tag>
							{port ? (
								<Typography.Text type="secondary" style={{ fontSize: 12 }}>
									{port}
								</Typography.Text>
							) : null}
						</Space>
					</Tooltip>
				);
			},
		},
		{
			title: "源码摘要",
			dataIndex: "sourceDigest",
			width: 150,
			render: (value: string | null) =>
				value ? (
					<Tooltip title={value}>
						<Typography.Text style={MONO_STYLE} copyable={{ text: value }}>
							{value.length > 12 ? `${value.slice(0, 12)}…` : value}
						</Typography.Text>
					</Tooltip>
				) : (
					"—"
				),
		},
		{
			title: "创建人",
			dataIndex: "createdBy",
			width: 140,
			ellipsis: true,
			render: (value: string | null) => value ?? "—",
		},
		{ title: "创建时间", dataIndex: "createdAt", width: 170, render: formatDateTime },
		{ title: "发布时间", dataIndex: "publishedAt", width: 170, render: formatDateTime },
		{
			title: "链接",
			key: "url",
			width: 170,
			render: (_, row) => {
				// 地址 = /apps/{slug}，slug 在项目创建时定死：版本切换/回滚/下线都不改变它。
				// 展示为根相对路径（可读）；复制时 absoluteUrl 按文档 base（挂载点）解析为带反代前缀的绝对 URL。
				const path = row.projectSlug ? `/apps/${row.projectSlug}` : null;
				if (path === null) return "—";
				return (
					<Tooltip
						title={
							row.state === "active"
								? "公网地址：首次发布时确定，不随版本切换改变"
								: "地址已保留；当前版本未上线，访问返回下线页"
						}
					>
						<Typography.Text copyable={{ text: absoluteUrl(path) }} style={{ fontSize: 12 }}>
							{path}
						</Typography.Text>
					</Tooltip>
				);
			},
		},
		{
			title: "操作",
			key: "actions",
			width: 210,
			render: (_, row) => {
				const canRollback = row.state === "superseded" || row.state === "offline";
				const canOffline = row.state === "active";
				const canRestart = canRestartRuntime(row);
				return (
					<Space size={0}>
						<Popconfirm
							title={`回滚到 ${row.version}？`}
							description="该版本将切换为线上，当前线上版本被取代。"
							okText="回滚"
							cancelText="取消"
							disabled={!canRollback}
							onConfirm={() => void onRollback(row)}
						>
							<Button type="link" size="small" disabled={!canRollback} loading={actingId === row.id}>
								回滚
							</Button>
						</Popconfirm>
						<Popconfirm
							title={`下线 ${row.version}？`}
							description="下线后 /apps/{slug} 将不可访问，node 运行时进程一并停止，项目回到未发布状态。"
							okText="下线"
							cancelText="取消"
							okButtonProps={{ danger: true }}
							disabled={!canOffline}
							onConfirm={() => void onOffline(row)}
						>
							<Button type="link" size="small" danger disabled={!canOffline}>
								下线
							</Button>
						</Popconfirm>
						<Popconfirm
							title={`重启 ${row.version} 的运行时？`}
							description="worker 结束现有进程并按该制品重新拉起；健康检查通过前 /apps/{slug} 短暂不可用。仅线上 node 版本可重启。"
							okText="重启"
							cancelText="取消"
							disabled={!canRestart}
							onConfirm={() => void onRestartRuntime(row)}
						>
							<Button type="link" size="small" disabled={!canRestart} loading={runtimeActingId === row.id}>
								重启运行时
							</Button>
						</Popconfirm>
						<Tooltip
							title={
								row.projectSlug
									? "到发布与运行页管理该应用的容器（上线/下线/删除/删卷）"
									: "该发布没有可用的项目 slug"
							}
						>
							<Button
								type="link"
								size="small"
								disabled={!row.projectSlug}
								onClick={() => {
									if (row.projectSlug) navigate(`/admin/deployments?q=${encodeURIComponent(row.projectSlug)}`);
								}}
							>
								容器
							</Button>
						</Tooltip>
					</Space>
				);
			},
		},
	];

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Space style={{ width: "100%", justifyContent: "space-between" }} wrap>
				<Typography.Text type="secondary">
					全平台发布记录。回滚仅适用于「已取代 / 已下线」版本；下线仅适用于「线上」版本；重启运行时仅适用于线上
					Node 版本（worker 重建受管进程）。
				</Typography.Text>
				<Select<ReleaseState | "all">
					value={stateFilter ?? "all"}
					onChange={(value) => {
						setStateFilter(value === "all" ? undefined : value);
						setOffset(0);
					}}
					style={{ width: 150 }}
					options={[
						{ value: "all" as const, label: "全部状态" },
						...(Object.keys(RELEASE_STATE_META) as ReleaseState[]).map((state) => ({
							value: state,
							label: RELEASE_STATE_META[state].label,
						})),
					]}
				/>
			</Space>
			{loadError != null && (
				<Alert type="error" showIcon message="发布列表加载失败" description={loadError} closable />
			)}
			<Table<ReleaseRowView>
				rowKey="id"
				size="middle"
				loading={loading}
				columns={columns}
				dataSource={items}
				scroll={{ x: 1800 }}
				pagination={serverPagination(page.total, offset, limit, page.items.length, (nextOffset, nextLimit) => {
					setLimit(nextLimit);
					setOffset(nextOffset);
				})}
			/>
		</Space>
	);
}
