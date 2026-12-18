// Eval preview harness: serves the built app (frontend/dist or static root), optionally starts the
// built backend (backend/dist/server.js) and reverse-proxies /api, then runs Playwright smoke +
// deterministic layout/UI checks + black-box API assertions. Used by RSI eval deps; never leaks
// child processes, listeners or temp data dirs.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdtemp, readFile, rm, stat } from "node:fs/promises";
import {
	createServer,
	request as httpRequest,
	type IncomingMessage,
	type Server,
	type ServerResponse,
} from "node:http";
import { createServer as createNetServer } from "node:net";
import { tmpdir } from "node:os";
import { extname, join, resolve, sep } from "node:path";
import type { EvalApiCheck } from "../../../platform-eval/src/types.ts";
import { runPreviewSmoke, type SmokeResult } from "../preview/smoke.ts";

const BACKEND_READY_TIMEOUT_MS = 20_000;
const BACKEND_POLL_MS = 200;
const API_CHECK_TIMEOUT_MS = 10_000;
const OUTPUT_TAIL_BYTES = 16 * 1024;
const MAX_LOG_TAIL = 500;

const MIME_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".txt": "text/plain; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
};

export interface EvalPreviewServer {
	/** Web origin serving the built frontend with /api proxied to the backend. */
	url: string;
	/** Direct backend origin (null when no built backend was found). */
	apiUrl: string | null;
	close: () => Promise<void>;
}

function delay(ms: number): Promise<void> {
	return new Promise((resolveDelay) => setTimeout(resolveDelay, ms));
}

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function truncateText(text: string, limit: number): string {
	const trimmed = text.trim().replace(/\s+/g, " ");
	if (trimmed.length <= limit) return trimmed;
	return `${trimmed.slice(0, limit - 1)}…`;
}

async function isFile(path: string): Promise<boolean> {
	try {
		return (await stat(path)).isFile();
	} catch {
		return false;
	}
}

async function findStaticRoot(workspace: string): Promise<string | null> {
	const distDir = join(workspace, "frontend", "dist");
	if (await isFile(join(distDir, "index.html"))) return distDir;
	if (await isFile(join(workspace, "index.html"))) return workspace;
	return null;
}

async function allocatePort(): Promise<number> {
	return new Promise<number>((resolvePort, rejectPort) => {
		const probe = createNetServer();
		probe.once("error", rejectPort);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address !== null ? address.port : 0;
			probe.close(() => resolvePort(port));
		});
	});
}

function sendJson(res: ServerResponse, status: number, payload: unknown): void {
	if (res.headersSent) {
		res.end();
		return;
	}
	res.writeHead(status, { "content-type": "application/json; charset=utf-8", "cache-control": "no-store" });
	res.end(JSON.stringify(payload));
}

async function serveFile(res: ServerResponse, filePath: string, method: string): Promise<void> {
	const content = await readFile(filePath);
	const type = MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
	res.writeHead(200, { "content-type": type, "content-length": content.length, "cache-control": "no-store" });
	if (method === "HEAD") res.end();
	else res.end(content);
}

function proxyApi(req: IncomingMessage, res: ServerResponse, apiPort: number): void {
	const headers = { ...req.headers, host: `127.0.0.1:${apiPort}` };
	const upstream = httpRequest(
		{
			hostname: "127.0.0.1",
			port: apiPort,
			path: req.url ?? "/",
			method: req.method,
			headers,
		},
		(upstreamRes) => {
			res.writeHead(upstreamRes.statusCode ?? 502, upstreamRes.headers);
			upstreamRes.pipe(res);
		},
	);
	upstream.on("error", () => {
		if (!res.headersSent) sendJson(res, 502, { error: "backend unavailable" });
		else res.end();
	});
	req.pipe(upstream);
}

