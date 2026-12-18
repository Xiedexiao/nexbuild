// 工作台会话切换器（F6）：GET /projects/:id/conversations 列表（状态/消息数/更新时间）、
// 切换会话（重新订阅事件流）、复制会话（按 sequence 分支）、归档会话。
// B5：归档可逆 —— ?includeArchived=1 展示已归档分支并逐行「恢复」（POST /conversations/:id/unarchive）。
import {
	CopyOutlined,
	DownOutlined,
	HistoryOutlined,
	InboxOutlined,
	MoreOutlined,
	ReloadOutlined,
	UndoOutlined,
} from "@ant-design/icons";
import type { ConversationDto, ConversationSummaryDto } from "@nexbuild/platform-shared";
import {
	App,
	Button,
	Dropdown,
	Empty,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Popover,
	Spin,
	Switch,
	Tag,
	Tooltip,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { ApiError } from "../../../api/client";
import { archiveConversation, copyConversation, listConversations, restoreConversation } from "../../../api/resources";
import { conversationStatusLabel, errorText, relativeTime } from "../util";

export interface ConversationSwitcherProps {
	projectId: string;
	/** 当前订阅的会话（加载中可能为 null）。 */
	conversation: ConversationDto | null;
	/** 顶栏展示的标题（会话标题优先，回退项目名）。 */
	displayTitle: string;
	onSwitch: (conversationId: string) => void;
}

function shortId(id: string): string {
	return id.slice(0, 8);
}

/** 会话状态 → Tag 颜色（标签文案复用 conversationStatusLabel）。 */
function statusColor(status: string): string {
	switch (status) {
		case "queued":
			return "processing";
		case "running":
			return "processing";
		case "waiting_user":
			return "gold";
		case "failed":
			return "error";
		default:
			return "default";
	}
}

export function ConversationSwitcher({ projectId, conversation, displayTitle, onSwitch }: ConversationSwitcherProps) {
	const { message } = App.useApp();
	const [open, setOpen] = useState(false);
	const [conversations, setConversations] = useState<ConversationSummaryDto[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	/** B5：是否在列表中包含已归档分支（服务端 ?includeArchived=1）。 */
	const [includeArchived, setIncludeArchived] = useState(false);
	const [restoringId, setRestoringId] = useState<string | null>(null);
	const [copyOpen, setCopyOpen] = useState(false);
	const [copyDefault, setCopyDefault] = useState(0);
	const [copying, setCopying] = useState(false);
	const [copyForm] = Form.useForm<{ fromSequence: number; title?: string }>();

	const currentId = conversation?.id ?? null;
	const currentLatest = conversation?.latestSequence ?? 0;

	const load = useCallback(async () => {
		try {
			setConversations(await listConversations(projectId, { includeArchived }));
			setLoadError(null);
		} catch (err) {
			setLoadError(errorText(err));
		}
	}, [projectId, includeArchived]);

	useEffect(() => {
		void load();
	}, [load]);

	// 会话切换/复制后刷新列表（消息数与更新时间随之变化）。
	// biome-ignore lint/correctness/useExhaustiveDependencies: currentId is an intentional refresh trigger
	useEffect(() => {
		void load();
	}, [currentId, load]);

	// Modal 打开后再写入默认值，避免 useForm 未连接告警；默认 = 当前会话最新 sequence。
	useEffect(() => {
		if (copyOpen) copyForm.setFieldsValue({ fromSequence: copyDefault, title: "" });
	}, [copyOpen, copyDefault, copyForm]);

	const current = (conversations ?? []).find((item) => item.id === currentId) ?? null;
	// 列表尚未加载完成时用当前会话自身的信息回退，避免顶栏只显示项目名。
	const currentLabel = conversation?.title || current?.title || displayTitle;
	const currentStatus = current?.status ?? conversation?.status ?? null;

	const openCopy = useCallback(
		(target: ConversationSummaryDto | null) => {
			setCopyDefault(target?.latestSequence ?? currentLatest);
			setOpen(false);
			setCopyOpen(true);
		},
		[currentLatest],
	);

	const submitCopy = useCallback(async () => {
		if (currentId === null) return;
		let values: { fromSequence: number; title?: string };
		try {
			values = await copyForm.validateFields();
		} catch {
			return; // 校验不通过，Modal 保持打开
		}
		setCopying(true);
		try {
			const created = await copyConversation(currentId, {
				fromSequence: typeof values.fromSequence === "number" ? values.fromSequence : undefined,
				title: values.title?.trim() ? values.title.trim() : undefined,
			});
			setCopyOpen(false);
			message.success("已复制会话，正在切换到新分支");
			await load();
			onSwitch(created.id);
		} catch (err) {
			message.error(`复制会话失败：${errorText(err)}`);
		} finally {
			setCopying(false);
		}
	}, [currentId, copyForm, message, load, onSwitch]);

	const onArchive = useCallback(
		async (target: ConversationSummaryDto) => {
			try {
				await archiveConversation(target.id);
				message.success("会话已归档");
				const next = await listConversations(projectId, { includeArchived });
				setConversations(next);
				setLoadError(null);
				// 归档的是当前会话 → 切到列表中的第一条；没有剩余会话则保持（工作台会提示）。
				if (target.id === currentId && next.length > 0) onSwitch(next[0]!.id);
			} catch (err) {
				message.error(`归档会话失败：${errorText(err)}`);
			}
		},
		[projectId, currentId, message, onSwitch, includeArchived],
	);

	/** B5：恢复已归档会话（POST /conversations/:id/unarchive）。 */
	const onRestore = useCallback(
		async (target: ConversationSummaryDto) => {
			setRestoringId(target.id);
			try {
				await restoreConversation(target.id);
				message.success("会话已恢复");
				await load();
			} catch (err) {
				if (err instanceof ApiError && err.status === 404) {
					message.error("恢复接口不可用（服务端旧构建），请稍后重试");
				} else {
					message.error(`恢复会话失败：${errorText(err)}`);
				}
			} finally {
				setRestoringId(null);
			}
		},
		[message, load],
	);

	const panel = (
		<div className="nb-conv-panel">
			<div className="nb-conv-panel-head">
				<span>会话列表</span>
				<Tooltip title="显示已归档的分支，可逐条恢复">
					<span
						style={{
							fontSize: 12,
							color: "var(--nb-text-2)",
							display: "inline-flex",
							alignItems: "center",
							gap: 4,
						}}
					>
						含已归档
						<Switch
							size="small"
							checked={includeArchived}
							onChange={(next) => {
								setIncludeArchived(next);
								setConversations(null);
							}}
							aria-label="包含已归档会话"
						/>
					</span>
				</Tooltip>
				<Button
					size="small"
					type="text"
					icon={<ReloadOutlined />}
					onClick={() => void load()}
					aria-label="刷新会话"
				/>
			</div>
			{loadError !== null && (
				<Empty
					image={Empty.PRESENTED_IMAGE_SIMPLE}
					description={<span style={{ fontSize: 12 }}>会话列表加载失败：{loadError}</span>}
				/>
			)}
			{loadError === null && conversations === null && (
				<div className="nb-conv-loading">
					<Spin size="small" />
				</div>
			)}
			{loadError === null && conversations !== null && conversations.length === 0 && (
				<Empty
					image={Empty.PRESENTED_IMAGE_SIMPLE}
					description={<span style={{ fontSize: 12 }}>还没有其它会话</span>}
				/>
			)}
			{loadError === null &&
				(conversations ?? []).map((item) => {
					const active = item.id === currentId;
					const archived = item.archivedAt !== null;
					return (
						<div
							className={`nb-conv-item${active ? " current" : ""}`}
							key={item.id}
							style={archived ? { opacity: 0.72 } : undefined}
						>
							<button
								type="button"
								className="nb-conv-main"
								title={archived ? "已归档：恢复后可切换会话" : undefined}
								onClick={() => {
									if (archived) return; // 归档分支不可直接切换（服务端拒绝新消息），先恢复
									setOpen(false);
									if (!active) onSwitch(item.id);
								}}
							>
								<span className="nb-conv-title">
									{item.title || `会话 ${shortId(item.id)}`}
									{active && <Tag color="blue">当前</Tag>}
								</span>
								<span className="nb-conv-meta">
									<Tag color={statusColor(item.status)} variant="filled">
										{conversationStatusLabel(item.status)}
									</Tag>
									{item.messageCount} 条消息 · {relativeTime(item.updatedAt)}
									{item.sourceConversationId !== null && (
										<Tag variant="filled" color="purple">
											分支
										</Tag>
									)}
									{archived && (
										<Tag variant="filled" color="default">
											已归档
										</Tag>
									)}
								</span>
							</button>
							<div className="nb-conv-actions">
								<Tooltip title={active ? "复制此会话" : "切换到该会话后可复制"}>
									<Button
										size="small"
										type="text"
										icon={<CopyOutlined />}
										disabled={!active}
										onClick={() => openCopy(item)}
										aria-label="复制会话"
									/>
								</Tooltip>
								{archived ? (
									<Popconfirm
										title="恢复此会话？"
										description="恢复后重新出现在会话列表中，可继续对话与生成。"
										okText="恢复"
										cancelText="取消"
										onConfirm={() => void onRestore(item)}
									>
										<Button
											size="small"
											type="text"
											icon={<UndoOutlined />}
											loading={restoringId === item.id}
											aria-label="恢复会话"
										/>
									</Popconfirm>
								) : (
									<Popconfirm
										title="归档此会话？"
										description="归档后不再出现在会话列表中，事件历史与代码保留，可随时恢复。"
										okText="归档"
										okButtonProps={{ danger: true }}
										cancelText="取消"
										onConfirm={() => void onArchive(item)}
									>
										<Button size="small" type="text" danger icon={<InboxOutlined />} aria-label="归档会话" />
									</Popconfirm>
								)}
							</div>
						</div>
					);
				})}
		</div>
	);

	return (
		<>
			<Popover
				trigger="click"
				placement="bottomLeft"
				open={open}
				onOpenChange={(next) => {
					setOpen(next);
					if (next) void load();
				}}
				content={panel}
			>
				<Button className="nb-conv-trigger" icon={<HistoryOutlined />}>
					<span className="nb-conv-trigger-title">{currentLabel}</span>
					{currentStatus !== null && (
						<Tag color={statusColor(currentStatus)} variant="filled">
							{conversationStatusLabel(currentStatus)}
						</Tag>
					)}
					<DownOutlined style={{ fontSize: 10, color: "var(--nb-text-3)" }} />
				</Button>
			</Popover>
			<Dropdown
				trigger={["click"]}
				menu={{
					items: [
						{ key: "copy", icon: <CopyOutlined />, label: "复制会话", onClick: () => openCopy(current) },
						current?.archivedAt != null
							? {
									key: "restore",
									icon: <UndoOutlined />,
									label: "恢复当前会话",
									onClick: () => void onRestore(current),
								}
							: {
									key: "archive",
									icon: <InboxOutlined />,
									label: "归档当前会话",
									danger: true,
									onClick: () => {
										if (current !== null) void onArchive(current);
										else message.info("会话列表尚未加载完成（若当前会话已归档，请先开启“含已归档”再恢复）");
									},
								},
					],
				}}
			>
				<Button type="text" icon={<MoreOutlined />} aria-label="会话操作" />
			</Dropdown>

			<Modal
				title="复制会话"
				open={copyOpen}
				onOk={() => void submitCopy()}
				onCancel={() => setCopyOpen(false)}
				okText="复制并切换"
				cancelText="取消"
				confirmLoading={copying}
				destroyOnHidden
			>
				<Form form={copyForm} layout="vertical" preserve={false} initialValues={{ fromSequence: copyDefault }}>
					<Form.Item
						name="fromSequence"
						label="复制到事件序号（sequence）"
						rules={[{ required: true, message: "请填写复制起点" }]}
						extra="默认取当前会话的最新事件；填 0 表示只复制初始状态。"
					>
						<InputNumber min={0} max={Number.MAX_SAFE_INTEGER} style={{ width: "100%" }} />
					</Form.Item>
					<Form.Item name="title" label="新会话标题（可选）">
						<Input maxLength={120} placeholder="例如：换一种首页布局" />
					</Form.Item>
				</Form>
				<div className="nb-conv-copy-hint">
					复制会生成一条独立分支：新会话继承此前的对话与代码，之后的修改互不影响。
				</div>
			</Modal>
		</>
	);
}
