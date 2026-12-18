// B4：我的预览（配额自助管理）。
// GET /previews（当前用户的全部预览，含项目名/状态/最近心跳）+ 逐行 POST /previews/:id/stop。
// 入口有二：预览页签工具条/空态的「我的预览」按钮（主动），以及启动预览 429 QUOTA_EXCEEDED 时的
// 错误提示按钮（被动）。端点缺失（旧服务端 404）时抽屉内联提示，不影响预览本身。
import { DeleteOutlined, LinkOutlined, ReloadOutlined } from "@ant-design/icons";
import { Alert, App, Button, Drawer, Empty, List, Popconfirm, Space, Spin, Tag, Tooltip, Typography } from "antd";
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../../../api/client";
import type { PreviewListItemDto } from "../../../api/resources";
import { listPreviews, stopPreview } from "../../../api/resources";
import { relUrl } from "../../../lib/rel-url";
import { errorText, relativeTime } from "../util";

export interface PreviewManagerDrawerProps {
	open: boolean;
	onClose: () => void;
	/** 当前工作台的预览 id：高亮该行，停掉后通知父级同步状态。 */
	currentPreviewId?: string | null;
	onStopped?: (previewId: string) => void;
}

const PREVIEW_STATE_META: Record<string, { label: string; color: string }> = {
	starting: { label: "启动中", color: "processing" },
	ready: { label: "就绪", color: "success" },
	stopped: { label: "已停止", color: "default" },
	failed: { label: "失败", color: "error" },
};

function shortId(id: string): string {
	return id.slice(0, 8);
}

export function PreviewManagerDrawer({ open, onClose, currentPreviewId, onStopped }: PreviewManagerDrawerProps) {
	const { message } = App.useApp();
	const [previews, setPreviews] = useState<PreviewListItemDto[] | null>(null);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<{ text: string; missing: boolean } | null>(null);
	const [stoppingId, setStoppingId] = useState<string | null>(null);
	const [nonce, setNonce] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: nonce 仅作手动刷新触发器
	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		setLoading(true);
		listPreviews()
			.then((rows) => {
				if (cancelled) return;
				setPreviews(rows);
				setLoadError(null);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setPreviews([]);
				setLoadError({
					text:
						err instanceof ApiError && err.status === 404
							? "服务端未提供 /previews（404）：预览列表端点可能尚未部署（旧构建）。"
							: errorText(err),
					missing: err instanceof ApiError && err.status === 404,
				});
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [open, nonce]);

	const onStop = useCallback(
		async (row: PreviewListItemDto) => {
			setStoppingId(row.id);
			try {
				await stopPreview(row.id);
				message.success("已停止该预览，配额已释放");
				onStopped?.(row.id);
				setNonce((value) => value + 1);
			} catch (err) {
				message.error(`停止预览失败：${errorText(err)}`);
			} finally {
				setStoppingId(null);
			}
		},
		[message, onStopped],
	);

	return (
		<Drawer
			title="我的预览"
			width={520}
			open={open}
			onClose={onClose}
			destroyOnHidden
			extra={
				<Button icon={<ReloadOutlined />} loading={loading} onClick={() => setNonce((value) => value + 1)}>
					刷新
				</Button>
			}
		>
			<Space direction="vertical" size={12} style={{ width: "100%" }}>
				<Typography.Text type="secondary" style={{ fontSize: 12 }}>
					预览占用配额；不再使用的预览可在此停止（空闲 30 分钟也会自动回收）。当前项目同时只保留一个预览。
				</Typography.Text>
				{loadError !== null && (
					<Alert
						showIcon
						type={loadError.missing ? "warning" : "error"}
						message="预览列表不可用"
						description={loadError.text}
					/>
				)}
				{loading && previews === null ? (
					<div style={{ textAlign: "center", padding: 24 }}>
						<Spin />
					</div>
				) : null}
				{loadError === null && previews !== null && previews.length === 0 ? (
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="当前没有预览占用配额" />
				) : null}
				{(previews ?? []).length > 0 ? (
					<List
						size="small"
						dataSource={previews ?? []}
						renderItem={(row) => {
							const meta = PREVIEW_STATE_META[row.state] ?? { label: row.state, color: "default" };
							const isCurrent = currentPreviewId != null && row.id === currentPreviewId;
							return (
								<List.Item
									style={{ background: isCurrent ? "rgba(99, 102, 241, 0.16)" : undefined, paddingInline: 12 }}
									actions={[
										<Tooltip key="open" title={row.state === "ready" ? "在新窗口打开" : "预览未就绪"}>
											<Button
												size="small"
												type="text"
												icon={<LinkOutlined />}
												disabled={row.state !== "ready"}
												href={relUrl(row.url ?? `/preview/${row.id}/`)}
												target="_blank"
												aria-label="打开预览"
											/>
										</Tooltip>,
										<Popconfirm
											key="stop"
											title="停止该预览？"
											description="停止后释放配额；需要时可在对应项目重新启动。"
											okText="停止"
											okButtonProps={{ danger: true }}
											cancelText="取消"
											onConfirm={() => void onStop(row)}
										>
											<Button
												size="small"
												type="text"
												danger
												icon={<DeleteOutlined />}
												loading={stoppingId === row.id}
												aria-label="停止预览"
											/>
										</Popconfirm>,
									]}
								>
									<Space direction="vertical" size={0} style={{ minWidth: 0 }}>
										<Space size={6} wrap>
											<Typography.Text strong style={{ fontSize: 13 }}>
												{row.projectName ?? row.projectSlug ?? `预览 ${shortId(row.id)}`}
											</Typography.Text>
											{isCurrent && <Tag color="blue">当前项目</Tag>}
										</Space>
										<Space size={6} wrap>
											<Tag color={meta.color}>{meta.label}</Tag>
											<Typography.Text type="secondary" style={{ fontSize: 12 }}>
												最近心跳 {relativeTime(row.lastHeartbeatAt)}
											</Typography.Text>
										</Space>
										{row.error != null && row.error !== "" ? (
											<Typography.Text type="danger" style={{ fontSize: 12 }}>
												{row.error}
											</Typography.Text>
										) : null}
									</Space>
								</List.Item>
							);
						}}
					/>
				) : null}
			</Space>
		</Drawer>
	);
}
