// NexBuild application runtime entrypoint (specs/zhida/20-deployment.md §2.1).
//
// Ships inside the platform-maintained base image `nexbuild-app-runtime:1`; every published
// release image is `FROM nexbuild-app-runtime:1` plus COPY of the release artifacts:
//   /app/static/**   frontend build output (index.html + hashed assets)
//   /app/server/**   optional node backend (server.js entry), started as a child process
//
// Responsibilities:
//   (a) serve /app/static/** with SPA fallback and correct content types
//   (b) when the release manifest's backend entry exists (default /app/server/server.js, compiled
//       TS backends use server/dist/server.js), spawn it on an internal port and reverse-proxy to it
//   (c) GET /health/live -> 200 JSON (process liveness; this is the container healthcheck path)
//   (d) exit non-zero when the backend keeps dying (restart budget), so the container restart
//       policy and the platform deployer both observe a real failure instead of a half-dead app
//
// Routing precedence for one request (first match wins):
//   1. /health/live, /health/ready                      runtime health endpoints (never proxied)
//   2. exact static file (or directory + index.html)    served from STATIC_DIR
//   3. /api/* (and /api)                                reverse-proxied to the backend
//   4. SPA fallback: index.html for extension-less GET navigations
//   5. any other path                                   reverse-proxied to the backend
//   6. nothing matched                                  404 JSON
//
// Zero dependencies (node:http only) so the base image stays a thin node:24-alpine layer.
import { spawn } from "node:child_process";
import { createReadStream, existsSync, readFileSync, statSync } from "node:fs";
import { request as httpRequest, createServer } from "node:http";
import { connect as netConnect } from "node:net";
import { dirname, extname, join, normalize, resolve, sep } from "node:path";

const PORT = intEnv("PORT", 3000);
/** internal port for the optional backend; never exposed outside the container */
const BACKEND_PORT = intEnv("BACKEND_PORT", PORT + 1);
const STATIC_DIR = process.env.STATIC_DIR || "/app/static";

/**
 * Backend entry resolution: explicit SERVER_ENTRY env wins (tests, custom images); otherwise the
 * release manifest decides — compiled TypeScript backends publish entry "server/dist/server.js"
 * (40-fullstack-template §3.4), plain-JS backends "server/server.js". The manifest's own directory
 * is the app root (/app in images, a temp dir under test via APP_MANIFEST).
 */
function manifestServerEntry() {
	const manifestPath = process.env.APP_MANIFEST || "/app/manifest.json";
	try {
		const manifest = JSON.parse(readFileSync(manifestPath, "utf8"));
		if (manifest && manifest.kind === "node" && typeof manifest.entry === "string" && manifest.entry.length > 0) {
			return join(dirname(manifestPath), manifest.entry.replace(/^\/+/, ""));
		}
	} catch {
		// no/unparsable manifest → default entry below
	}
	return null;
}

const SERVER_ENTRY = process.env.SERVER_ENTRY || manifestServerEntry() || "/app/server/server.js";
const SERVER_DIR = dirname(SERVER_ENTRY);
/** publishing may keep the full /apps/{slug}/… path; strip it when the proxy forwards it verbatim */
const STRIP_APPS_PREFIX = process.env.STRIP_APPS_PREFIX !== "0";
const BASE_PATH = normalizeBasePath(process.env.BASE_PATH);

const BACKEND_MAX_RESTARTS = intEnv("BACKEND_MAX_RESTARTS", 3);
const BACKEND_RESTART_WINDOW_MS = intEnv("BACKEND_RESTART_WINDOW_MS", 60_000);
const BACKEND_RESTART_DELAY_MS = intEnv("BACKEND_RESTART_DELAY_MS", 500);
const BACKEND_PROBE_TIMEOUT_MS = intEnv("BACKEND_PROBE_TIMEOUT_MS", 1_000);
/** fast readiness polls right after a spawn, then a slow re-poll while the backend is down */
const BACKEND_READY_POLL_MS = intEnv("BACKEND_READY_POLL_MS", 500);
const BACKEND_READY_BUDGET_MS = intEnv("BACKEND_READY_BUDGET_MS", 30_000);
const BACKEND_READY_IDLE_POLL_MS = intEnv("BACKEND_READY_IDLE_POLL_MS", 5_000);
const SHUTDOWN_GRACE_MS = intEnv("SHUTDOWN_GRACE_MS", 5_000);

