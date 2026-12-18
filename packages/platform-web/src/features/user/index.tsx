// UserApp — user-facing web (owned by WS4).
// Routes under /* (excluding /admin/* and /login which are handled by the shell):
//   /            home: miaoda-style composer + my projects grid
//   /templates   模板中心：GET /templates 卡片网格 → 回首页预选模板
//   /gallery     应用市场：GET /gallery 公开应用网格 → 打开 /apps/{slug}/
//   /p/:id       project workspace: timeline + composer + preview/code/releases inspector
import { App as AntdApp, Button, ConfigProvider, Space } from "antd";
import zhCN from "antd/locale/zh_CN";
import { Navigate, Outlet, Route, Routes, useLocation, useNavigate, useParams } from "react-router-dom";
import "../../styles/user.css";
import { isEmbed } from "../../lib/embed";
import { useNbTheme } from "../../theme";
import { ThemeToggle } from "../../theme/theme-toggle";
import { GalleryPage } from "./gallery";
import { HomePage } from "./home";
import { TemplatesPage } from "./templates";
import { UserMenu } from "./user-menu";
import { WorkspacePage } from "./workspace";

const NAV_ITEMS = [
	{ path: "/", label: "首页" },
	{ path: "/templates", label: "模板中心" },
	{ path: "/gallery", label: "应用市场" },
];

function GlobalHeader() {
	const navigate = useNavigate();
	const location = useLocation();
	// 嵌入适配：桌面侧边栏已提供导航，顶栏改用精简版（保留功能导航，隐藏品牌 logo/主题开关/账户菜单）。
	if (isEmbed()) {
		return (
			<header className="nb-header nb-embed-header">
				<nav className="nb-nav" aria-label="主导航">
					{NAV_ITEMS.map((item) => (
						<Button
							key={item.path}
							type="text"
							className={location.pathname === item.path ? "active" : undefined}
							onClick={() => navigate(item.path)}
						>
							{item.label}
						</Button>
					))}
				</nav>
			</header>
		);
	}
	return (
		<header className="nb-header">
			<div className="nb-header-left">
				<button type="button" className="nb-logo" onClick={() => navigate("/")} aria-label="返回首页">
					<span className="nb-logo-dot" />
					智搭
				</button>
				<nav className="nb-nav" aria-label="主导航">
					{NAV_ITEMS.map((item) => (
						<Button
							key={item.path}
							type="text"
							className={location.pathname === item.path ? "active" : undefined}
							onClick={() => navigate(item.path)}
						>
							{item.label}
						</Button>
					))}
				</nav>
			</div>
			<Space size={8}>
				<ThemeToggle className="nb-global-theme-toggle" />
				<UserMenu />
			</Space>
		</header>
	);
}

function StandardLayout() {
	return (
		<>
			<GlobalHeader />
			<Outlet />
		</>
	);
}

function WorkspaceRoute() {
	const params = useParams<{ projectId: string }>();
	const projectId: string | undefined = params.projectId;
	if (projectId === undefined || projectId === "") return <Navigate to="/" replace />;
	return <WorkspacePage projectId={projectId} />;
}

export default function UserApp() {
	const theme = useNbTheme();
	return (
		<ConfigProvider locale={zhCN} theme={theme}>
			<AntdApp>
				<Routes>
					<Route element={<StandardLayout />}>
						<Route path="/" element={<HomePage />} />
						<Route path="/templates" element={<TemplatesPage />} />
						<Route path="/gallery" element={<GalleryPage />} />
					</Route>
					<Route path="/p/:projectId" element={<WorkspaceRoute />} />
					<Route path="*" element={<Navigate to="/" replace />} />
				</Routes>
			</AntdApp>
		</ConfigProvider>
	);
}
