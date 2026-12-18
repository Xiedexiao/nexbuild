import { LayoutDashboard, ListTodo } from "lucide-react";
import { Navigate, NavLink, Route, Routes } from "react-router-dom";
import BackendHealthBanner from "@/components/BackendHealthBanner";
import { cn } from "@/lib/utils";
import Home from "@/pages/Home";
import Tasks from "@/pages/Tasks";

// 布局原型只是 fallback 示例：侧栏+菜单适用于管理/效率工具；内容/阅读类可改顶栏或单列、
// 数据类可改紧凑网格、消费类可改大图节奏。生成时按本应用领域重选布局并改写此处，
// 品牌名/图标/配色一律换成本应用自己的，不要保留骨架默认外观。
// 新页面：1) 放入 src/pages/；2) 在此注册导航与 <Route>。
const NAV_ITEMS = [
	{ to: "/", label: "首页", icon: LayoutDashboard, end: true },
	{ to: "/tasks", label: "示例任务", icon: ListTodo, end: false },
];

export default function App() {
	return (
		<div className="min-h-screen bg-zinc-50 text-foreground md:flex">
			<aside className="border-b border-border bg-card md:sticky md:top-0 md:flex md:h-screen md:w-56 md:shrink-0 md:flex-col md:border-b-0 md:border-r">
				<div className="flex h-14 items-center gap-2.5 px-5">
					<div className="grid h-7 w-7 place-items-center rounded-md bg-primary text-xs font-semibold text-primary-foreground">
						应
					</div>
					<span className="text-sm font-semibold tracking-tight">应用名称</span>
				</div>
				<nav className="flex gap-1 overflow-x-auto px-3 pb-3 md:flex-col md:pb-0" aria-label="主导航">
					{NAV_ITEMS.map((item) => {
						const Icon = item.icon;
						return (
							<NavLink
								key={item.to}
								to={item.to}
								end={item.end}
								className={({ isActive }) =>
									cn(
										"inline-flex shrink-0 items-center gap-2 rounded-md px-3 py-2 text-sm font-medium transition-colors",
										isActive
											? "bg-primary text-primary-foreground"
											: "text-muted-foreground hover:bg-accent hover:text-foreground",
									)
								}
							>
								<Icon className="h-4 w-4" />
								{item.label}
							</NavLink>
						);
					})}
				</nav>
				<div className="mt-auto hidden px-5 pb-5 text-xs text-muted-foreground md:block">
					Shadcn UI · Tailwind CSS v4
				</div>
			</aside>
			<main className="min-w-0 flex-1">
				<div className="mx-auto w-full max-w-6xl px-4 py-5 md:px-8 md:py-8">
					{/* 后端连通性横幅：恢复后自动消失，勿在页面里重复实现连通性判断 */}
					<BackendHealthBanner />
					<Routes>
						<Route path="/" element={<Home />} />
						<Route path="/tasks" element={<Tasks />} />
						<Route path="*" element={<Navigate to="/" replace />} />
					</Routes>
				</div>
			</main>
		</div>
	);
}
