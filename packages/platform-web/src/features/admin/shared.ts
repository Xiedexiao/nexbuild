// Small shared helpers for admin pages: error reporting (antd message + 401 logout),
// server-paged table pagination config, and date formatting.
import type { TablePaginationConfig } from "antd";
import { App } from "antd";
import type { CSSProperties } from "react";
import { useCallback } from "react";
import { ApiError } from "../../api/client";
import { useAuth } from "../../app/auth";

export function errorText(err: unknown): string {
	if (err instanceof ApiError) return err.message;
	if (err instanceof Error) return err.message;
	return String(err);
}

/**
 * 404 判定：v3 部署管理端点可能尚未部署（服务端旧构建），也存在“部署记录/容器已被删除”的正常 404。
 * 两种情况都按“该资源不可用”静默呈现（页面给提示文案），不弹全局错误、不触发登出。
 */
export function isNotFoundError(err: unknown): boolean {
	return err instanceof ApiError && err.status === 404;
}

/**
 * Returns a handler that surfaces request errors through antd message and logs out on 401
 * (shell then redirects to /login). The handler also returns the display text so callers can
 * render inline error states (Alert) for list loads.
 */
export function useReportError(): (err: unknown) => string {
	const { logout } = useAuth();
	const { message } = App.useApp();
	return useCallback(
		(err: unknown) => {
			const text = errorText(err);
			if (err instanceof ApiError && err.status === 401) {
				logout();
				return text;
			}
			message.error(text);
			return text;
		},
		[logout, message],
	);
}

/**
 * antd Table pagination bound to server limit/offset paging. When the server response carried
 * no total (bare-array fallback in api.ts toPage), one extra page is offered whenever the
 * current page came back full, so paging still works without a total count.
 */
export function serverPagination(
	total: number | null,
	offset: number,
	limit: number,
	loaded: number,
	onChange: (offset: number, limit: number) => void,
): TablePaginationConfig {
	const effectiveTotal = total ?? offset + loaded + (loaded >= limit ? limit : 0);
	return {
		current: Math.floor(offset / limit) + 1,
		pageSize: limit,
		total: effectiveTotal,
		showSizeChanger: true,
		pageSizeOptions: [10, 20, 50, 100],
		showTotal: total != null ? (t) => `共 ${t} 条` : undefined,
		onChange: (page, pageSize) => onChange((page - 1) * pageSize, pageSize),
	};
}

export function formatDateTime(iso: string | null | undefined): string {
	if (iso == null || iso === "") return "—";
	const date = new Date(iso);
	if (Number.isNaN(date.getTime())) return iso;
	return date.toLocaleString("zh-CN", { hour12: false });
}

export function formatNumber(value: number | null | undefined): string {
	if (value == null) return "—";
	return value.toLocaleString("zh-CN");
}

/** Monospace style for prompt/JSON editors. */
export const MONO_STYLE: CSSProperties = {
	fontFamily: "ui-monospace, SFMono-Regular, Menlo, Consolas, 'Liberation Mono', monospace",
	fontSize: 13,
};
