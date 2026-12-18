import { openExternal } from "../../../lib/embed-bridge";
// 发布审核：构建完成（pending_review）的发布版本在此由管理员通过或驳回。
// 通过 = 激活版本 + 交接部署（docker）/运行时（process），公开应用随之上架应用市场；
// 驳回 = 记录原因（release.reviewNote），属主在时间线与发布页签可见。
// 列表复用 GET /admin/releases?state=，默认只看待审核，可切到全部/已驳回查看历史。
// 审核增强：每行展示源码快照对应预览的最近冒烟结果（latestSmoke）、构建日志抽屉（buildLog），
// 以及「预览」按钮（POST /projects/:id/preview，源码快照预览而非构建产物；admin 走 user 路由放行）。

import {
	AuditOutlined,
	CheckOutlined,
	CloseOutlined,
	EyeOutlined,
	FileTextOutlined,
	ReloadOutlined,
} from "@ant-design/icons";
import type { ReleaseDto, ReleaseState } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import { App, Button, Drawer, Input, Modal, Popconfirm, Select, Space, Table, Tag, Tooltip, Typography } from "antd";
import { useCallback, useEffect, useState } from "react";
import { relUrl } from "../../../lib/rel-url";
import type { Page } from "../api";
import { type AdminReleaseListItem, fetchAdminReleases, reviewRelease, startProjectPreview } from "../api";
import { RELEASE_STATE_LABEL } from "../deployment-meta";
import { formatDateTime, MONO_STYLE, serverPagination, useReportError } from "../shared";

const STATE_FILTERS: { value: ReleaseState | "all"; label: string }[] = [
	{ value: "pending_review", label: "待审核" },
	{ value: "rejected", label: "已驳回" },
	{ value: "all", label: "全部" },
];

