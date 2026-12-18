import { ChevronLeft, ChevronRight, Pencil, Plus, Trash2 } from "lucide-react";
import { useCallback, useEffect, useState } from "react";
import { apiClient, parseTaskList, type Task, type TaskInput, type TaskStatus } from "@/api/client";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogFooter,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { requestBackendHealthCheck } from "@/hooks/useBackendHealth";

/** 任务状态展示元数据（与后端 TASK_STATUSES 一致）。 */
const STATUS_META: Record<TaskStatus, { label: string; variant: BadgeProps["variant"] }> = {
	pending: { label: "待处理", variant: "secondary" },
	doing: { label: "进行中", variant: "warning" },
	done: { label: "已完成", variant: "success" },
};
const STATUS_OPTIONS = (Object.keys(STATUS_META) as TaskStatus[]).map((value) => ({
	value,
	label: STATUS_META[value].label,
}));
const PAGE_SIZE = 8;

/**
 * 示例任务页：完整 CRUD 示范（Table + Dialog 表单 ↔ /api/tasks）。
 * 新业务页面请复制这个文件的模式：apiClient 调接口、Shadcn UI 组件做交互、中文文案。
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
						<Badge variant="secondary">CRUD 示范</Badge>
					</div>
					<p className="mt-1 text-sm text-muted-foreground">表格 + 弹窗表单 + 状态筛选；新业务页可参照此模式替换为真实实体。</p>
				</div>
				<Button onClick={openCreate}>
					<Plus className="h-4 w-4" />
					新建任务
				</Button>
			</header>

			{feedback !== null ? (
				<div
					className={
						"rounded-lg border px-4 py-3 text-sm " +
						(feedback.tone === "ok"
							? "border-emerald-200 bg-emerald-50 text-emerald-800"
							: "border-red-200 bg-red-50 text-red-700")
					}
				>
					{feedback.text}
				</div>
			) : null}

			<Card>
				<CardHeader className="pb-3">
					<div className="flex flex-wrap items-center justify-between gap-2">
						<div>
							<CardTitle>任务列表</CardTitle>
							<CardDescription className="mt-1.5">共 {total} 条记录</CardDescription>
						</div>
					</div>
				</CardHeader>
				<CardContent className="space-y-4">
					{loading && items.length === 0 ? (
						<div className="py-10 text-center text-sm text-muted-foreground">加载中…</div>
					) : items.length === 0 ? (
						<div className="flex flex-col items-center gap-3 rounded-lg border border-dashed border-border py-10 text-center">
							<p className="text-sm text-muted-foreground">暂无任务，点击右上角「新建任务」开始。</p>
							<Button size="sm" variant="outline" onClick={openCreate}>
								新建第一条
							</Button>
						</div>
					) : (
						<Table>
							<TableHeader>
								<TableRow>
									<TableHead className="w-[42%]">任务</TableHead>
									<TableHead>状态</TableHead>
									<TableHead>更新时间</TableHead>
									<TableHead className="text-right">操作</TableHead>
								</TableRow>
							</TableHeader>
							<TableBody>
								{items.map((task) => (
									<TableRow key={task.id}>
										<TableCell>
											<div className="font-medium">{task.title}</div>
											{task.description ? (
												<div className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{task.description}</div>
											) : null}
										</TableCell>
										<TableCell>
											<Badge variant={STATUS_META[task.status].variant}>{STATUS_META[task.status].label}</Badge>
										</TableCell>
										<TableCell className="text-xs text-muted-foreground">
											{new Date(task.updatedAt).toLocaleString("zh-CN", { hour12: false })}
										</TableCell>
										<TableCell>
											<div className="flex justify-end gap-1">
												<Button size="sm" variant="ghost" onClick={() => openEdit(task)} aria-label={`编辑 ${task.title}`}>
													<Pencil className="h-3.5 w-3.5" />
													编辑
												</Button>
												<Button
													size="sm"
													variant="ghost"
													className="text-red-600 hover:bg-red-50 hover:text-red-700"
													onClick={() => void handleDelete(task)}
													aria-label={`删除 ${task.title}`}
												>
													<Trash2 className="h-3.5 w-3.5" />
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
						<div className="flex items-center justify-between border-t border-border pt-3 text-sm text-muted-foreground">
							<span>
								第 {page} / {totalPages} 页
							</span>
							<div className="flex gap-2">
								<Button variant="outline" size="sm" disabled={page <= 1} onClick={() => setPage((p) => p - 1)}>
									<ChevronLeft className="h-4 w-4" />
									上一页
								</Button>
								<Button variant="outline" size="sm" disabled={page >= totalPages} onClick={() => setPage((p) => p + 1)}>
									下一页
									<ChevronRight className="h-4 w-4" />
								</Button>
							</div>
						</div>
					) : null}
				</CardContent>
			</Card>

			<Dialog open={dialogOpen} onOpenChange={setDialogOpen}>
				<DialogContent>
					<DialogHeader>
						<DialogTitle>{editingId === null ? "新建任务" : "编辑任务"}</DialogTitle>
						<DialogDescription>填写任务标题、状态与描述，保存后立即写入后端数据库。</DialogDescription>
					</DialogHeader>
					<div className="grid gap-4">
						<div className="grid gap-2">
							<Label htmlFor="task-title">任务标题</Label>
							<Input
								id="task-title"
								value={title}
								onChange={(event) => setTitle(event.target.value)}
								placeholder="例如：整理本周客户回访记录"
								maxLength={120}
							/>
						</div>
						<div className="grid gap-2">
							<Label>状态</Label>
							<Select value={status} onValueChange={(value) => setStatus(value as TaskStatus)}>
								<SelectTrigger aria-label="任务状态">
									<SelectValue placeholder="选择状态" />
								</SelectTrigger>
								<SelectContent>
									{STATUS_OPTIONS.map((option) => (
										<SelectItem key={option.value} value={option.value}>
											{option.label}
										</SelectItem>
									))}
								</SelectContent>
							</Select>
						</div>
						<div className="grid gap-2">
							<Label htmlFor="task-desc">描述</Label>
							<Textarea
								id="task-desc"
								value={description}
								onChange={(event) => setDescription(event.target.value)}
								placeholder="补充说明（可选）"
								maxLength={500}
							/>
						</div>
					</div>
					<DialogFooter>
						<Button variant="outline" onClick={() => setDialogOpen(false)} disabled={saving}>
							取消
						</Button>
						<Button onClick={() => void handleSave()} disabled={saving}>
							{saving ? "保存中…" : "保存"}
						</Button>
					</DialogFooter>
				</DialogContent>
			</Dialog>
		</div>
	);
}
