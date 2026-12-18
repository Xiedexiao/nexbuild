import { App as AntdApp, ConfigProvider } from "antd";
import zhCN from "antd/locale/zh_CN";
import dayjs from "dayjs";
import "dayjs/locale/zh-cn";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import App from "./App";
import "./styles.css";

dayjs.locale("zh-cn");

// 设计 tokens 的唯一来源：颜色/圆角/字体在此统一，页面里不要写死（详见 src/styles.css）。
// 注意：以下 THEME 只是默认起点，应按本应用领域/受众定制（与 styles.css tokens 保持一致），不要跨项目照搬。
const APP_FONT =
	'"PingFang SC", "Microsoft YaHei", -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, "Helvetica Neue", Arial, sans-serif';
const THEME = {
	token: {
		colorPrimary: "#0070f3",
		borderRadius: 8,
		fontFamily: APP_FONT,
		colorBgLayout: "#f6f7f9",
	},
	components: {
		Layout: { bodyBg: "#f6f7f9", siderBg: "#ffffff" },
		Menu: { itemBorderRadius: 8 },
		Table: { headerBg: "#fafbfc" },
	},
};

// 前缀无关：发布 base 为相对 "./"，应用可能被挂在任意反代子路径下（如 /nexbuild/apps/{slug}/），
// 构建期无从得知真实前缀，故用 hash 路由——路由状态放在 "#" 之后，文档真实路径恒为挂载点，
// BrowserRouter 的 basename 概念随之消失，刷新/深链在任意前缀下都正确（勿改回 BrowserRouter）。
const container = document.getElementById("root");
if (container === null) {
	throw new Error("缺少 #root 容器");
}

createRoot(container).render(
	<StrictMode>
		<ConfigProvider locale={zhCN} theme={THEME}>
			<AntdApp>
				<HashRouter>
					<App />
				</HashRouter>
			</AntdApp>
		</ConfigProvider>
	</StrictMode>,
);
