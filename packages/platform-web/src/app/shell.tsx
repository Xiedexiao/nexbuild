// App shell: auth gate + route split.
//   /login            -> LoginView
//   /admin/*          -> AdminApp (lazy, admin role only)   [owned by WS5]
//   /*                -> UserApp (lazy)                     [owned by WS4]
// FROZEN structure — features are mounted here; do not add routes outside features/.
import { Spin } from "antd";
import { lazy, Suspense, useEffect, useState } from "react";
import { Navigate, Route, Routes } from "react-router-dom";
import { isEmbed } from "../lib/embed";
import { onBridgeReady } from "../lib/embed-bridge";
import { useAuth } from "./auth";
import { LoginView } from "./login";

const AdminApp = lazy(() => import("../features/admin"));
const UserApp = lazy(() => import("../features/user"));

function FullPageSpin() {
	return (
		<div style={{ minHeight: "100vh", display: "flex", alignItems: "center", justifyContent: "center" }}>
			<Spin size="large" />
		</div>
	);
}

// 嵌入适配：匿名态先等桥接免登 token（宽限 3s），避免登录页闪现；
// 桥接就绪仍无 token 或超时 → 回落手动登录（未配置同步的部署）。
function EmbedLoginGate() {
	const [wait, setWait] = useState(true);
	useEffect(() => {
		const stop = onBridgeReady((b) => {
			// 已有会话 token 立即放行（同步 RPC，不依赖信号时序）
			const t = typeof b.sessionToken === "string" ? b.sessionToken : "";
			if (t !== "") setWait(false);
			b.authToken.connect(() => setWait(false));
			b.pageReady();
		});
		const t = setTimeout(() => setWait(false), 8000);
		return () => {
			stop();
			clearTimeout(t);
		};
	}, []);
	if (wait) return <FullPageSpin />;
	return <LoginView />;
}

export function AppShell() {
	const { phase, user } = useAuth();

	if (phase === "loading") return <FullPageSpin />;

	if (phase === "anonymous" || user === null) {
		return (
			<Routes>
				<Route path="/login" element={isEmbed() ? <EmbedLoginGate /> : <LoginView />} />
				<Route path="*" element={<Navigate to="/login" replace />} />
			</Routes>
		);
	}

	return (
		<Suspense fallback={<FullPageSpin />}>
			<Routes>
				<Route path="/login" element={<Navigate to="/" replace />} />
				<Route path="/admin/*" element={user.role === "admin" ? <AdminApp /> : <Navigate to="/" replace />} />
				<Route path="*" element={<UserApp />} />
			</Routes>
		</Suspense>
	);
}
