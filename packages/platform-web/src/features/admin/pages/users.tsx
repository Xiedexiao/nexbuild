// 用户管理：CRUD + 启用/停用 + 角色 + 重置密码。全部走 /admin/users API，变更带幂等键。
// 不能操作自己的停用/降级（前端禁用 + 提示）。
import { PlusOutlined } from "@ant-design/icons";
import type { UserDto } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import {
	Alert,
	App,
	Button,
	Form,
	Input,
	Modal,
	Popconfirm,
	Select,
	Space,
	Table,
	Tag,
	Tooltip,
	Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import { useAuth } from "../../../app/auth";
import type { AdminCreateUserInput, AdminUpdateUserInput, Page } from "../api";
import { createUser, fetchUsers, setUserEnabled, updateUser } from "../api";
import { formatDateTime, serverPagination, useReportError } from "../shared";

const ROLE_OPTIONS = [
	{ value: "admin", label: "管理员" },
	{ value: "user", label: "普通用户" },
];

interface UserFormValues {
	username?: string;
	password?: string;
	displayName?: string;
	role?: "admin" | "user";
}

export default function UsersPage() {
	const { user: me } = useAuth();
	const { message } = App.useApp();
	const report = useReportError();

	const [page, setPage] = useState<Page<UserDto>>({ items: [], total: null });
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [limit, setLimit] = useState(20);
	const [offset, setOffset] = useState(0);
	const [reloadKey, setReloadKey] = useState(0);

	// create modal
	const [createOpen, setCreateOpen] = useState(false);
	const [createSaving, setCreateSaving] = useState(false);
	const [createForm] = Form.useForm<UserFormValues>();

	// edit modal
	const [editing, setEditing] = useState<UserDto | null>(null);
	const [editSaving, setEditSaving] = useState(false);
	const [editForm] = Form.useForm<UserFormValues>();

	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 仅作手动刷新触发器，不在 effect 体内读取
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		fetchUsers({ limit, offset })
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
	}, [limit, offset, reloadKey, report]);

	const reload = useCallback(() => setReloadKey((key) => key + 1), []);

	const isSelf = (row: UserDto) => row.id === me?.id;

	const onToggleEnabled = async (row: UserDto) => {
		const enabling = row.status !== "active";
		try {
			await setUserEnabled(row.id, enabling);
			message.success(enabling ? `已启用 ${row.username}` : `已停用 ${row.username}`);
			reload();
		} catch (err) {
			report(err);
		}
	};

	const openCreate = () => {
		createForm.resetFields();
		createForm.setFieldsValue({ role: "user" });
		setCreateOpen(true);
	};

	const onCreate = async () => {
		let values: UserFormValues;
		try {
			values = await createForm.validateFields();
		} catch {
			return; // validation errors are shown inline
		}
		const input: AdminCreateUserInput = {
			username: (values.username ?? "").trim(),
			password: values.password ?? "",
			displayName: values.displayName?.trim() ? values.displayName.trim() : undefined,
			role: values.role ?? "user",
		};
		setCreateSaving(true);
		try {
			await createUser(input);
			message.success(`用户 ${input.username} 已创建`);
			setCreateOpen(false);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setCreateSaving(false);
		}
	};

	const openEdit = (row: UserDto) => {
		editForm.resetFields();
		editForm.setFieldsValue({ role: row.role, displayName: row.displayName ?? undefined, password: undefined });
		setEditing(row);
	};

	const onEdit = async () => {
		if (editing == null) return;
		let values: UserFormValues;
		try {
			values = await editForm.validateFields();
		} catch {
			return;
		}
		const selfRow = isSelf(editing);
		const input: AdminUpdateUserInput = {
			displayName: values.displayName?.trim() ? values.displayName.trim() : null,
		};
		// Self role change (降级) is blocked in the UI; also never send it to the server.
		if (!selfRow && values.role != null && values.role !== editing.role) input.role = values.role;
		if (values.password) input.password = values.password;
		setEditSaving(true);
		try {
			await updateUser(editing.id, input);
			message.success("用户已更新");
			setEditing(null);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setEditSaving(false);
		}
	};

	const columns: TableColumnsType<UserDto> = [
		{ title: "用户名", dataIndex: "username", width: 160 },
		{ title: "显示名", dataIndex: "displayName", render: (value: string | null) => value ?? "—" },
		{
			title: "角色",
			dataIndex: "role",
			width: 110,
			render: (role: UserDto["role"]) =>
				role === "admin" ? <Tag color="gold">管理员</Tag> : <Tag color="blue">普通用户</Tag>,
		},
		{
			title: "状态",
			dataIndex: "status",
			width: 100,
			render: (status: UserDto["status"]) =>
				status === "active" ? <Tag color="success">启用</Tag> : <Tag color="error">停用</Tag>,
		},
		{ title: "创建时间", dataIndex: "createdAt", width: 180, render: formatDateTime },
		{
			title: "操作",
			key: "actions",
			width: 200,
			render: (_, row) => {
				const self = isSelf(row);
				const active = row.status === "active";
				const toggleButton = (
					<Button
						type="link"
						size="small"
						danger={active}
						disabled={self}
						style={self ? { pointerEvents: "none" } : undefined}
					>
						{active ? "停用" : "启用"}
					</Button>
				);
				return (
					<Space size={0}>
						<Button type="link" size="small" onClick={() => openEdit(row)}>
							编辑
						</Button>
						{self ? (
							// Disabled buttons swallow hover events; the span keeps the tooltip working.
							<Tooltip title="不能停用自己的账号">
								<span style={{ display: "inline-block", cursor: "not-allowed" }}>
									<Popconfirm
										title={active ? `停用 ${row.username}？` : `启用 ${row.username}？`}
										okText="确定"
										cancelText="取消"
										disabled
										onConfirm={() => void onToggleEnabled(row)}
									>
										{toggleButton}
									</Popconfirm>
								</span>
							</Tooltip>
						) : (
							<Popconfirm
								title={active ? `停用 ${row.username}？` : `启用 ${row.username}？`}
								description={
									active ? "停用后该用户下一次请求即被拒绝，并将同时取消其排队中的生成任务。" : undefined
								}
								okText="确定"
								cancelText="取消"
								onConfirm={() => void onToggleEnabled(row)}
							>
								{toggleButton}
							</Popconfirm>
						)}
					</Space>
				);
			},
		},
	];

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			{loadError != null && (
				<Alert type="error" showIcon message="用户列表加载失败" description={loadError} closable />
			)}
			<Space style={{ width: "100%", justifyContent: "space-between" }}>
				<Typography.Text type="secondary">
					用户启停与角色变更即时生效（已签发的 token 在下一请求被拒）。
				</Typography.Text>
				<Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
					新建用户
				</Button>
			</Space>
			<Table<UserDto>
				rowKey="id"
				size="middle"
				loading={loading}
				columns={columns}
				dataSource={page.items}
				scroll={{ x: 880 }}
				pagination={serverPagination(page.total, offset, limit, page.items.length, (nextOffset, nextLimit) => {
					setLimit(nextLimit);
					setOffset(nextOffset);
				})}
			/>

			<Modal
				title="新建用户"
				open={createOpen}
				onOk={() => void onCreate()}
				onCancel={() => setCreateOpen(false)}
				okText="创建"
				cancelText="取消"
				confirmLoading={createSaving}
				forceRender
			>
				<Form form={createForm} layout="vertical" style={{ marginTop: 12 }}>
					<Form.Item
						name="username"
						label="用户名"
						rules={[
							{ required: true, message: "请输入用户名" },
							{ min: 3, max: 32, message: "长度 3-32 个字符" },
						]}
					>
						<Input placeholder="登录用户名" autoComplete="off" />
					</Form.Item>
					<Form.Item
						name="password"
						label="密码"
						rules={[
							{ required: true, message: "请输入密码" },
							{ min: 8, max: 128, message: "密码至少 8 位" },
						]}
					>
						<Input.Password placeholder="初始密码（至少 8 位）" autoComplete="new-password" />
					</Form.Item>
					<Form.Item name="displayName" label="显示名" rules={[{ max: 64, message: "最长 64 个字符" }]}>
						<Input placeholder="显示名（可选）" />
					</Form.Item>
					<Form.Item name="role" label="角色" rules={[{ required: true, message: "请选择角色" }]}>
						<Select options={ROLE_OPTIONS} />
					</Form.Item>
				</Form>
			</Modal>

			<Modal
				title={editing ? `编辑用户 ${editing.username}` : "编辑用户"}
				open={editing != null}
				onOk={() => void onEdit()}
				onCancel={() => setEditing(null)}
				okText="保存"
				cancelText="取消"
				confirmLoading={editSaving}
				forceRender
			>
				<Form form={editForm} layout="vertical" style={{ marginTop: 12 }}>
					<Form.Item
						name="role"
						label="角色"
						extra={
							editing != null && isSelf(editing) ? "不能修改自己的角色（避免自我降级失去管理台权限）" : undefined
						}
					>
						<Select options={ROLE_OPTIONS} disabled={editing != null && isSelf(editing)} />
					</Form.Item>
					<Form.Item name="displayName" label="显示名" rules={[{ max: 64, message: "最长 64 个字符" }]}>
						<Input placeholder="显示名（留空则清除）" />
					</Form.Item>
					<Form.Item
						name="password"
						label="重置密码"
						rules={[{ min: 8, max: 128, message: "密码至少 8 位" }]}
						extra="留空表示不修改密码"
					>
						<Input.Password placeholder="新密码（留空不修改）" autoComplete="new-password" />
					</Form.Item>
				</Form>
			</Modal>
		</Space>
	);
}
