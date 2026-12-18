// Auth context: JWT bearer token in localStorage + current user.
import type { AuthResponse, UserDto } from "@nexbuild/platform-shared";
import type { ReactNode } from "react";
import { createContext, useCallback, useContext, useEffect, useMemo, useState } from "react";
import { ApiError, api, getAccessToken, newIdempotencyKey, setAccessToken } from "../api/client";
import { isEmbed } from "../lib/embed";
import { getBridge, onBridgeReady } from "../lib/embed-bridge";

export type AuthPhase = "loading" | "anonymous" | "authenticated";

export interface AuthState {
	phase: AuthPhase;
	user: UserDto | null;
	login: (username: string, password: string) => Promise<UserDto>;
	register: (username: string, password: string, displayName?: string) => Promise<UserDto>;
	logout: () => void;
	refreshMe: () => Promise<void>;
}

const AuthContext = createContext<AuthState | null>(null);

export function useAuth(): AuthState {
	const value = useContext(AuthContext);
	if (value === null) throw new Error("useAuth must be used inside <AuthProvider>");
	return value;
}

export function AuthProvider({ children }: { children: ReactNode }) {
	const [phase, setPhase] = useState<AuthPhase>("loading");
	const [user, setUser] = useState<UserDto | null>(null);

	const refreshMe = useCallback(async () => {
		if (getAccessToken() === null) {
			setPhase("anonymous");
			setUser(null);
			return;
		}
		try {
			const me = await api<UserDto>("/auth/me", { timeoutMs: 10_000 });
			setUser(me);
			setPhase("authenticated");
		} catch (error) {
			if (error instanceof ApiError && (error.status === 401 || error.status === 403)) {
				setAccessToken(null);
				// 嵌入适配 P3：401 上报桌面重跑免登编排
				if (isEmbed()) getBridge()?.authExpired();
			}
			setUser(null);
			setPhase("anonymous");
		}
	}, []);

	useEffect(() => {
		void refreshMe();
	}, [refreshMe]);

	// 嵌入适配 P3：桌面桥接下发 JWT → 直接写入并刷新会话（打开即登录）
	useEffect(() => {
		return onBridgeReady((b) => {
			// 增量更新通道（token 轮换时推送）
			b.authToken.connect((token) => {
				setAccessToken(token);
				void refreshMe();
			});
			// 首次获取：同步读取属性（QWebChannel 属性=同步 RPC，必然可达；
			// 信号在 JS 调用 Slot 期间 emit 的时序下可能丢失）
			const initial = typeof b.sessionToken === "string" ? b.sessionToken : "";
			if (initial !== "") {
				setAccessToken(initial);
				void refreshMe();
			}
			// 桌面侧若无缓存 token，借此触发拉取，完成后走上面的信号通道
			b.pageReady();
		});
	}, [refreshMe]);

	const login = useCallback(async (username: string, password: string) => {
		const response = await api<AuthResponse>("/auth/login", {
			method: "POST",
			body: { username, password },
			idempotencyKey: newIdempotencyKey(),
		});
		setAccessToken(response.accessToken);
		setUser(response.user);
		setPhase("authenticated");
		return response.user;
	}, []);

	const register = useCallback(async (username: string, password: string, displayName?: string) => {
		const response = await api<AuthResponse>("/auth/register", {
			method: "POST",
			body: { username, password, displayName },
			idempotencyKey: newIdempotencyKey(),
		});
		setAccessToken(response.accessToken);
		setUser(response.user);
		setPhase("authenticated");
		return response.user;
	}, []);

	const logout = useCallback(() => {
		setAccessToken(null);
		setUser(null);
		setPhase("anonymous");
	}, []);

	const state = useMemo(
		() => ({ phase, user, login, register, logout, refreshMe }),
		[phase, user, login, register, logout, refreshMe],
	);

	return <AuthContext.Provider value={state}>{children}</AuthContext.Provider>;
}
