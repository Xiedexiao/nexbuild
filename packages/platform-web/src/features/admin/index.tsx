// AdminApp — admin console (owned by WS5), mounted by the shell at /admin/* (role=admin gate
// is done by the shell). This file is layout + routing + menu only; each page lives in
// ./pages/*. antd <App> provides the message context consumed by useReportError, and
// ConfigProvider sets the zh_CN locale for built-in component texts.
import {
	ApiOutlined,
	ArrowLeftOutlined,
	AuditOutlined,
	BarChartOutlined,
	CloudServerOutlined,
	ClusterOutlined,
	DashboardOutlined,
	FileTextOutlined,
	LogoutOutlined,
	RocketOutlined,
	SafetyCertificateOutlined,
	SettingOutlined,
	TeamOutlined,
	ThunderboltOutlined,
} from "@ant-design/icons";
import type { MenuProps } from "antd";
import { App, Button, ConfigProvider, Layout, Menu, Space, Spin, Typography } from "antd";
import zhCN from "antd/locale/zh_CN";
import { lazy, Suspense } from "react";
import { Navigate, Route, Routes, useLocation, useNavigate } from "react-router-dom";
import { useAuth } from "../../app/auth";
import "../../styles/admin.css";
import { useNbTheme } from "../../theme";
import { useThemeMode } from "../../theme/mode";
import { ThemeToggle } from "../../theme/theme-toggle";
import AuditsPage from "./pages/audits";
import ModelsPage from "./pages/models";
import OverviewPage from "./pages/overview";
import ReleasesPage from "./pages/releases";
import ReviewsPage from "./pages/reviews";
import RsiPage from "./pages/rsi";
import SettingsPage from "./pages/settings";
import TemplatesPage from "./pages/templates";
import UsagePage from "./pages/usage";
import UsersPage from "./pages/users";

const { Sider, Header, Content } = Layout;

/** 发布与运行（v3 部署管理）按需加载：Docker 资源清单 + 日志面板体积较大，不进入管理台首屏包。 */
const DeploymentsPage = lazy(() => import("./pages/deployments"));
/** MCP 服务页按需加载：JSON 编辑与表格同页，体积不大但与部署页同层级，保持一致的加载策略。 */
const McpServersPage = lazy(() => import("./pages/mcp"));

const PAGE_TITLES: Record<string, string> = {
	overview: "概览",
	users: "用户管理",
	models: "供应商与模型",
	mcp: "MCP 服务",
	templates: "模板管理",
	settings: "平台设置",
	reviews: "发布审核",
	releases: "发布管理",
	deployments: "发布与运行",
	rsi: "自改进",
	usage: "Token 用量",
	audits: "审计日志",
};

const MENU_ITEMS: MenuProps["items"] = [
	{ key: "overview", icon: <DashboardOutlined />, label: "概览" },
	{
		type: "group",
		label: "资源与配置",
		children: [
			{ key: "users", icon: <TeamOutlined />, label: "用户管理" },
			{ key: "models", icon: <ApiOutlined />, label: "供应商与模型" },
			{ key: "templates", icon: <FileTextOutlined />, label: "模板管理" },
			{ key: "mcp", icon: <CloudServerOutlined />, label: "MCP 服务" },
			{ key: "settings", icon: <SettingOutlined />, label: "平台设置" },
		],
	},
	{
		type: "group",
		label: "运维与审计",
		children: [
			{ key: "reviews", icon: <SafetyCertificateOutlined />, label: "发布审核" },
			{ key: "releases", icon: <RocketOutlined />, label: "发布管理" },
			{ key: "deployments", icon: <ClusterOutlined />, label: "发布与运行" },
			{ key: "rsi", icon: <ThunderboltOutlined />, label: "自改进" },
			{ key: "usage", icon: <BarChartOutlined />, label: "Token 用量" },
			{ key: "audits", icon: <AuditOutlined />, label: "审计日志" },
		],
	},
];

function sectionFromPath(pathname: string): string {
	const section = pathname.replace(/^\/admin\/?/, "").split("/")[0];
	return section !== "" && section in PAGE_TITLES ? section : "overview";
}

function AdminLayout() {
	const { user, logout } = useAuth();
	const navigate = useNavigate();
	const location = useLocation();
	const section = sectionFromPath(location.pathname);
	const { effective } = useThemeMode();

	return (
		<Layout className="nb-admin-layout">
			<Sider
				theme={effective}
				width={224}
				collapsedWidth={64}
				collapsible
				breakpoint="lg"
				className="nb-admin-sider"
			>
				<div className="nb-admin-brand">
					<span className="nb-logo-dot" />
					NexBuild 管理台
				</div>
				<div className="nb-admin-sider-scroll">
					<Menu
						theme={effective}
						mode="inline"
						selectedKeys={[section]}
						items={MENU_ITEMS}
						onClick={({ key }) => navigate(key === "overview" ? "/admin" : `/admin/${key}`)}
					/>
				</div>
			</Sider>
			<Layout style={{ minHeight: 0 }}>
				<Header className="nb-admin-header">
					<Typography.Title level={4} style={{ margin: 0 }}>
						{PAGE_TITLES[section]}
					</Typography.Title>
					<Space size={8} className="nb-admin-header-actions">
						<ThemeToggle />
						{/* href 是原生 <a>（非 router 导航），指向 SPA 根路由：hash 路由下用相对 hash "#/"，
						    仅改 hash、保留当前挂载前缀，不会跳到外部根路径。 */}
						<Button
							className="nb-admin-back"
							type="text"
							href="#/"
							icon={<ArrowLeftOutlined />}
							aria-label="返回工作台"
						>
							返回工作台
						</Button>
						<Typography.Text type="secondary" className="nb-admin-user-name">
							{user?.displayName ?? user?.username}
						</Typography.Text>
						<Button
							className="nb-admin-logout"
							type="text"
							icon={<LogoutOutlined />}
							onClick={logout}
							aria-label="退出登录"
						>
							退出
						</Button>
					</Space>
				</Header>
				<Content className="nb-admin-content">
					<Routes>
						<Route index element={<OverviewPage />} />
						<Route path="users" element={<UsersPage />} />
						<Route path="models" element={<ModelsPage />} />
						<Route path="templates" element={<TemplatesPage />} />
						<Route path="settings" element={<SettingsPage />} />
						<Route path="reviews" element={<ReviewsPage />} />
						<Route path="releases" element={<ReleasesPage />} />
						<Route
							path="deployments"
							element={
								<Suspense
									fallback={
										<div style={{ textAlign: "center", padding: 48 }}>
											<Spin />
										</div>
									}
								>
									<DeploymentsPage />
								</Suspense>
							}
						/>
						<Route
							path="mcp"
							element={
								<Suspense
									fallback={
										<div style={{ textAlign: "center", padding: 48 }}>
											<Spin />
										</div>
									}
								>
									<McpServersPage />
								</Suspense>
							}
						/>
						<Route path="rsi" element={<RsiPage />} />
						<Route path="usage" element={<UsagePage />} />
						<Route path="audits" element={<AuditsPage />} />
						<Route path="*" element={<Navigate to="/admin" replace />} />
					</Routes>
				</Content>
			</Layout>
		</Layout>
	);
}

export default function AdminApp() {
	const theme = useNbTheme();
	return (
		<ConfigProvider locale={zhCN} theme={theme}>
			<App>
				<AdminLayout />
			</App>
		</ConfigProvider>
	);
}