const INDEX_FILE = "index.html";
const HEALTH_LIVE_PATH = "/health/live";
const HEALTH_READY_PATH = "/health/ready";

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".txt": "text/plain; charset=utf-8",
	".md": "text/markdown; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".csv": "text/csv; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".ico": "image/x-icon",
	".bmp": "image/bmp",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".eot": "application/vnd.ms-fontobject",
	".wasm": "application/wasm",
	".mp3": "audio/mpeg",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".pdf": "application/pdf",
	".zip": "application/zip",
	".gz": "application/gzip",
};

function intEnv(name, fallback) {
	const raw = process.env[name];
	if (raw === undefined || raw === "") return fallback;
	const parsed = Number.parseInt(raw, 10);
	return Number.isFinite(parsed) ? parsed : fallback;
}

function normalizeBasePath(value) {
	if (value === undefined || value === "" || value === "/") return "";
	const withLeading = value.startsWith("/") ? value : `/${value}`;
	return withLeading.endsWith("/") ? withLeading.slice(0, -1) : withLeading;
}

function log(message, meta) {
	const line = meta === undefined ? message : `${message} ${JSON.stringify(meta)}`;
	console.log(`${new Date().toISOString()} [app-runtime] ${line}`);
}

function contentTypeFor(filePath) {
	return MIME_TYPES[extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

function json(res, status, body, extraHeaders) {
	const payload = Buffer.from(`${JSON.stringify(body)}\n`, "utf8");
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": String(payload.length),
		"cache-control": "no-store",
		...(extraHeaders ?? {}),
	});
	res.end(payload);
}

/**
 * Strip the platform route prefix so the app always sees its own root-relative paths, whether the
 * published app is served at `/` (direct container access) or behind `/apps/{slug}` (api proxy).
 */
function normalizeRequestPath(rawUrl) {
	let path = rawUrl.split("?")[0].split("#")[0];
	try {
		path = decodeURIComponent(path);
	} catch {
		// keep the raw path when it is not valid percent-encoding; the file lookup will 404
	}
	if (BASE_PATH !== "" && (path === BASE_PATH || path.startsWith(`${BASE_PATH}/`))) {
		path = path.slice(BASE_PATH.length) || "/";
	}
	if (STRIP_APPS_PREFIX && path.startsWith("/apps/")) {
		const rest = path.slice("/apps/".length);
		const slash = rest.indexOf("/");
		path = slash === -1 ? "/" : rest.slice(slash);
	}
	return path === "" ? "/" : path;
}

/** Resolve a URL path inside STATIC_DIR; null when it escapes the root (path traversal). */
function resolveStatic(pathname) {
	const relative = normalize(pathname).replace(/^(\.\.[/\\])+/, "");
	const target = resolve(join(STATIC_DIR, relative));
	if (target !== STATIC_DIR && !target.startsWith(STATIC_DIR + sep)) return null;
	return target;
}

function staticFileFor(pathname) {
	const target = resolveStatic(pathname);
	if (target === null) return { kind: "forbidden" };
	let stats;
	try {
		stats = statSync(target);
	} catch {
		return { kind: "missing" };
	}
	if (stats.isDirectory()) {
		const index = join(target, INDEX_FILE);
		try {
			const indexStats = statSync(index);
			if (indexStats.isFile()) return { kind: "file", path: index, stats: indexStats };
		} catch {
			// directory without index.html: fall through to SPA/proxy handling
		}
		return { kind: "missing" };
	}
	if (!stats.isFile()) return { kind: "missing" };
	return { kind: "file", path: target, stats };
}

