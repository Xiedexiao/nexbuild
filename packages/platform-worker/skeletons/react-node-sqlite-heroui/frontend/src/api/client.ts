import axios from "axios";

// 冻结约定：所有接口请求必须使用这个实例。
// baseURL 用相对串 "api"（不含前导斜杠）：axios 会拼出 "api/..." 的相对 URL，浏览器再按
// 当前文档所在目录补全前缀，因此本地/预览/发布、乃至平台被挂到任意反代子路径下都能命中
// 正确的后端，无需在发布期注入绝对 base：
//   本地开发  -> /api（dev server 文档在根目录）
//   平台预览  -> /preview/{id}/api
//   发布访问  -> /apps/{slug}/api（平台再叠加任意外部前缀时也自动带上）
// 平台会把上述路径反向代理到后端，后端路由保持 /api/** 即可，切勿硬编码 http://localhost。
// API 根路径（相对串，无尾斜杠）：axios 与 src/hooks/useBackendHealth.ts 的连通性探测共用此常量。
export const API_BASE = "api";

export const apiClient = axios.create({
	baseURL: API_BASE,
	timeout: 15000,
});

/** 任务状态（与后端 tasks 表 status 字段一致）。 */
export type TaskStatus = "pending" | "doing" | "done";

export interface Task {
	id: number;
	title: string;
	status: TaskStatus;
	description: string | null;
	createdAt: string;
	updatedAt: string;
}

/** 创建/更新任务的请求体（id、时间戳由后端生成）。 */
export interface TaskInput {
	title: string;
	status: TaskStatus;
	description: string | null;
}

export interface TaskListResponse {
	items: Task[];
	total: number;
	page: number;
	pageSize: number;
}

/**
 * 校验列表接口返回形状：网关/静态服务器异常时可能返回 HTML 或空体，直接渲染会导致页面崩溃。
 * 形状不合法时抛错（由调用方 catch 提示 + 触发连通性探测），保证页面永远不会拿到 undefined 渲染。
 */
export function parseTaskList(data: unknown): TaskListResponse {
	if (typeof data !== "object" || data === null) throw new Error("接口返回格式异常");
	const record = data as { items?: unknown; total?: unknown; page?: unknown; pageSize?: unknown };
	if (!Array.isArray(record.items)) throw new Error("接口返回格式异常");
	const items = record.items as Task[];
	const numberOr = (value: unknown, fallback: number): number =>
		typeof value === "number" && Number.isFinite(value) ? value : fallback;
	return {
		items,
		total: numberOr(record.total, items.length),
		page: numberOr(record.page, 1),
		pageSize: numberOr(record.pageSize, items.length),
	};
}
