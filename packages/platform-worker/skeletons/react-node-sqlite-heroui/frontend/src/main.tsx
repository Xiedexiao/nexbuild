import { HeroUIProvider } from "@heroui/react";
import { StrictMode } from "react";
import { createRoot } from "react-dom/client";
import { HashRouter } from "react-router-dom";
import App from "./App";
import "./styles.css";

// 前缀无关：发布 base 为相对 "./"，应用可能被挂在任意反代子路径下（如 /nexbuild/apps/{slug}/），
// 构建期无从得知真实前缀，故用 hash 路由——路由状态放在 "#" 之后，文档真实路径恒为挂载点，
// BrowserRouter 的 basename 概念随之消失，刷新/深链在任意前缀下都正确（勿改回 BrowserRouter）。
// HeroUIProvider 必须包在应用最外层（toast / overlay 等依赖它）。
const container = document.getElementById("root");
if (container === null) {
	throw new Error("缺少 #root 容器");
}

createRoot(container).render(
	<StrictMode>
		<HeroUIProvider>
			<HashRouter>
				<App />
			</HashRouter>
		</HeroUIProvider>
	</StrictMode>,
);