export default function ReviewsPage() {
	const { message } = App.useApp();
	const report = useReportError();

	const [stateFilter, setStateFilter] = useState<ReleaseState | "all">("pending_review");
	const [page, setPage] = useState<Page<AdminReleaseListItem>>({ items: [], total: null });
	const [loading, setLoading] = useState(false);
	const [limit, setLimit] = useState(20);
	const [offset, setOffset] = useState(0);
	const [actingId, setActingId] = useState<string | null>(null);
	const [rejectTarget, setRejectTarget] = useState<AdminReleaseListItem | null>(null);
	const [rejectNote, setRejectNote] = useState("");
	const [previewingId, setPreviewingId] = useState<string | null>(null);
	const [logTarget, setLogTarget] = useState<AdminReleaseListItem | null>(null);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			setPage(
				await fetchAdminReleases({
					limit,
					offset,
					state: stateFilter === "all" ? undefined : stateFilter,
				}),
			);
		} catch (err) {
			report(err);
		} finally {
			setLoading(false);
		}
	}, [limit, offset, stateFilter, report]);

	useEffect(() => {
		void load();
	}, [load]);

	const onApprove = useCallback(
		async (release: AdminReleaseListItem) => {
			setActingId(release.id);
			try {
				await reviewRelease(release.id, { action: "approve" });
				message.success(
					`${release.projectName ?? release.projectSlug ?? "项目"} ${release.version} 已通过审核并上线`,
				);
				await load();
			} catch (err) {
				report(err);
			} finally {
				setActingId(null);
			}
		},
		[message, report, load],
	);

	const onReject = useCallback(async () => {
		if (rejectTarget === null) return;
		setActingId(rejectTarget.id);
		try {
			await reviewRelease(rejectTarget.id, { action: "reject", note: rejectNote.trim() || undefined });
			message.success(`${rejectTarget.version} 已驳回`);
			setRejectTarget(null);
			setRejectNote("");
			await load();
		} catch (err) {
			report(err);
		} finally {
			setActingId(null);
		}
	}, [rejectTarget, rejectNote, message, report, load]);

	// 审核页预览：以 release.sourceSnapshotId 发起源码快照预览（非构建产物），拿到 url 后新窗口打开。
	const onPreview = useCallback(
		async (release: AdminReleaseListItem) => {
			if (release.sourceSnapshotId === null) return;
			setPreviewingId(release.id);
			try {
				const preview = await startProjectPreview(release.projectId, release.sourceSnapshotId);
				// preview.url 与兜底均为根相对 /preview/{id}/，经 relUrl 相对化后 window.open（浏览器按文档 base 解析）。
				openExternal(relUrl(preview.url ?? `/preview/${preview.id}/`));
				message.success(
					preview.state === "ready"
						? "预览已就绪，已在新窗口打开"
						: "源码快照预览启动中（首次约 1-2 分钟），已在新窗口打开，稍后刷新即可",
				);
			} catch (err) {
				report(err);
			} finally {
				setPreviewingId(null);
			}
		},
		[message, report],
	);

	const columns: TableColumnsType<AdminReleaseListItem> = [
		{
			title: "项目",
			key: "project",
			render: (_, row) => (
				<Space direction="vertical" size={0}>
					<Typography.Text strong>{row.projectName ?? row.projectId}</Typography.Text>
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						{row.projectSlug ?? "—"}
					</Typography.Text>
				</Space>
			),
		},
		{ title: "版本", dataIndex: "version", key: "version", width: 110 },
		{
			title: "可见性",
			dataIndex: "visibility",
			key: "visibility",
			width: 90,
			render: (visibility: string) => (visibility === "public" ? <Tag color="green">公开</Tag> : <Tag>私有</Tag>),
		},
		{
			title: "状态",
			dataIndex: "state",
			key: "state",
			width: 100,
			render: (state: ReleaseState) => (
				<Tag color={state === "pending_review" ? "warning" : undefined}>{RELEASE_STATE_LABEL[state] ?? state}</Tag>
			),
		},
		{
			title: "冒烟",
			key: "latestSmoke",
			width: 90,
			render: (_, row) => {
				const smoke = row.latestSmoke;
				if (smoke === undefined || smoke.status === "pending") return "—";
				if (smoke.status === "passed") return <Tag color="green">通过</Tag>;
				if (smoke.status === "skipped") return <Tag>跳过</Tag>;
				const errors = smoke.errors ?? [];
				return (
					<Tooltip
						title={
							<Space direction="vertical" size={2}>
								<span>{`检查于 ${formatDateTime(smoke.checkedAt)}`}</span>
								{errors.length === 0 ? (
									<span>无错误明细</span>
								) : (
									errors.map((entry) => (
										<span
											key={entry}
											style={{
												display: "block",
												maxWidth: 360,
												overflow: "hidden",
												textOverflow: "ellipsis",
												whiteSpace: "nowrap",
											}}
										>
											{entry.length > 120 ? `${entry.slice(0, 120)}…` : entry}
										</span>
									))
								)}
							</Space>
						}
					>
						<Tag color="red" style={{ cursor: "help" }}>
							失败
						</Tag>
					</Tooltip>
				);
			},
		},
		{ title: "申请人", dataIndex: "createdBy", key: "createdBy", width: 130 },
		{
			title: "提交时间",
			dataIndex: "createdAt",
			key: "createdAt",
			width: 170,
			render: (value: string) => formatDateTime(value),
		},
		{
			title: "发布说明",
			dataIndex: "notes",
			key: "notes",
			render: (notes: string | null) =>
				notes !== null && notes !== "" ? (
					<Tooltip title={notes}>
						<Typography.Text type="secondary" ellipsis style={{ maxWidth: 260, display: "inline-block" }}>
							{notes}
						</Typography.Text>
					</Tooltip>
				) : (
					"—"
				),
		},
		{
			title: "操作",
			key: "actions",
			width: 230,
			render: (_, row) => {
				// 预览/日志入口对所有状态可用：预览仅在有源码快照时展示，日志始终可查（空日志在抽屉内提示）。
				const extras = (
					<>
						{row.sourceSnapshotId !== null && (
							<Tooltip title="源码快照预览（非构建产物）">
								<Button
									size="small"
									icon={<EyeOutlined />}
									loading={previewingId === row.id}
									onClick={() => void onPreview(row)}
								>
									预览
								</Button>
							</Tooltip>
						)}
						<Button size="small" icon={<FileTextOutlined />} onClick={() => setLogTarget(row)}>
							日志
						</Button>
					</>
				);
				if (row.state === "pending_review") {
					return (
						<Space size={4} wrap>
							<Popconfirm
								title={`通过 ${row.version} 的发布审核？`}
								description="通过后立即激活部署；公开应用将上架应用市场。"
								okText="通过"
								cancelText="取消"
								onConfirm={() => void onApprove(row)}
							>
								<Button size="small" type="primary" icon={<CheckOutlined />} loading={actingId === row.id}>
									通过
								</Button>
							</Popconfirm>
							<Button
								size="small"
								danger
								icon={<CloseOutlined />}
								onClick={() => {
									setRejectNote("");
									setRejectTarget(row);
								}}
							>
								驳回
							</Button>
							{extras}
						</Space>
					);
				}
				if (row.state === "rejected") {
					return (
						<Space size={4} wrap>
							<Typography.Text type="secondary" style={{ fontSize: 12 }}>
								{row.reviewNote !== null && row.reviewNote !== "" ? row.reviewNote : "未填写原因"}
							</Typography.Text>
							{extras}
						</Space>
					);
				}
				return (
					<Space size={4} wrap>
						{extras}
					</Space>
				);
			},
		},
	];

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Space>
				<AuditOutlined />
				<Typography.Text>
					构建完成的发布版本需管理员审核：通过即激活部署并（公开应用）上架应用市场，驳回需填写原因。
				</Typography.Text>
				<Select
					value={stateFilter}
					style={{ width: 120 }}
					options={STATE_FILTERS}
					onChange={(value) => {
						setStateFilter(value);
						setOffset(0);
					}}
				/>
				<Button icon={<ReloadOutlined />} onClick={() => void load()} loading={loading}>
					刷新
				</Button>
			</Space>
			<Table<ReleaseDto>
				rowKey="id"
				loading={loading}
				columns={columns}
				dataSource={page.items}
				pagination={serverPagination(page.total, offset, limit, page.items.length, (nextOffset, nextLimit) => {
					setOffset(nextOffset);
					setLimit(nextLimit);
				})}
			/>
			<Modal
				title={`驳回 ${rejectTarget?.version ?? ""}`}
				open={rejectTarget !== null}
				onOk={() => void onReject()}
				onCancel={() => setRejectTarget(null)}
				okText="驳回"
				okButtonProps={{ danger: true }}
				cancelText="取消"
				destroyOnHidden
			>
				<Input.TextArea
					rows={3}
					maxLength={2000}
					placeholder="驳回原因（会展示给申请人）"
					value={rejectNote}
					onChange={(event) => setRejectNote(event.target.value)}
				/>
			</Modal>
			<Drawer
				title={`构建日志 · ${logTarget?.projectName ?? logTarget?.projectId ?? ""} ${logTarget?.version ?? ""}`}
				width={720}
				open={logTarget !== null}
				onClose={() => setLogTarget(null)}
				destroyOnHidden
			>
				{logTarget?.buildLog ? (
					<pre
						style={{
							...MONO_STYLE,
							margin: 0,
							maxHeight: "72vh",
							overflow: "auto",
							whiteSpace: "pre-wrap",
							wordBreak: "break-word",
							lineHeight: 1.6,
						}}
					>
						{logTarget.buildLog}
					</pre>
				) : (
					<Typography.Text type="secondary">无日志</Typography.Text>
				)}
			</Drawer>
		</Space>
	);
}
