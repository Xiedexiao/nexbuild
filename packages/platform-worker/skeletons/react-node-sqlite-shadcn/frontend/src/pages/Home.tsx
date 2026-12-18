import { ArrowRight, CheckCircle2, Clock3, ListTodo } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { apiClient, parseTaskList, type Task } from "@/api/client";
import { Badge, type BadgeProps } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { requestBackendHealthCheck } from "@/hooks/useBackendHealth";

/** 首页示例：仅演示统计卡与表格写法，业务首页必须按本应用领域改写结构与文案，可整页替换。 */
export default function Home() {
	const navigate = useNavigate();
	const [tasks, setTasks] = useState<Task[]>([]);
	const [loading, setLoading] = useState(true);
	const [error, setError] = useState("");

	useEffect(() => {
		apiClient
			.get("/tasks", { params: { page: 1, pageSize: 200 } })
			.then((response) => {
				setTasks(parseTaskList(response.data).items);
				setError("");
			})
			.catch(() => {
				// 连通性统一交给 useBackendHealth 的全局横幅判定与展示，这里只提示业务失败。
				setTasks([]);
				requestBackendHealthCheck();
				setError("加载任务数据失败（接口异常）");
			})
			.finally(() => setLoading(false));
	}, []);

	const doing = tasks.filter((task) => task.status === "doing").length;
	const done = tasks.filter((task) => task.status === "done").length;
	const stats: Array<{ label: string; value: number; hint: string; badge: BadgeProps["variant"] }> = [
		{ label: "任务总数", value: tasks.length, hint: "全部记录", badge: "secondary" },
		{ label: "进行中", value: doing, hint: "需要跟进", badge: "warning" },
		{ label: "已完成", value: done, hint: "已交付", badge: "success" },
	];

	const statusLabel: Record<Task["status"], string> = { pending: "待处理", doing: "进行中", done: "已完成" };
	const statusVariant: Record<Task["status"], BadgeProps["variant"]> = {
		pending: "secondary",
		doing: "warning",
		done: "success",
	};

	return (
		<div className="space-y-6">
			<header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
				<div>
					<div className="flex items-center gap-2">
						<h1 className="text-2xl font-semibold tracking-tight">仪表盘</h1>
						<Badge variant="outline">Shadcn UI</Badge>
					</div>
					<p className="mt-1 text-sm text-muted-foreground">从 /api/tasks 汇总的任务进度概览；业务首页请在此基础上改写。</p>
				</div>
				<Button onClick={() => navigate("/tasks")}>
					管理任务
					<ArrowRight className="h-4 w-4" />
				</Button>
			</header>

			{error !== "" ? (
				<div className="rounded-lg border border-destructive/30 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
			) : null}

			<div className="grid gap-4 sm:grid-cols-3">
				{stats.map((stat) => (
					<Card key={stat.label}>
						<CardHeader className="flex flex-row items-center justify-between space-y-0 pb-2">
							<CardDescription>{stat.label}</CardDescription>
							<Badge variant={stat.badge}>{stat.hint}</Badge>
						</CardHeader>
						<CardContent>
							{loading ? (
								<Skeleton className="h-8 w-16" />
							) : (
								<div className="text-3xl font-semibold tracking-tight tabular-nums">{stat.value}</div>
							)}
						</CardContent>
					</Card>
				))}
			</div>

			<div className="grid gap-4 lg:grid-cols-5">
				<Card className="lg:col-span-3">
					<CardHeader className="flex flex-row items-center justify-between space-y-0">
						<div>
							<CardTitle>最近任务</CardTitle>
							<CardDescription className="mt-1.5">展示表格、状态标签与空态的组件用法</CardDescription>
						</div>
						<Button variant="outline" size="sm" onClick={() => navigate("/tasks")}>
							查看全部
						</Button>
					</CardHeader>
					<CardContent>
						{loading ? (
							<div className="space-y-2">
								<Skeleton className="h-9 w-full" />
								<Skeleton className="h-9 w-full" />
								<Skeleton className="h-9 w-full" />
							</div>
						) : tasks.length === 0 ? (
							<div className="flex flex-col items-center gap-2 rounded-lg border border-dashed border-border py-8 text-center">
								<CheckCircle2 className="h-8 w-8 text-muted-foreground" />
								<p className="text-sm text-muted-foreground">还没有任务，去创建第一条记录吧。</p>
								<Button size="sm" onClick={() => navigate("/tasks")}>
									新建任务
								</Button>
							</div>
						) : (
							<Table>
								<TableHeader>
									<TableRow>
										<TableHead>任务</TableHead>
										<TableHead>状态</TableHead>
										<TableHead className="text-right">更新时间</TableHead>
									</TableRow>
								</TableHeader>
								<TableBody>
									{tasks.slice(0, 5).map((task) => (
										<TableRow key={task.id}>
											<TableCell>
												<div className="font-medium">{task.title}</div>
												{task.description ? (
													<div className="mt-0.5 line-clamp-1 text-xs text-muted-foreground">{task.description}</div>
												) : null}
											</TableCell>
											<TableCell>
												<Badge variant={statusVariant[task.status]}>{statusLabel[task.status]}</Badge>
											</TableCell>
											<TableCell className="text-right text-xs text-muted-foreground">
												{new Date(task.updatedAt).toLocaleDateString("zh-CN")}
											</TableCell>
										</TableRow>
									))}
								</TableBody>
							</Table>
						)}
					</CardContent>
				</Card>

				<Card className="lg:col-span-2">
					<CardHeader>
						<CardTitle>关于这个骨架</CardTitle>
						<CardDescription>React + Shadcn UI 前端，Express + SQLite 后端</CardDescription>
					</CardHeader>
					<CardContent className="space-y-4 text-sm text-muted-foreground">
						<p>
							「示例任务」页展示了完整增删改查：Radix Dialog 表单、Select 状态选择、Table 列表与接口调用，新页面请参照它编写。
						</p>
						<ul className="space-y-2">
							<li className="flex items-center gap-2">
								<ListTodo className="h-4 w-4 text-foreground" />
								<span>已内置 Button / Card / Dialog / Select / Table 等基础组件</span>
							</li>
							<li className="flex items-center gap-2">
								<Clock3 className="h-4 w-4 text-foreground" />
								<span>Tailwind CSS v4 + CSS 变量 tokens，覆盖桌面与 375px 窄屏</span>
							</li>
							<li className="flex items-center gap-2">
								<CheckCircle2 className="h-4 w-4 text-foreground" />
								<span>不要引入 antd 或其他组件库，保持一套视觉语言</span>
							</li>
						</ul>
					</CardContent>
				</Card>
			</div>
		</div>
	);
}
