// 登录页氛围背景：懒加载的 WebGL 极光（vendored react-bits Aurora, ogl）。
// - React.lazy 保证 ogl 只进入登录路由的 chunk，user/admin 包不携带。
// - WebGL 探测 + 错误边界：上下文创建失败或 chunk 加载失败时回退为纯 CSS 渐变（容器自带）。
// - document.hidden 时卸载 GL 循环（rAF 本身也会随页面隐藏暂停，这里显式停掉更省资源）。
// - prefers-reduced-motion 时不启动动画背景。
import { Component, lazy, type ReactNode, Suspense, useEffect, useState } from "react";
import { usePrefersReducedMotion } from "../theme/use-reduced-motion";

const Aurora = lazy(() => import("../vendor/react-bits/Aurora"));

function webglAvailable(): boolean {
	try {
		const canvas = document.createElement("canvas");
		const gl = canvas.getContext("webgl2") ?? canvas.getContext("webgl");
		return gl !== null;
	} catch {
		return false;
	}
}

class AuroraErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
	state = { failed: false };

	static getDerivedStateFromError(): { failed: boolean } {
		return { failed: true };
	}

	render(): ReactNode {
		// 渲染失败（无 WebGL / chunk 加载失败）→ 交给容器上的 CSS 渐变兜底。
		return this.state.failed ? null : this.props.children;
	}
}

export function AuroraBackdrop() {
	const [supported] = useState(webglAvailable);
	const [pageVisible, setPageVisible] = useState<boolean>(() => !document.hidden);
	const reducedMotion = usePrefersReducedMotion();

	useEffect(() => {
		const onVisibilityChange = () => setPageVisible(!document.hidden);
		document.addEventListener("visibilitychange", onVisibilityChange);
		return () => document.removeEventListener("visibilitychange", onVisibilityChange);
	}, []);

	const animate = supported && pageVisible && !reducedMotion;

	return (
		<div className={`nb-login-aurora${animate ? "" : " static"}`} aria-hidden>
			{animate ? (
				<AuroraErrorBoundary>
					<Suspense fallback={null}>
						<Aurora colorStops={["#6366f1", "#22d3ee", "#8b5cf6"]} amplitude={1.15} blend={0.55} speed={0.8} />
					</Suspense>
				</AuroraErrorBoundary>
			) : null}
		</div>
	);
}
