import { Button, Card, CardBody, CardHeader, Chip, Divider, Skeleton } from "@heroui/react";
import { ArrowRight, CheckCircle2, Clock3, ListTodo } from "lucide-react";
import { useEffect, useState } from "react";
import { useNavigate } from "react-router-dom";
import { apiClient, parseTaskList, type Task } from "@/api/client";
import { requestBackendHealthCheck } from "@/hooks/useBackendHealth";

const STATUS_META: Record<Task["status"], { label: string; color: "default" | "warning" | "success" }> = {
	pending: { label: "待处理", color: "default" },
	doing: { label: "进行中", color: "warning" },
	done: { label: "已完成", color: "success" },
};

/** 首页示例：仅演示 HeroUI 卡片/标签/列表写法，业务首页必须按本应用领域改写结构与文案，可整页替换。 */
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
	const stats = [
		{ key: "total", label: "任务总数", hint: "全部记录", value: tasks.length, color: "primary" as const, icon: ListTodo },
		{ key: "doing", label: "进行中", hint: "需要跟进", value: doing, color: "warning" as const, icon: Clock3 },
		{ key: "done", label: "已完成", hint: "已交付", value: done, color: "success" as const, icon: CheckCircle2 },
	];

	return (
		<div className="space-y-6">
			<header className="flex flex-col gap-3 sm:flex-row sm:items-end sm:justify-between">
				<div>
					<div className="flex items-center gap-2">
						<h1 className="text-2xl font-semibold tracking-tight">仪表盘</h1>
						<Chip size="sm" variant="flat" color="primary">
							HeroUI
						</Chip>
					</div>
					<p className="mt-1 text-sm text-zinc-500">从 /api/tasks 汇总的任务进度概览；业务首页请在此基础上改写。</p>
				</div>
				<Button color="primary" radius="lg" endContent={<ArrowRight className="h-4 w-4" />} onPress={() => navigate("/tasks")}>
					管理任务
				</Button>
			</header>

			{error !== "" ? (
				<div className="rounded-2xl border border-red-200 bg-red-50 px-4 py-3 text-sm text-red-700">{error}</div>
			) : null}

			<div className="grid gap-4 sm:grid-cols-3">
				{stats.map((stat) => {
					const Icon = stat.icon;
					return (
						<Card key={stat.key} shadow="sm" radius="lg" className="border border-zinc-200/70 bg-white">
							<CardHeader className="flex flex-row items-center justify-between gap-2 pb-1">
								<div className="flex items-center gap-2">
									<div className="grid h-9 w-9 place-items-center rounded-xl bg-zinc-100 text-zinc-700">
										<Icon className="h-4 w-4" />
									</div>
									<span className="text-sm font-medium text-zinc-500">{stat.label}</span>
								</div>
								<Chip size="sm" variant="flat" color={stat.color}>
									{stat.hint}
								</Chip>
							</CardHeader>
							<CardBody className="pt-2">
								{loading ? (
									<Skeleton className="h-8 w-20 rounded-lg" />
								) : (
									<div className="text-3xl font-semibold tabular-nums text-zinc-900">{stat.value}</div>
								)}
							</CardBody>
						</Card>
					);
				})}
			</div>

			<div className="grid gap-4 lg:grid-cols-5">
				<Card shadow="sm" radius="lg" className="border border-zinc-200/70 bg-white lg:col-span-3">
					<CardHeader className="flex items-center justify-between gap-3">
						<div>
							<h2 className="text-base font-semibold">最近任务</h2>
							<p className="mt-0.5 text-sm text-zinc-500">展示 HeroUI 按钮、标签与列表的组件用法</p>
						</div>
						<Button size="sm" variant="bordered" radius="lg" onPress={() => navigate("/tasks")}>
							查看全部
						</Button>
					</CardHeader>
					<Divider />
					<CardBody className="pt-2">
						{loading ? (
							<div className="space-y-3 py-2">
								<Skeleton className="h-10 w-full rounded-lg" />
								<Skeleton className="h-10 w-full rounded-lg" />
								<Skeleton className="h-10 w-full rounded-lg" />
							</div>
						) : tasks.length === 0 ? (
							<div className="flex flex-col items-center gap-3 rounded-2xl border border-dashed border-zinc-300 py-8 text-center">
								<CheckCircle2 className="h-8 w-8 text-zinc-400" />
								<p className="text-sm text-zinc-500">还没有任务，去创建第一条记录吧。</p>
								<Button size="sm" color="primary" radius="lg" onPress={() => navigate("/tasks")}>
									新建任务
								</Button>
							</div>
						) : (
							<ul className="divide-y divide-zinc-100">
								{tasks.slice(0, 5).map((task) => (
									<li key={task.id} className="flex items-center justify-between gap-3 py-3">
										<div className="min-w-0">
											<div className="truncate text-sm font-medium text-zinc-900">{task.title}</div>
											{task.description ? (
												<div className="mt-0.5 line-clamp-1 text-xs text-zinc-500">{task.description}</div>
											) : null}
										</div>
										<div className="flex shrink-0 items-center gap-3">
											<Chip size="sm" variant="flat" color={STATUS_META[task.status].color}>
												{STATUS_META[task.status].label}
											</Chip>
											<span className="hidden text-xs text-zinc-400 sm:inline">
												{new Date(task.updatedAt).toLocaleDateString("zh-CN")}
											</span>
										</div>
									</li>
								))}
							</ul>
						)}
					</CardBody>
				</Card>

				<Card shadow="sm" radius="lg" className="border border-zinc-200/70 bg-white lg:col-span-2">
					<CardHeader>
						<div>
							<h2 className="text-base font-semibold">关于这个骨架</h2>
							<p className="mt-0.5 text-sm text-zinc-500">React + HeroUI 前端，Express + SQLite 后端</p>
						</div>
					</CardHeader>
					<Divider />
					<CardBody className="space-y-4 text-sm text-zinc-500">
						<p>
							「示例任务」页展示了完整增删改查：HeroUI Modal 表单、Select 状态选择、Table 列表与接口调用，新页面请参照它编写。
						</p>
						<ul className="space-y-2">
							<li className="flex items-center gap-2 text-zinc-700">
								<ListTodo className="h-4 w-4 text-primary" />
								<span>Button / Card / Modal / Select / Table / Input 等组件已内置</span>
							</li>
							<li className="flex items-center gap-2 text-zinc-700">
								<Clock3 className="h-4 w-4 text-primary" />
								<span>Tailwind CSS v4 + HeroUIProvider，覆盖桌面与 375px 窄屏</span>
							</li>
							<li className="flex items-center gap-2 text-zinc-700">
								<CheckCircle2 className="h-4 w-4 text-primary" />
								<span>不要引入 antd 或其他组件库，保持一套视觉语言</span>
							</li>
						</ul>
					</CardBody>
				</Card>
			</div>
		</div>
	);
}
