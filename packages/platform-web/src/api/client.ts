// HTTP client for the NexBuild control plane. All paths are relative to /api/v1.
// Bearer token comes from the token store (set by the auth provider).
// 前缀无关化：API_BASE 是「相对当前文档」的相对串（见 src/lib/rel-url.ts），fetch 时浏览器以
// 文档 base（挂载点）解析，自动补上任意反代前缀——外部 nginx `location /xxx/ { proxy_pass
// ...:3100/; }` 剥前缀转发即可，平台部署侧零配置。
import { relUrl } from "../lib/rel-url";

// 导出供 sse.ts 拼接事件流连接（与 api() 同源派生，避免两处硬编码）；相对串，fetch 直接可用。
export const API_BASE = relUrl("/api/v1");
export const TOKEN_STORAGE_KEY = "nexbuild-access-token";

// 桌面嵌入免登：cookie 回退（nb_desktop_token 由桌面进程预写）
function readDesktopCookieToken(): string | null {
	if (typeof document === "undefined") return null;
	const m = document.cookie.match(/(?:^|;\s*)nb_desktop_token=([^;]+)/);
	return m ? decodeURIComponent(m[1]) : null;
}

let accessToken: string | null =
	typeof localStorage === "undefined" ? null : (localStorage.getItem(TOKEN_STORAGE_KEY) ?? readDesktopCookieToken());

export function setAccessToken(token: string | null): void {
	accessToken = token;
	if (typeof localStorage === "undefined") return;
	if (token === null) localStorage.removeItem(TOKEN_STORAGE_KEY);
	else localStorage.setItem(TOKEN_STORAGE_KEY, token);
}

export function getAccessToken(): string | null {
	return accessToken;
}

export class ApiError extends Error {
	readonly status: number;
	readonly code: string;
	readonly details: unknown;
	readonly retryable: boolean;

	constructor(status: number, code: string, message: string, details?: unknown, retryable?: boolean) {
		super(message);
		this.name = "ApiError";
		this.status = status;
		this.code = code;
		this.details = details;
		this.retryable = retryable ?? status >= 500;
	}
}

export interface RequestOptions extends Omit<RequestInit, "body"> {
	body?: unknown;
	/** Idempotency-Key header value; required by the server on state-changing commands. */
	idempotencyKey?: string;
	timeoutMs?: number;
	/** query string parameters */
	query?: Record<string, string | number | boolean | undefined>;
}

export function newIdempotencyKey(): string {
	// crypto.randomUUID 仅在安全上下文（HTTPS / localhost）暴露；内网 HTTP 部署下退回
	// getRandomValues 手拼 UUID v4（getRandomValues 在非安全上下文同样可用）。
	if (typeof crypto.randomUUID === "function") return crypto.randomUUID();
	const bytes = crypto.getRandomValues(new Uint8Array(16));
	bytes[6] = (bytes[6] & 0x0f) | 0x40;
	bytes[8] = (bytes[8] & 0x3f) | 0x80;
	const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

export async function api<T>(path: string, options: RequestOptions = {}): Promise<T> {
	const { body, idempotencyKey, timeoutMs = 30_000, query, headers, ...init } = options;
	// 以文档 base（挂载点）解析相对 API_BASE：结果自动带上任意反代前缀，fetch(url.href) 命中
	// /xxx/api/v1/...（剥前缀后平台收到 /api/v1/...）。根路径部署时等价于原 window.location.origin。
	const url = new URL(`${API_BASE}${path}`, document.baseURI);
	if (query) {
		for (const [key, value] of Object.entries(query)) {
			if (value !== undefined) url.searchParams.set(key, String(value));
		}
	}
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const finalHeaders = new Headers(headers);
	finalHeaders.set("Accept", "application/json");
	if (body !== undefined) finalHeaders.set("Content-Type", "application/json");
	if (idempotencyKey) finalHeaders.set("Idempotency-Key", idempotencyKey);
	if (accessToken) finalHeaders.set("Authorization", `Bearer ${accessToken}`);
	try {
		const response = await fetch(url.href, {
			...init,
			headers: finalHeaders,
			body: body === undefined ? undefined : JSON.stringify(body),
			signal: controller.signal,
		});
		if (response.status === 204) return undefined as T;
		const text = await response.text();
		let parsed: unknown = null;
		if (text.length > 0) {
			try {
				parsed = JSON.parse(text);
			} catch {
				// 非 JSON 响应体（网关 404/502 HTML、后端未启动等）：按 null 处理，走下方统一 ApiError。
				parsed = null;
			}
		}
		if (!response.ok) {
			const err = (parsed as { error?: { code?: string; message?: string; details?: unknown; retryable?: boolean } })
				?.error;
			throw new ApiError(
				response.status,
				err?.code ?? "INTERNAL",
				err?.message ?? `request failed: ${response.status}`,
				err?.details,
				err?.retryable,
			);
		}
		return parsed as T;
	} finally {
		clearTimeout(timer);
	}
}

/**
 * Raw binary GET for the message-image lane：返回 Blob（由调用方转 objectURL）。
 * 与 api() 同样的鉴权/前缀无关化，但响应体不按 JSON 解析。
 */
export async function apiBlob(path: string, timeoutMs = 30_000): Promise<Blob> {
	const url = new URL(`${API_BASE}${path}`, document.baseURI);
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	const headers = new Headers();
	headers.set("Accept", "image/*");
	if (accessToken) headers.set("Authorization", `Bearer ${accessToken}`);
	try {
		const response = await fetch(url.href, { headers, signal: controller.signal });
		if (!response.ok) {
			throw new ApiError(response.status, "INTERNAL", `image request failed: ${response.status}`);
		}
		return await response.blob();
	} finally {
		clearTimeout(timer);
	}
}
