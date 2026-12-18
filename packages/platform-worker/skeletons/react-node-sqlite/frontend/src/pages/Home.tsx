import { CarryOutOutlined, CheckCircleOutlined, ClockCircleOutlined } from "@ant-design/icons";
import { App, Skeleton } from "antd";
import { useEffect, useState } from "react";
import { apiClient, parseTaskList, type Task } from "../api/client";
import { requestBackendHealthCheck } from "../hooks/useBackendHealth";

/** 首页示例（统计卡仪表盘）：仅演示数据汇总与 .page 骨架类用法，不是成品风格。
	业务首页必须按本应用领域改写视觉与结构（阅读类/内容类不要照搬统计卡），可整页替换。 */
export default function Home() {
	const { message } = App.useApp();
	const [tasks, setTasks] = useState<Task[]>([]);
	const [loading, setLoading] = useState(true);

	useEffect(() => {
		apiClient
			.get("/tasks", { params: { page: 1, pageSize: 200 } })
			.then((response) => {
				setTasks(parseTaskList(response.data).items);
			})
			.catch(() => {
				// 连通性统一交给 useBackendHealth 的全局横幅判定与展示，这里只提示业务失败。
				setTasks([]);
				requestBackendHealthCheck();
				message.error("加载任务数据失败（接口异常）");
			})
			.finally(() => setLoading(false));
	}, [message]);

	const doing = tasks.filter((task) => task.status === "doing").length;
	const done = tasks.filter((task) => task.status === "done").length;

	const stats = [
		{ key: "total", label: "任务总数", value: tasks.length, tone: "accent", icon: <CarryOutOutlined /> },
		{ key: "doing", label: "进行中", value: doing, tone: "warning", icon: <ClockCircleOutlined /> },
		{ key: "done", label: "已完成", value: done, tone: "success", icon: <CheckCircleOutlined /> },
	];

	return (
		<div className="page">
			<header className="page-header">
				<div className="page-header-copy">
					<h1 className="page-title">仪表盘</h1>
					<p className="page-desc">从 /api/tasks 汇总的任务进度概览；业务首页请在此基础上改写。</p>
				</div>
			</header>
			<div className="stat-grid">
				{stats.map((stat) => (
					<div className="stat-card" key={stat.key}>
						<span className={`stat-icon ${stat.tone}`}>{stat.icon}</span>
						<span className="stat-body">
							<span className="stat-label">{stat.label}</span>
							{loading ? (
								<Skeleton.Input active size="small" />
							) : (
								<span className="stat-value">{stat.value}</span>
							)}
						</span>
					</div>
				))}
			</div>
			<section className="page-card">
				<h2 className="card-title">关于这个骨架</h2>
				<p className="card-text">
					这是平台播种的全栈骨架（React + antd 前端，Express + TypeScript 后端，SQLite
					持久化）。左侧「示例任务」页展示了完整的增删改查写法：表格 + 弹窗表单 +
					接口调用，新页面请参照它编写。
				</p>
				<p className="card-text muted">
					视觉基线：颜色、字号、间距统一取自 src/styles.css 的 tokens 与页面骨架类（.page / .page-header /
					.page-card / .stat-grid / .toolbar），antd 主题在 src/main.tsx 统一配置；新页面请直接复用，不要在页面里写死颜色或字号。
				</p>
			</section>
		</div>
	);
}