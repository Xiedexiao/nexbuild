import { Button, Chip } from "@heroui/react";
import { LayoutDashboard, ListTodo } from "lucide-react";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import BackendHealthBanner from "@/components/BackendHealthBanner";
import Home from "@/pages/Home";
import Tasks from "@/pages/Tasks";

// 布局原型只是 fallback 示例：侧栏+菜单适用于管理/效率工具；内容/阅读类可改顶栏或单列、
// 数据类可改紧凑网格、消费类可改大图节奏。生成时按本应用领域重选布局并改写此处，
// 品牌名/图标/配色一律换成本应用自己的，不要保留骨架默认外观。
// 新页面：1) 放入 src/pages/；2) 在此注册导航与 <Route>。
const NAV_ITEMS = [
	{ to: "/", label: "首页", icon: LayoutDashboard },
	{ to: "/tasks", label: "示例任务", icon: ListTodo },
];

export default function App() {
	const navigate = useNavigate();
	const location = useLocation();
	const selectedPath = location.pathname.startsWith("/tasks") ? "/tasks" : "/";

	return (
		<div className="min-h-screen md:flex">
			<aside className="border-b border-zinc-200 bg-white md:sticky md:top-0 md:flex md:h-screen md:w-60 md:shrink-0 md:flex-col md:border-b-0 md:border-r">
				<div className="flex h-16 items-center gap-3 px-5">
					<div className="grid h-9 w-9 place-items-center rounded-xl bg-primary text-sm font-semibold text-white shadow-sm">
						应
					</div>
					<div className="min-w-0">
						<div className="truncate text-sm font-semibold tracking-tight">应用名称</div>
						<div className="text-[11px] text-zinc-500">HeroUI</div>
					</div>
				</div>
				<nav className="flex gap-1.5 overflow-x-auto px-3 pb-3 md:flex-col md:px-4 md:pb-0" aria-label="主导航">
					{NAV_ITEMS.map((item) => {
						const Icon = item.icon;
						const active = selectedPath === item.to;
						return (
							<Button
								key={item.to}
								fullWidth
								radius="lg"
								size="md"
								variant={active ? "solid" : "light"}
								color={active ? "primary" : "default"}
								className={"justify-start gap-2 " + (active ? "shadow-sm" : "text-zinc-600")}
								startContent={<Icon className="h-4 w-4" />}
								onPress={() => navigate(item.to)}
							>
								{item.label}
							</Button>
						);
					})}
				</nav>
				<div className="mt-auto hidden px-5 pb-5 md:block">
					<Chip size="sm" variant="flat" color="primary">
						HeroUI 2 · Tailwind v4
					</Chip>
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
