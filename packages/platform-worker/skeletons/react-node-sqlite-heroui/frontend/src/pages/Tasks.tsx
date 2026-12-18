import {
	Button,
	Card,
	CardBody,
	CardHeader,
	Chip,
	Input,
	Modal,
	ModalBody,
	ModalContent,
	ModalFooter,
	ModalHeader,
	Select,
	SelectItem,
	Table,
	TableBody,
	TableCell,
	TableColumn,
	TableHeader,
	TableRow,
	Textarea,
} from "@heroui/react";
import { ChevronLeft, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { apiClient, parseTaskList, type Task, type TaskInput, type TaskStatus } from "@/api/client";
import { requestBackendHealthCheck } from "@/hooks/useBackendHealth";

/** 任务状态展示元数据（与后端 TASK_STATUSES 一致）。 */
const STATUS_META: Record<TaskStatus, { label: string; color: "default" | "warning" | "success" }> = {
	pending: { label: "待处理", color: "default" },
	doing: { label: "进行中", color: "warning" },
	done: { label: "已完成", color: "success" },
};
const STATUS_OPTIONS = (Object.keys(STATUS_META) as TaskStatus[]).map((value) => ({
	value,
	label: STATUS_META[value].label,
}));
const PAGE_SIZE = 8;

/**
 * 示例任务页：完整 CRUD 示范（Table + Modal 表单 ↔ /api/tasks）。
 * 新业务页面请复制这个文件的模式：apiClient 调接口、HeroUI 组件做交互、中文文案。
 */
export default function Tasks() {
	const [items, setItems] = useState<Task[]>([]);
	const [total, setTotal] = useState(0);
	const [page, setPage] = useState(1);
	const [loading, setLoading] = useState(false);
	const [dialogOpen, setDialogOpen] = useState(false);
	const [editingId, setEditingId] = useState<number | null>(null);
	const [title, setTitle] = useState("");
	const [status, setStatus] = useState<TaskStatus>("pending");
	const [description, setDescription] = useState("");
	const [saving, setSaving] = useState(false);
	const [feedback, setFeedback] = useState<{ tone: "ok" | "error"; text: string } | null>(null);

	const load = useCallback(async (targetPage: number) => {
		setLoading(true);
		try {
			const response = await apiClient.get("/tasks", { params: { page: targetPage, pageSize: PAGE_SIZE } });
			const parsed = parseTaskList(response.data);
			setItems(parsed.items);
			setTotal(parsed.total);
		} catch {
			setItems([]);
			requestBackendHealthCheck();
			setFeedback({ tone: "error", text: "加载任务失败（接口异常）" });
		} finally {
			setLoading(false);
		}
	}, []);

	useEffect(() => {
		void load(page);
	}, [load, page]);

	const openCreate = () => {
		setEditingId(null);
		setTitle("");
		setStatus("pending");
		setDescription("");
		setFeedback(null);
		setDialogOpen(true);
	};

	const openEdit = (task: Task) => {
		setEditingId(task.id);
		setTitle(task.title);
		setStatus(task.status);
		setDescription(task.description ?? "");
		setFeedback(null);
		setDialogOpen(true);
	};

	const handleSave = async () => {
		const trimmedTitle = title.trim();
		if (trimmedTitle === "") {
			setFeedback({ tone: "error", text: "请填写任务标题" });
			return;
		}
		const payload: TaskInput = {
			title: trimmedTitle,
			status,
			description: description.trim() === "" ? null : description.trim(),
		};
		setSaving(true);
		try {
			if (editingId === null) {
				await apiClient.post<Task>("/tasks", payload);
				setFeedback({ tone: "ok", text: "任务已创建" });
			} else {
				await apiClient.put<Task>(`/tasks/${editingId}`, payload);
				setFeedback({ tone: "ok", text: "任务已更新" });
			}
			setDialogOpen(false);
			await load(page);
		} catch (error) {
			const detail = error instanceof Error ? error.message : "";
			setFeedback({ tone: "error", text: `保存失败${detail === "" ? "" : `：${detail}`}` });
		} finally {
			setSaving(false);
		}
	};

	const handleDelete = async (task: Task) => {
		if (!window.confirm(`确定删除任务「${task.title}」吗？`)) return;
		try {
			await apiClient.delete(`/tasks/${task.id}`);
			setFeedback({ tone: "ok", text: "任务已删除" });
			const nextPage = items.length === 1 && page > 1 ? page - 1 : page;
			if (nextPage !== page) {
				setPage(nextPage);
			} else {
				await load(nextPage);
			}
		} catch {
			setFeedback({ tone: "error", text: "删除失败" });
		}
	};

	const totalPages = Math.max(1, Math.ceil(total / PAGE_SIZE));

	return (
		<div className="space-y-6">
			<header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
				<div>
					<div className="flex items-center gap-2">
						<h1 className="text-2xl font-semibold tracking-tight">示例任务</h1>
						<Chip size="sm" variant="flat" color="primary">
							CRUD 示范
						</Chip>
					</div>
					<p className="mt-1 text-sm text-zinc-500">表格 + 弹窗表单 + 状态选择；新业务页可参照此模式替换为真实实体。</p>
				</div>
				<Button color="primary" radius="lg" startContent={<Plus className="h-4 w-4" />} onPress={openCreate}>
					新建任务
				</Button>
			</header>

			{feedback !== null ? (
				<div
					className={
						"rounded-2xl border px-4 py-3 text-sm " +
						(feedback.tone === "ok"
							? "border-emerald-200 bg-emerald-50 text-emerald-800"
							: "border-red-200 bg-red-50 text-red-700")
					}
				>
					{feedback.text}
				</div>
			) : null}

			<Card shadow="sm" radius="lg" className="border border-zinc-200/70 bg-white">
				<CardHeader className="flex flex-col items-start gap-1 pb-2 sm:flex-row sm:items-center sm:justify-between">
					<div>
						<h2 className="text-base font-semibold">任务列表</h2>
						<p className="mt-0.5 text-sm text-zinc-500">共 {total} 条记录</p>
					</div>
				</CardHeader>
				<CardBody className="space-y-4 pt-2">
					{loading && items.length === 0 ? (
						<div className="py-10 text-center text-sm text-zinc-500">加载中…</div>
					) : items.length === 0 ? (
						<div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-zinc-300 py-10 text-center">
							<p className="text-sm text-zinc-500">暂无任务，点击右上角「新建任务」开始。</p>
							<Button size="sm" variant="bordered" radius="lg" onPress={openCreate}>
								新建第一条
							</Button>
						</div>
					) : (
						<Table aria-label="任务列表" removeWrapper>
							<TableHeader>
								<TableColumn>任务</TableColumn>
								<TableColumn>状态</TableColumn>
								<TableColumn>更新时间</TableColumn>
								<TableColumn align="end">操作</TableColumn>
							</TableHeader>
							<TableBody>
								{items.map((task) => (
									<TableRow key={task.id}>
										<TableCell>
											<div className="font-medium text-zinc-900">{task.title}</div>
											{task.description ? (
												<div className="mt-0.5 line-clamp-1 text-xs text-zinc-500">{task.description}</div>
											) : null}
										</TableCell>
										<TableCell>
											<Chip size="sm" variant="flat" color={STATUS_META[task.status].color}>
												{STATUS_META[task.status].label}
											</Chip>
										</TableCell>
										<TableCell>
											<span className="text-xs text-zinc-500">
												{new Date(task.updatedAt).toLocaleString("zh-CN", { hour12: false })}
											</span>
										</TableCell>
										<TableCell>
											<div className="flex justify-end gap-1">
												<Button
													size="sm"
													variant="light"
													radius="lg"
													startContent={<Pencil className="h-3.5 w-3.5" />}
													onPress={() => openEdit(task)}
												>
													编辑
												</Button>
												<Button
													size="sm"
													variant="light"
													color="danger"
													radius="lg"
													startContent={<Trash2 className="h-3.5 w-3.5" />}
													onPress={() => void handleDelete(task)}
												>
													删除
												</Button>
											</div>
										</TableCell>
									</TableRow>
								))}
							</TableBody>
						</Table>
					)}

					{total > PAGE_SIZE ? (
						<div className="flex flex-wrap items-center justify-between gap-3 border-t border-zinc-100 pt-3 text-sm text-zinc-500">
							<span>
								第 {page} / {totalPages} 页
							</span>
							<div className="flex gap-2">
								<Button
									size="sm"
									variant="bordered"
									radius="lg"
									isDisabled={page <= 1}
									startContent={<ChevronLeft className="h-4 w-4" />}
									onPress={() => setPage((p) => p - 1)}
								>
									上一页
								</Button>
								<Button
									size="sm"
									variant="bordered"
									radius="lg"
									isDisabled={page >= totalPages}
									endContent={<ChevronRight className="h-4 w-4" />}
									onPress={() => setPage((p) => p + 1)}
								>
									下一页
								</Button>
							</div>
						</div>
					) : null}
				</CardBody>
			</Card>

			<Modal isOpen={dialogOpen} onOpenChange={setDialogOpen} placement="center" size="lg" backdrop="blur">
				<ModalContent>
					{(onClose) => (
						<>
							<ModalHeader className="flex flex-col gap-1">
								<span>{editingId === null ? "新建任务" : "编辑任务"}</span>
								<span className="text-sm font-normal text-zinc-500">填写任务标题、状态与描述，保存后立即写入后端数据库。</span>
							</ModalHeader>
							<ModalBody className="gap-4">
								<Input
									label="任务标题"
									labelPlacement="outside"
									value={title}
									onChange={(event) => setTitle(event.target.value)}
									placeholder="例如：整理本周客户回访记录"
									maxLength={120}
									variant="bordered"
									radius="lg"
								/>
								<Select
									label="状态"
									labelPlacement="outside"
									selectedKeys={[status]}
									disallowEmptySelection
									variant="bordered"
									radius="lg"
									onSelectionChange={(keys) => {
										const selected = Array.from(keys as Set<string>)[0];
										if (selected === "pending" || selected === "doing" || selected === "done") {
											setStatus(selected);
										}
									}}
								>
									{STATUS_OPTIONS.map((option) => (
										<SelectItem key={option.value}>{option.label}</SelectItem>
									))}
								</Select>
								<Textarea
									label="描述"
									labelPlacement="outside"
									value={description}
									onChange={(event) => setDescription(event.target.value)}
									placeholder="补充说明（可选）"
									maxLength={500}
									minRows={3}
									variant="bordered"
									radius="lg"
								/>
							</ModalBody>
							<ModalFooter>
								<Button variant="light" radius="lg" onPress={onClose} isDisabled={saving}>
									取消
								</Button>
								<Button color="primary" radius="lg" isLoading={saving} onPress={() => void handleSave()}>
									{saving ? "保存中…" : "保存"}
								</Button>
							</ModalFooter>
						</>
					)}
				</ModalContent>
			</Modal>
		</div>
	);
}