async function handleStaticOrProxy(
	req: IncomingMessage,
	res: ServerResponse,
	context: { staticRoot: string; apiPort: number | null },
): Promise<void> {
	const method = req.method ?? "GET";
	const url = new URL(req.url ?? "/", "http://127.0.0.1");
	let pathname: string;
	try {
		pathname = decodeURIComponent(url.pathname);
	} catch {
		sendJson(res, 400, { error: "bad path" });
		return;
	}
	if (pathname === "/api" || pathname.startsWith("/api/")) {
		if (context.apiPort === null) {
			sendJson(res, 404, { error: "backend unavailable" });
			return;
		}
		proxyApi(req, res, context.apiPort);
		return;
	}
	if (method !== "GET" && method !== "HEAD") {
		sendJson(res, 405, { error: "method not allowed" });
		return;
	}
	const root = resolve(context.staticRoot);
	const candidate = resolve(root, `.${pathname}`);
	if (candidate !== root && !candidate.startsWith(`${root}${sep}`)) {
		sendJson(res, 403, { error: "forbidden" });
		return;
	}
	const filePath = pathname.endsWith("/") ? join(candidate, "index.html") : candidate;
	if (await isFile(filePath)) {
		await serveFile(res, filePath, method);
		return;
	}
	// SPA routes without an extension fall back to index.html.
	if (extname(pathname) === "") {
		const indexPath = join(root, "index.html");
		if (await isFile(indexPath)) {
			await serveFile(res, indexPath, method);
			return;
		}
	}
	sendJson(res, 404, { error: "not found" });
}

interface BackendProcess {
	child: ChildProcess;
	output: () => string;
	dataDir: string;
	apiPort: number;
}

async function waitForBackend(backend: BackendProcess, timeoutMs: number): Promise<void> {
	const deadline = Date.now() + timeoutMs;
	let lastError = "";
	for (;;) {
		if (backend.child.exitCode !== null || backend.child.signalCode !== null) {
			throw new Error(
				`后端服务启动失败（退出码 ${backend.child.exitCode ?? backend.child.signalCode ?? "unknown"}）：${truncateText(backend.output(), MAX_LOG_TAIL)}`,
			);
		}
		try {
			const response = await fetch(`http://127.0.0.1:${backend.apiPort}/health/live`, {
				signal: AbortSignal.timeout(1500),
			});
			if (response.status < 500) return;
			lastError = `GET /health/live 返回 HTTP ${response.status}`;
		} catch (error) {
			lastError = errorMessage(error);
		}
		if (Date.now() >= deadline) {
			throw new Error(
				`后端服务就绪超时（${Math.round(timeoutMs / 1000)}s）：${lastError}；日志：${truncateText(backend.output(), MAX_LOG_TAIL)}`,
			);
		}
		await delay(BACKEND_POLL_MS);
	}
}

function stopBackend(backend: BackendProcess): void {
	const { child } = backend;
	if (child.exitCode !== null || child.signalCode !== null) return;
	try {
		child.kill("SIGTERM");
	} catch {
		// already gone
	}
	setTimeout(() => {
		if (child.exitCode === null && child.signalCode === null) {
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
		}
	}, 500).unref();
}

/** Start a throwaway static+proxy server (and optional backend) for one built workspace. */
export async function startEvalPreviewServer(
	workspace: string,
	options: { backendReadyTimeoutMs?: number } = {},
): Promise<EvalPreviewServer> {
	const staticRoot = await findStaticRoot(workspace);
	if (staticRoot === null) {
		throw new Error("未找到可服务的构建产物（需要 frontend/dist/index.html 或根目录 index.html）");
	}
	const backendDir = join(workspace, "backend");
	const backendEntry = join(backendDir, "dist", "server.js");
	let backend: BackendProcess | null = null;
	if (await isFile(backendEntry)) {
		const apiPort = await allocatePort();
		const dataDir = await mkdtemp(join(tmpdir(), "nb-eval-data-"));
		const child = spawn(process.execPath, [join("dist", "server.js")], {
			cwd: backendDir,
			env: { ...process.env, PORT: String(apiPort), DATA_DIR: dataDir },
			stdio: ["ignore", "pipe", "pipe"],
		});
		let tail = "";
		const append = (chunk: Buffer): void => {
			tail = `${tail}${chunk.toString("utf8")}`.slice(-OUTPUT_TAIL_BYTES);
		};
		child.stdout?.on("data", append);
		child.stderr?.on("data", append);
		backend = { child, output: () => tail, dataDir, apiPort };
	}
	const cleanupBackend = async (): Promise<void> => {
		const current = backend;
		if (current === null) return;
		backend = null;
		stopBackend(current);
		await rm(current.dataDir, { recursive: true, force: true }).catch(() => {});
	};
	if (backend !== null) {
		try {
			await waitForBackend(backend, options.backendReadyTimeoutMs ?? BACKEND_READY_TIMEOUT_MS);
		} catch (error) {
			await cleanupBackend();
			throw error;
		}
	}
	const apiPort = backend?.apiPort ?? null;
	const server: Server = createServer((req, res) => {
		void handleStaticOrProxy(req, res, { staticRoot, apiPort }).catch((error: unknown) => {
			if (!res.headersSent) sendJson(res, 500, { error: errorMessage(error) });
			else res.end();
		});
	});
	try {
		await new Promise<void>((resolveListen, rejectListen) => {
			server.once("error", rejectListen);
			server.listen(0, "127.0.0.1", () => resolveListen());
		});
	} catch (error) {
		await cleanupBackend();
		throw error;
	}
	const address = server.address();
	const webPort = typeof address === "object" && address !== null ? address.port : 0;
	if (webPort === 0) {
		await cleanupBackend();
		throw new Error("评测预览静态服务未能获得监听端口");
	}
	let closed = false;
	const close = async (): Promise<void> => {
		if (closed) return;
		closed = true;
		await new Promise<void>((resolveClose) => {
			server.close(() => resolveClose());
			server.closeAllConnections?.();
		});
		await cleanupBackend();
	};
	return {
		url: `http://127.0.0.1:${webPort}/`,
		apiUrl: apiPort === null ? null : `http://127.0.0.1:${apiPort}`,
		close,
	};
}

