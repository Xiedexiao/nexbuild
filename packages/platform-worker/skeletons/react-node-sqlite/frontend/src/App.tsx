import { CarryOutOutlined, HomeOutlined } from "@ant-design/icons";
import { Layout, Menu } from "antd";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import BackendHealthBanner from "./components/BackendHealthBanner";
import Home from "./pages/Home";
import Tasks from "./pages/Tasks";

const { Sider, Content } = Layout;

// 布局原型只是 fallback 示例：侧栏+菜单适用于管理/效率工具；内容/阅读类可改顶栏或单列、
// 数据类可改紧凑网格、消费类可改大图节奏。生成时按本应用领域重选布局并改写此处，
// 品牌名/图标/配色一律换成本应用自己的，不要保留骨架默认外观。
// 新页面：1) 放入 src/pages/；2) 在此注册菜单项与 <Route>。
const MENU_ITEMS = [
	{ key: "/", icon: <HomeOutlined />, label: "首页" },
	{ key: "/tasks", icon: <CarryOutOutlined />, label: "示例任务" },
];

export default function App() {
	const navigate = useNavigate();
	const location = useLocation();
	const selectedKey = location.pathname.startsWith("/tasks") ? "/tasks" : "/";

	return (
		<Layout style={{ minHeight: "100vh" }}>
			<Sider theme="light" width={208} breakpoint="lg" collapsedWidth={0} className="app-sider">
				<div className="app-brand">
					<span className="app-brand-dot" aria-hidden />
					<span className="app-brand-name">应用名称</span>
				</div>
				<Menu
					mode="inline"
					selectedKeys={[selectedKey]}
					items={MENU_ITEMS}
					onClick={({ key }) => navigate(key)}
				/>
			</Sider>
			<Layout style={{ background: "transparent" }}>
				<Content className="app-content">
					{/* 后端连通性横幅：恢复后自动消失，勿在页面里重复实现连通性判断 */}
					<BackendHealthBanner />
					<Routes>
						<Route path="/" element={<Home />} />
						<Route path="/tasks" element={<Tasks />} />
						<Route path="*" element={<Navigate to="/" replace />} />
					</Routes>
				</Content>
			</Layout>
		</Layout>
	);
}