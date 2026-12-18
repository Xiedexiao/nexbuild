import { PlusOutlined } from "@ant-design/icons";
import { App, Button, Form, Input, Modal, Popconfirm, Select, Space, Table, Tag } from "antd";
import type { TableProps } from "antd";
import dayjs from "dayjs";
import { useCallback, useEffect, useState } from "react";
import { apiClient, parseTaskList, type Task, type TaskInput, type TaskStatus } from "../api/client";
import { requestBackendHealthCheck } from "../hooks/useBackendHealth";

/** 任务状态展示元数据（与后端 TASK_STATUSES 一致）。 */
const STATUS_META: Record<TaskStatus, { label: string; color: string }> = {
	pending: { label: "待处理", color: "default" },
	doing: { label: "进行中", color: "processing" },
	done: { label: "已完成", color: "success" },
};

const STATUS_OPTIONS = (Object.keys(STATUS_META) as TaskStatus[]).map((value) => ({
	value,
	label: STATUS_META[value].label,
}));

const EMPTY_FORM: TaskInput = { title: "", status: "pending", description: "" };

/**
 * 示例任务页：完整 CRUD 示范（Table + Modal Form + Popconfirm ↔ /api/tasks）。
 * 新业务页面请复制这个文件的模式：apiClient 调接口、antd 组件做交互、中文文案。
 */
export default function Tasks() {
	const { message } = App.useApp();
	const [items, setItems] = useState<Task[]>([]);
	const [total, setTotal] = useState(0);
	const [page, setPage] = useState(1);
	const [pageSize, setPageSize] = useState(10);
	const [loading, setLoading] = useState(false);
	const [modalOpen, setModalOpen] = useState(false);
	const [editingId, setEditingId] = useState<number | null>(null);
	const [saving, setSaving] = useState(false);
	const [form] = Form.useForm<TaskInput>();

	const load = useCallback(
		async (targetPage: number, targetPageSize: number) => {
			setLoading(true);
			try {
				const response = await apiClient.get("/tasks", {
					params: { page: targetPage, pageSize: targetPageSize },
				});
				const parsed = parseTaskList(response.data);
				setItems(parsed.items);
				setTotal(parsed.total);
			} catch {
				// 连通性统一交给 useBackendHealth 的全局横幅判定与展示，这里只提示业务失败。
				requestBackendHealthCheck();
				message.error("加载任务失败（接口异常）");
			} finally {
				setLoading(false);
			}
		},
		[message],
	);

	useEffect(() => {
		void load(page, pageSize);
	}, [load, page, pageSize]);

	const openCreate = (): void => {
		setEditingId(null);
		form.setFieldsValue(EMPTY_FORM);
		setModalOpen(true);
	};

	const openEdit = (task: Task): void => {
		setEditingId(task.id);
		form.setFieldsValue({ title: task.title, status: task.status, description: task.description ?? "" });
		setModalOpen(true);
	};

	const handleSave = async (): Promise<void> => {
		const values = await form.validateFields();
		const payload: TaskInput = {
			title: values.title.trim(),
			status: values.status,
			description: values.description?.trim() === "" ? null : (values.description ?? null),
		};
		setSaving(true);
		try {
			if (editingId === null) {
				await apiClient.post<Task>("/tasks", payload);
				message.success("任务已创建");
			} else {
				await apiClient.put<Task>(`/tasks/${editingId}`, payload);
				message.success("任务已更新");
			}
			setModalOpen(false);
			await load(page, pageSize);
		} catch (error) {
			const detail =
				typeof error === "object" && error !== null && "response" in error
					? JSON.stringify((error as { response?: { data?: unknown } }).response?.data ?? {})
					: "";
			message.error(`保存失败${detail === "" ? "" : `：${detail}`}`);
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async (task: Task): Promise<void> => {
		try {
			await apiClient.delete(`/tasks/${task.id}`);
			message.success("任务已删除");
			// 当前页删空时回退一页
			if (items.length === 1 && page > 1) setPage(page - 1);
			else await load(page, pageSize);
		} catch {
			message.error("删除失败");
		}
	};

	const columns: TableProps<Task>["columns"] = [
		{ title: "ID", dataIndex: "id", width: 72 },
		{ title: "标题", dataIndex: "title", ellipsis: true },
		{
			title: "状态",
			dataIndex: "status",
			width: 110,
			render: (status: TaskStatus) => (
				<Tag color={STATUS_META[status]?.color ?? "default"}>{STATUS_META[status]?.label ?? status}</Tag>
			),
		},
		{ title: "描述", dataIndex: "description", ellipsis: true, render: (value: string | null) => value ?? "—" },
		{
			title: "更新时间",
			dataIndex: "updatedAt",
			width: 180,
			render: (value: string) => dayjs(value).format("YYYY-MM-DD HH:mm:ss"),
		},
		{
			title: "操作",
			key: "actions",
			width: 140,
			render: (_unknown, task) => (
				<Space>
					<Button size="small" onClick={() => openEdit(task)}>
						编辑
					</Button>
					<Popconfirm title="确定删除该任务？" onConfirm={() => handleDelete(task)}>
						<Button size="small" danger>
							删除
						</Button>
					</Popconfirm>
				</Space>
			),
		},
	];

	return (
		<div className="page">
			<header className="page-header">
				<div className="page-header-copy">
					<h1 className="page-title">示例任务</h1>
					<p className="page-desc">完整 CRUD 示范：表格 + 弹窗表单 + 接口调用 ↔ /api/tasks，新页面请参照本页模式。</p>
				</div>
				<Button type="primary" icon={<PlusOutlined />} onClick={openCreate}>
					新建任务
				</Button>
			</header>
			<section className="page-card table-card">
				<Table<Task>
					rowKey="id"
					loading={loading}
					columns={columns}
					dataSource={items}
					pagination={{
						current: page,
						pageSize,
						total,
						showSizeChanger: true,
						showTotal: (count) => `共 ${count} 条`,
						onChange: (nextPage, nextPageSize) => {
							setPage(nextPage);
							setPageSize(nextPageSize);
						},
					}}
				/>
			</section>
			<Modal
				title={editingId === null ? "新建任务" : "编辑任务"}
				open={modalOpen}
				forceRender
				onOk={() => void handleSave()}
				confirmLoading={saving}
				onCancel={() => setModalOpen(false)}
				destroyOnHidden
			>
				<Form form={form} layout="vertical" initialValues={EMPTY_FORM}>
					<Form.Item
						name="title"
						label="标题"
						rules={[{ required: true, whitespace: true, message: "请输入任务标题" }]}
					>
						<Input placeholder="任务标题" maxLength={200} />
					</Form.Item>
					<Form.Item name="status" label="状态" rules={[{ required: true }]}>
						<Select options={STATUS_OPTIONS} />
					</Form.Item>
					<Form.Item name="description" label="描述">
						<Input.TextArea placeholder="任务描述（可选）" rows={3} maxLength={2000} />
					</Form.Item>
				</Form>
			</Modal>
		</div>
	);
}