function cacheControlFor(filePath) {
	const name = filePath.slice(filePath.lastIndexOf(sep) + 1);
	if (name === INDEX_FILE) return "no-cache";
	if (filePath.includes(`${sep}assets${sep}`) || /\.[0-9a-fA-F]{8,}\./.test(name)) {
		return "public, max-age=31536000, immutable";
	}
	return "public, max-age=3600";
}

function sendFile(req, res, file) {
	const headers = {
		"content-type": contentTypeFor(file.path),
		"content-length": String(file.stats.size),
		"last-modified": file.stats.mtime.toUTCString(),
		"cache-control": cacheControlFor(file.path),
		"x-content-type-options": "nosniff",
	};
	res.writeHead(200, headers);
	if (req.method === "HEAD") {
		res.end();
		return;
	}
	const stream = createReadStream(file.path);
	stream.on("error", () => res.destroy());
	stream.pipe(res);
}

function indexFile() {
	try {
		const stats = statSync(join(STATIC_DIR, INDEX_FILE));
		return stats.isFile() ? { path: join(STATIC_DIR, INDEX_FILE), stats } : null;
	} catch {
		return null;
	}
}

/**
 * Browser navigation (SPA route) detection: only an explicit text/html Accept header counts, so API
 * clients using fetch/curl (Accept: *\/*) still reach the backend for non-static paths.
 */
function looksLikeNavigation(req, pathname) {
	if (req.method !== "GET" && req.method !== "HEAD") return false;
	const accept = String(req.headers.accept ?? "");
	if (!accept.includes("text/html")) return false;
	const last = pathname.slice(pathname.lastIndexOf("/") + 1);
	return !last.includes(".");
}

// --- backend supervision -------------------------------------------------------------------

/** @type {{child: import("node:child_process").ChildProcess | null, restartTimes: number[], ready: boolean, lastError: string | null, stopping: boolean, startedAt: number | null}} */
const backend = { child: null, restartTimes: [], ready: false, lastError: null, stopping: false, startedAt: null };
/** @type {NodeJS.Timeout | null} */
let readinessTimer = null;
const BACKEND_ENABLED = existsSync(SERVER_ENTRY);

/** Platform credentials must never leak into generated app code (20-deployment.md §7). */
const DENIED_ENV_KEYS = new Set([
	"DATABASE_URL",
	"REDIS_URL",
	"JWT_SECRET",
	"POSTGRES_PASSWORD",
	"BOOTSTRAP_ADMIN_PASSWORD",
	"DOCKER_HOST",
	"DOCKER_SOCKET",
	"NB_DEPLOYER_DROP_PRIVS",
]);

function backendEnv() {
	const env = {};
	for (const [key, value] of Object.entries(process.env)) {
		if (value === undefined) continue;
		if (DENIED_ENV_KEYS.has(key) || key.startsWith("NB_")) continue;
		env[key] = value;
	}
	env.PORT = String(BACKEND_PORT);
	env.NODE_ENV = env.NODE_ENV || "production";
	// /app is read-only in managed containers: point every scratch path at the /tmp tmpfs.
	env.HOME = env.HOME || "/tmp";
	return env;
}

/** TCP readiness probe used by /health/ready and by the startup log line. */
function probeBackend() {
	return new Promise((resolveProbe) => {
		if (!BACKEND_ENABLED) {
			resolveProbe(false);
			return;
		}
		const socket = netConnect({ host: "127.0.0.1", port: BACKEND_PORT });
		const done = (ok) => {
			socket.removeAllListeners();
			socket.destroy();
			resolveProbe(ok);
		};
		socket.setTimeout(BACKEND_PROBE_TIMEOUT_MS);
		socket.once("connect", () => done(true));
		socket.once("timeout", () => done(false));
		socket.once("error", () => done(false));
	});
}

/** One bounded readiness attempt; returns the (possibly unchanged) ready flag. */
async function refreshBackendReadiness() {
	const wasReady = backend.ready;
	backend.ready = backend.child !== null && (await probeBackend());
	if (backend.ready !== wasReady) {
		log(backend.ready ? "backend ready" : "backend not ready", { port: BACKEND_PORT });
	}
	return backend.ready;
}

