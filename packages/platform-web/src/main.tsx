import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import { AuthProvider } from "./app/auth";
import { AppShell } from "./app/shell";
import "./styles/theme.css";
import { useNbTheme } from "./theme";
import { initTheme } from "./theme/mode";

const container = document.getElementById("root");
if (!container) throw new Error("missing #root");

// hash 路由（前缀无关化的核心之一）：路由状态全部在 "#" 之后，页面真实路径恒等于挂载点
// （根路径 "/" 或任意外部前缀 "/xxx/"）。因此刷新/深链/前进后退都不产生“挂载前缀 vs 应用路由”
// 的歧义路径，basename 概念消失，服务端/部署侧无需知道前缀。
function ThemedRoot(): React.JSX.Element {
	const theme = useNbTheme();
	return (
		<ConfigProvider locale={zhCN} theme={theme}>
			<AntdApp>
				<HashRouter>
					<AuthProvider>
						<AppShell />
					</AuthProvider>
				</HashRouter>
			</AntdApp>
		</ConfigProvider>
	);
}

initTheme();
createRoot(container).render(
	<StrictMode>
		<ThemedRoot />
	</StrictMode>,
);