/** Black-box HTTP assertions against the eval backend (used as behavior acceptance checks). */
export async function runApiChecks(apiUrl: string | null, checks: readonly EvalApiCheck[]): Promise<string[]> {
	const errors: string[] = [];
	for (const check of checks) {
		const method = check.method ?? "GET";
		if (apiUrl === null) {
			errors.push(`接口验收失败：后端未启动，无法执行 ${method} ${check.path}`);
			continue;
		}
		let target: string;
		try {
			target = new URL(check.path, apiUrl).toString();
		} catch {
			errors.push(`接口验收失败：非法路径 ${check.path}`);
			continue;
		}
		try {
			const response = await fetch(target, {
				method,
				headers: check.body !== undefined ? { "content-type": "application/json" } : undefined,
				body: check.body !== undefined ? JSON.stringify(check.body) : undefined,
				signal: AbortSignal.timeout(API_CHECK_TIMEOUT_MS),
			});
			const text = await response.text();
			const statusOk =
				check.expectStatus !== undefined
					? response.status === check.expectStatus
					: response.status >= 200 && response.status < 300;
			if (!statusOk) {
				errors.push(
					`接口验收失败：${method} ${check.path} 返回 HTTP ${response.status}（期望 ${check.expectStatus ?? "2xx"}）：${truncateText(text, 160)}`,
				);
				continue;
			}
			if (check.expectText !== undefined && check.expectText !== "" && !text.includes(check.expectText)) {
				errors.push(`接口验收失败：${method} ${check.path} 响应未包含“${check.expectText}”`);
			}
		} catch (error) {
			errors.push(`接口验收失败：${method} ${check.path} 请求异常：${errorMessage(error)}`);
		}
	}
	return errors;
}

export interface EvalPreviewSmokeOptions {
	workspace: string;
	captureScreenshots?: boolean;
	apiChecks?: readonly EvalApiCheck[];
	backendReadyTimeoutMs?: number;
}

/**
 * Start preview, run API behavior assertions + browser smoke/layout checks, then tear everything
 * down. Never throws: setup failures surface as a failed smoke result.
 */
export async function runEvalPreviewSmoke(options: EvalPreviewSmokeOptions): Promise<SmokeResult> {
	let preview: EvalPreviewServer;
	try {
		preview = await startEvalPreviewServer(options.workspace, {
			...(options.backendReadyTimeoutMs !== undefined
				? { backendReadyTimeoutMs: options.backendReadyTimeoutMs }
				: {}),
		});
	} catch (error) {
		return { status: "failed", errors: [`评测预览启动失败：${errorMessage(error)}`] };
	}
	try {
		const apiErrors =
			options.apiChecks !== undefined && options.apiChecks.length > 0
				? await runApiChecks(preview.apiUrl, options.apiChecks)
				: [];
		const smoke = await runPreviewSmoke(preview.url, {
			apiPrefix: "/api/",
			layoutChecks: true,
			captureScreenshots: options.captureScreenshots === true,
		});
		if (
			smoke.status === "skipped" &&
			apiErrors.length === 0 &&
			smoke.errors.every((e) => e.includes("无法") || e.includes("未安装") || e.includes("Chromium"))
		) {
			return smoke;
		}
		const errors = [...new Set([...apiErrors, ...smoke.errors])];
		const status: SmokeResult["status"] = apiErrors.length > 0 ? "failed" : smoke.status;
		return {
			...smoke,
			status,
			errors,
		};
	} finally {
		await preview.close();
	}
}