/**
 * Readiness must be driven by THIS process, not by whoever happens to call /health/ready: the
 * container healthcheck (and the deployer's health gate) poll /health/live, which only reports the
 * flag. Without the loops below a freshly deployed full-stack container reported healthy while every
 * /api/* request answered 503 APP_BACKEND_UNAVAILABLE until something probed /health/ready once.
 *   - after every spawn: poll every 500ms for up to 30s
 *   - while still not ready: keep re-polling every 5s (slow-starting backends)
 *   - the /api/* proxy additionally performs one lazy attempt before answering 503
 */
function startReadinessPolling() {
	if (!BACKEND_ENABLED) return;
	clearTimeout(readinessTimer);
	const budgetEndsAt = Date.now() + BACKEND_READY_BUDGET_MS;
	const tick = async () => {
		readinessTimer = null;
		if (backend.stopping || backend.child === null || backend.ready) return;
		if (await refreshBackendReadiness()) return;
		const delay = Date.now() < budgetEndsAt ? BACKEND_READY_POLL_MS : BACKEND_READY_IDLE_POLL_MS;
		readinessTimer = setTimeout(() => void tick(), delay);
		readinessTimer.unref?.();
	};
	readinessTimer = setTimeout(() => void tick(), 50);
	readinessTimer.unref?.();
}

function stopReadinessPolling() {
	if (readinessTimer !== null) {
		clearTimeout(readinessTimer);
		readinessTimer = null;
	}
}

function startBackend() {
	if (!BACKEND_ENABLED || backend.stopping) return;
	backend.startedAt = Date.now();
	backend.ready = false;
	const child = spawn(process.execPath, [SERVER_ENTRY], {
		cwd: SERVER_DIR,
		env: backendEnv(),
		stdio: "inherit",
	});
	backend.child = child;
	log("backend started", { entry: SERVER_ENTRY, port: BACKEND_PORT, pid: child.pid });
	startReadinessPolling();
	child.once("error", (error) => {
		backend.lastError = `spawn failed: ${error.message}`;
		log("backend spawn failed", { error: error.message });
	});
	child.once("exit", (code, signal) => {
		backend.child = null;
		backend.ready = false;
		stopReadinessPolling();
		if (backend.stopping) {
			log("backend stopped", { code, signal });
			return;
		}
		backend.lastError = `backend exited (code=${code ?? "-"} signal=${signal ?? "-"})`;
		log("backend exited", { code, signal });
		const now = Date.now();
		const window = BACKEND_RESTART_WINDOW_MS;
		backend.restartTimes = backend.restartTimes.filter((at) => now - at < window);
		if (backend.restartTimes.length >= BACKEND_MAX_RESTARTS) {
			// (d) repeated backend deaths are a fatal app failure: exit non-zero so Docker's restart
			// policy restarts the container (unless-stopped) and the deployer records a failure.
			log("backend died repeatedly; exiting", {
				restarts: backend.restartTimes.length,
				windowMs: window,
				lastError: backend.lastError,
			});
			shutdown(1, "backend-crash-loop");
			return;
		}
		backend.restartTimes.push(now);
		setTimeout(() => startBackend(), BACKEND_RESTART_DELAY_MS);
	});
}

async function proxyToBackend(req, res, pathname) {
	if (!backend.ready && backend.child !== null && !backend.stopping) {
		// one bounded attempt: a slow-starting backend must not be reported as permanently unavailable
		await refreshBackendReadiness().catch(() => false);
	}
	if (backend.child === null || !backend.ready) {
		json(res, 503, {
			error: { code: "APP_BACKEND_UNAVAILABLE", message: "应用后端尚未就绪", retryable: true },
		});
		return;
	}
	const headers = { ...req.headers };
	delete headers.connection;
	delete headers["proxy-connection"];
	delete headers["keep-alive"];
	delete headers["transfer-encoding"];
	delete headers.upgrade;
	headers.host = `127.0.0.1:${BACKEND_PORT}`;
	const query = (req.url ?? "").includes("?") ? `?${(req.url ?? "").split("?")[1]}` : "";
	const upstream = httpRequest(
		{ host: "127.0.0.1", port: BACKEND_PORT, method: req.method, path: `${pathname}${query}`, headers },
		(response) => {
			const outHeaders = { ...response.headers };
			delete outHeaders.connection;
			delete outHeaders["keep-alive"];
			delete outHeaders["transfer-encoding"];
			res.writeHead(response.statusCode ?? 502, outHeaders);
			response.pipe(res);
		},
	);
	upstream.on("error", (error) => {
		backend.ready = false;
		backend.lastError = error.message;
		if (res.headersSent) {
			res.destroy();
			return;
		}
		json(res, 502, {
			error: { code: "APP_BACKEND_UNAVAILABLE", message: `后端转发失败：${error.message}`, retryable: true },
		});
	});
	req.pipe(upstream);
}

// --- http server ---------------------------------------------------------------------------

const server = createServer((req, res) => {
	const pathname = normalizeRequestPath(req.url ?? "/");

	if (pathname === HEALTH_LIVE_PATH) {
		// (c) liveness: always 200 while this process runs; the body reports backend detail so the
		// deployer/admin view can distinguish "static only" from "backend degraded".
		json(res, 200, {
			status: "ok",
			backend: BACKEND_ENABLED ? (backend.ready ? "up" : "down") : "absent",
			uptimeSeconds: Math.round(process.uptime()),
			port: PORT,
		});
		return;
	}
	if (pathname === HEALTH_READY_PATH) {
		void refreshBackendReadiness().then(() => {
			const ok = !BACKEND_ENABLED || backend.ready;
			json(res, ok ? 200 : 503, {
				status: ok ? "ready" : "degraded",
				backend: BACKEND_ENABLED ? (backend.ready ? "up" : "down") : "absent",
				lastError: backend.lastError,
			});
		});
		return;
	}

	const found = staticFileFor(pathname);
	if (found.kind === "forbidden") {
		json(res, 403, { error: { code: "FORBIDDEN", message: "非法路径", retryable: false } });
		return;
	}
	if (found.kind === "file") {
		sendFile(req, res, found);
		return;
	}

	if (pathname === "/api" || pathname.startsWith("/api/")) {
		void proxyToBackend(req, res, pathname);
		return;
	}

	if (looksLikeNavigation(req, pathname)) {
		const index = indexFile();
		if (index !== null) {
			// (a) SPA fallback
			sendFile(req, res, index);
			return;
		}
	}

	if (BACKEND_ENABLED) {
		// (b) non-static paths belong to the backend when the release ships one
		void proxyToBackend(req, res, pathname);
		return;
	}

	if (pathname === "/") {
		const index = indexFile();
		if (index !== null) {
			sendFile(req, res, index);
			return;
		}
	}
	json(res, 404, { error: { code: "NOT_FOUND", message: `未找到资源：${pathname}`, retryable: false } });
});

let exiting = false;
function shutdown(code, reason) {
	if (exiting) return;
	exiting = true;
	backend.stopping = true;
	stopReadinessPolling();
	log("shutting down", { reason, code });
	const child = backend.child;
	if (child !== null && child.pid !== undefined) {
		child.kill("SIGTERM");
		setTimeout(() => {
			try {
				child.kill("SIGKILL");
			} catch {
				// already gone
			}
		}, SHUTDOWN_GRACE_MS).unref();
	}
	server.close(() => process.exit(code));
	setTimeout(() => process.exit(code), SHUTDOWN_GRACE_MS + 500).unref();
}

process.on("SIGTERM", () => shutdown(0, "SIGTERM"));
process.on("SIGINT", () => shutdown(0, "SIGINT"));
process.on("unhandledRejection", (reason) => log("unhandled rejection", { reason: String(reason) }));

if (BACKEND_ENABLED) startBackend();
server.listen(PORT, "0.0.0.0", () => {
	log("listening", {
		port: PORT,
		staticDir: STATIC_DIR,
		backend: BACKEND_ENABLED ? `${SERVER_ENTRY} -> 127.0.0.1:${BACKEND_PORT}` : "absent",
	});
});
