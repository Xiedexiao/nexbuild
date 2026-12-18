#!/usr/bin/env node
// NexBuild local end-to-end integration test (runbook §A automated).
// Prereqs: postgres on 127.0.0.1:5433 and redis on 127.0.0.1:6380 (deploy/docker-compose.infra.yml
// or the main compose debug ports), database "nexbuild_e2e" created (see --reset-db hint below),
// repo built (npm run build + platform-* workspaces).
//
// Spawns: mock provider (:18099), platform-server (:18090), platform-worker.
// v1 chain (steps 1-16, regression baseline): auth -> admin model config -> project create ->
//            generation over SSE -> workspace files -> preview start/serve -> publish -> /apps serving
//            -> rollback/offline -> settings effect -> isolation -> cancel.
// v2 chain (steps 17-25, specs/zhida/10-features-v2.md §3): templates + templateKey echo ->
//            full-stack generation (frontend/+backend/) -> preview frontend + /api proxy ->
//            node artifact publish + supervised runtime (/apps frontend + /api/hello) ->
//            restart-runtime -> visibility + gallery (+gallery_enabled toggle) -> source export ZIP ->
//            conversation list/copy branch + conversation.copied -> runtime offline.
// v3 chain (steps 26-36, specs/zhida/20-deployment.md §5): publish -> user deployment DTO converges
//            (running/healthy/container/imageDigest/drift=false) -> admin resources inventory (labels,
//            limits, /data volume, runtime network + IP) -> logs tail -> restart action -> redeploy
//            action -> admin list/operations pagination + non-admin 403 -> reconciler drift
//            (docker stop -> drift event -> self-heal) -> fixed network subnets -> offline ->
//            remove (volume kept) + final remove -> rollback content switch.
// v3.5 defect round (steps 38-42, specs/zhida/30-defect-backlog.md 验收): private-app visibility matrix
//            (anonymous 401 / app-access token + nb_app_access cookie 200 / public anonymous 200) ->
//            GET /previews list + stop through the list path -> conversation archive/unarchive ->
//            admin q search on deployments + releases -> conditional worker egress probe.
// Container-level assertions need a real deployer: E2E_EXTERNAL=1 (deliverable stack) enforces them,
// the self-spawned local variant only with E2E_DOCKER=1, and E2E_SKIP_DOCKER=1 skips them anywhere.
// The egress probe additionally honours E2E_SKIP_EGRESS=1 and skips when this host is offline.
// Exit code 0 = all assertions passed. 2 = preflight (stale port). 130 = SIGINT.

import { spawn, spawnSync } from "node:child_process";
import { createHash, randomUUID } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";

const ROOT = resolve(import.meta.dirname, "..");
// External mode: run the same assertions against an already-running stack (e.g. docker compose
// behind the web entry). Enable with E2E_EXTERNAL=1 E2E_API_BASE=http://localhost:3100
// and E2E_PROVIDER_BASE_URL=http://mock:18099/v1 (the worker resolves the mock inside its network).
const EXTERNAL = process.env.E2E_EXTERNAL === "1";
const API = process.env.E2E_API_BASE ?? "http://127.0.0.1:18090";
const PROVIDER_BASE_URL = process.env.E2E_PROVIDER_BASE_URL ?? `http://127.0.0.1:${process.env.E2E_MOCK_PORT ?? 18099}/v1`;
const MOCK_PORT = Number(process.env.E2E_MOCK_PORT ?? 18099);
const PG_PORT = Number(process.env.E2E_PG_PORT ?? 5433);
const REDIS_PORT = Number(process.env.E2E_REDIS_PORT ?? 6380);
// Dedicated redis DB index: BullMQ consumers from other environments (stale smokes, dev stacks)
// share the redis instance; a different logical DB prevents cross-talk job stealing.
const REDIS_DB = process.env.E2E_REDIS_DB ?? "9";
const DB_NAME = process.env.E2E_DB ?? "nexbuild_e2e";
const JWT_SECRET = process.env.E2E_JWT_SECRET ?? "e2e-secret-0123456789abcdef0123456789abcdef";
const ADMIN_USER = process.env.E2E_ADMIN_USER ?? "e2eadmin";
const ADMIN_PASS = process.env.E2E_ADMIN_PASS ?? "E2E-Admin-Pass-123";

let failures = 0;
let adminToken = null;
let stepNo = 0;
function step(name) {
	stepNo += 1;
	console.log(`\n== [${stepNo}] ${name}`);
}
function ok(msg) {
	console.log(`  PASS: ${msg}`);
}
function fail(msg) {
	failures += 1;
	console.error(`  FAIL: ${msg}`);
}
function assert(cond, msg) {
	if (cond) ok(msg);
	else fail(msg);
	return cond;
}

const children = [];
/** preview ids opened by this run: stopped in cleanup so the per-user preview quota stays free. */
const openedPreviews = [];
function track(child, name) {
	children.push({ child, name });
	child.on("exit", (code) => {
		if (code !== 0 && code !== null && !shuttingDown) console.error(`  [warn] ${name} exited code ${code}`);
	});
	return child;
}
let shuttingDown = false;
function cleanup() {
	shuttingDown = true;
	for (const { child } of children) {
		try {
			child.kill("SIGTERM");
		} catch {}
	}
}
process.on("exit", cleanup);
process.on("SIGINT", () => {
	cleanup();
	process.exit(130);
});

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function waitHttp(url, { timeoutMs = 60_000, headers } = {}) {
	const deadline = Date.now() + timeoutMs;
	let lastErr = "timeout";
	while (Date.now() < deadline) {
		try {
			const res = await fetch(url, { headers, signal: AbortSignal.timeout(3000) });
			if (res.ok) return true;
			lastErr = `http ${res.status}`;
		} catch (err) {
			lastErr = String(err?.message ?? err);
		}
		await sleep(700);
	}
	throw new Error(`${url} not ready: ${lastErr}`);
}

async function req(method, path, { body, token, idem = true, raw } = {}) {
	const headers = { Accept: "application/json" };
	if (body !== undefined) headers["Content-Type"] = "application/json";
	if (token) headers.Authorization = `Bearer ${token}`;
	if (idem && method !== "GET") headers["Idempotency-Key"] = randomUUID();
	const res = await fetch(`${API}/api/v1${path}`, {
		method,
		headers,
		body: body === undefined ? undefined : JSON.stringify(body),
		signal: AbortSignal.timeout(30_000),
	});
	const text = await res.text();
	const parsed = raw ? text : text.length > 0 ? JSON.parse(text) : null;
	return { status: res.status, body: parsed };
}

async function mustReq(method, path, opts) {
	const res = await req(method, path, opts);
	if (res.status >= 400) throw new Error(`${method} ${path} -> ${res.status}: ${JSON.stringify(res.body)?.slice(0, 300)}`);
	return res.body;
}

// ---- SSE: collect events until a terminal turn event or timeout ----
async function collectEvents(conversationId, token, { after = 0, untilType, timeoutMs = 180_000 } = {}) {
	const events = [];
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), timeoutMs);
	try {
		const res = await fetch(`${API}/api/v1/conversations/${conversationId}/events?after=${after}`, {
			headers: { Authorization: `Bearer ${token}`, Accept: "text/event-stream", "Last-Event-ID": String(after) },
			signal: controller.signal,
		});
		if (!res.ok || !res.body) throw new Error(`sse http ${res.status}`);
		const reader = res.body.getReader();
		const decoder = new TextDecoder();
		let buf = "";
		let dataLines = [];
		for (;;) {
			const { done, value } = await reader.read();
			if (done) break;
			buf += decoder.decode(value, { stream: true });
			let nl;
			while ((nl = buf.indexOf("\n")) >= 0) {
				const line = buf.slice(0, nl).replace(/\r$/, "");
				buf = buf.slice(nl + 1);
				if (line === "") {
					if (dataLines.length > 0) {
						try {
							const ev = JSON.parse(dataLines.join("\n"));
							events.push(ev);
							if (untilType && ev.type === untilType) return events;
							if (["turn.failed", "turn.cancelled"].includes(ev.type) && untilType !== "preview.ready") {
								if (untilType && untilType !== "turn.completed") return events;
							}
						} catch {}
					}
					dataLines = [];
					continue;
				}
				if (line.startsWith("data:")) dataLines.push(line.slice(5).replace(/^ /, ""));
			}
		}
	} catch (err) {
		if (!controller.signal.aborted) throw err;
	} finally {
		clearTimeout(timer);
		controller.abort();
	}
	return events;
}

function sha24(id) {
	return createHash("sha256").update(id).digest("hex").slice(0, 24);
}

// ---- v2 helpers (feature-completion assertions) ----
// List endpoints answer either a bare array or {items,total}; accept both.
function asList(value) {
	if (Array.isArray(value)) return value;
	if (value !== null && typeof value === "object" && Array.isArray(value.items)) return value.items;
	return [];
}

function tryJson(text) {
	try {
		return JSON.parse(text);
	} catch {
		return null;
	}
}

// Fetch an app surface (preview / apps) relative to the api origin; returns status + text so a
// missing route (404 for a not-yet-implemented feature) is a reported assertion, not an exception.
async function fetchApp(path, { timeoutMs = 10_000 } = {}) {
	const url = /^https?:\/\//.test(path) ? path : `${API}${path}`;
	const res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
	const text = await res.text();
	return { status: res.status, text, contentType: res.headers.get("content-type") ?? "" };
}

// ---- v3 helpers (deployment management, specs/zhida/20-deployment.md) ----
// Frozen v3 contract mirrors (packages/platform-shared/src/constants.ts): the e2e runs without a TS
// toolchain, so these values are duplicated here — keep them in sync with the shared package.
const PLATFORM_INTERNAL_NETWORK = "nexbuild_internal";
const PLATFORM_RUNTIME_NETWORK = "nexbuild_runtime";
const PLATFORM_INTERNAL_SUBNET = "172.31.240.0/24";
const PLATFORM_RUNTIME_SUBNET = "172.31.241.0/24";
const RUNTIME_IP_PREFIX = "172.31.241.";
const DEPLOYMENT_DTO_KEYS = [
	"id",
	"projectId",
	"projectName",
	"projectSlug",
	"desiredState",
	"observedState",
	"health",
	"activeReleaseId",
	"observedReleaseId",
	"containerName",
	"imageRef",
	"imageDigest",
	"networkName",
	"networkAlias",
	"volumeName",
	"restartCount",
	"lastError",
	"url",
	"drift",
	"lastReconciledAt",
	"updatedAt",
];

// Container-level assertions need a platform that really manages Docker containers AND, for the
// docker-CLI cross-checks (network inspect / docker stop / volume ls), a working docker CLI for this
// test process:
//   E2E_EXTERNAL=1      the deliverable compose stack → always enforced;
//   E2E_DOCKER=1        opt the self-spawned local variant in (a local deployer is wired up);
//   E2E_SKIP_DOCKER=1   skip them anywhere (environment without Docker).
const SKIP_DOCKER_ENV = process.env.E2E_SKIP_DOCKER === "1";
const EXPECT_CONTAINERS = !SKIP_DOCKER_ENV && (EXTERNAL || process.env.E2E_DOCKER === "1");
/** API-level container assertions (deployment DTO + /resources + /logs): the API talks to Docker. */
const API_CONTAINERS = EXPECT_CONTAINERS;
const dockerProbe = (() => {
	if (SKIP_DOCKER_ENV) return { ok: false, reason: "E2E_SKIP_DOCKER=1" };
	const res = spawnSync("docker", ["version", "--format", "{{.Server.Version}}"], { encoding: "utf8", timeout: 15_000 });
	const version = `${res.stdout ?? ""}`.trim();
	if (res.status === 0 && version !== "") return { ok: true, reason: `server ${version}` };
	const detail = `${res.error?.message ?? ""} ${res.stderr ?? ""}`.trim().replace(/\s+/g, " ");
	return { ok: false, reason: detail.slice(0, 140) || "docker CLI unavailable" };
})();
/** docker-CLI cross-checks (network inspect, docker stop for the drift drill, volume/ps inspection). */
const CLI_CHECKS = EXPECT_CONTAINERS && dockerProbe.ok;

let skips = 0;
function skip(msg) {
	skips += 1;
	console.log(`  SKIP: ${msg}`);
}
function containerChecksOffReason() {
	if (SKIP_DOCKER_ENV) return "E2E_SKIP_DOCKER=1";
	if (!EXTERNAL) return "self-spawned local variant runs api/worker without a deployer (set E2E_DOCKER=1 to enforce)";
	return "container checks disabled";
}
/** Guard for API-level container assertions: true = skipped. */
function skipContainers(what) {
	if (API_CONTAINERS) return false;
	skip(`${what} [${containerChecksOffReason()}]`);
	return true;
}
/** Guard for docker-CLI assertions: true = skipped. */
function skipCli(what) {
	if (CLI_CHECKS) return false;
	skip(
		API_CONTAINERS
			? `${what} [docker CLI unavailable: ${dockerProbe.reason}]`
			: `${what} [${containerChecksOffReason()}]`,
	);
	return true;
}
function dockerCli(args, { timeoutMs = 20_000 } = {}) {
	const res = spawnSync("docker", args, { encoding: "utf8", timeout: timeoutMs });
	return { code: res.status ?? -1, out: `${res.stdout ?? ""}`.trim(), err: `${res.stderr ?? ""}`.trim() };
}
/** Actual docker network name for a contract name, tolerating a compose project prefix. */
function dockerNetworkName(name) {
	const exact = dockerCli(["network", "inspect", name, "--format", "{{.Name}}"]);
	if (exact.code === 0 && exact.out !== "") return exact.out;
	const listed = dockerCli(["network", "ls", "--format", "{{.Name}}"]);
	return (
		listed.out
			.split("\n")
			.map((line) => line.trim())
			.find((n) => n === name || n.endsWith(`_${name}`)) ?? null
	);
}
/** Poll an API endpoint until the predicate holds; returns the last well-formed body. */
async function poll(fetchFn, predicate, { timeoutMs = 90_000, intervalMs = 2500 } = {}) {
	const deadline = Date.now() + timeoutMs;
	let last = null;
	for (;;) {
		// tolerate transient request errors: during deployment swaps the /apps proxy can hang
		// (upstream timeout 60s > per-request abort 30s) or reset — a poll miss, not a run-killer.
		try {
			const res = await fetchFn();
			if (res.status < 400 && res.body !== null) last = res.body;
		} catch {
			// keep polling with the previous value
		}
		if (last !== null && predicate(last)) return last;
		if (Date.now() >= deadline) return last;
		await sleep(intervalMs);
	}
}
/**
 * v3.5 B2: private apps are no longer served anonymously. The publish steps below assert anonymous
 * app surfaces, so they switch the project under test to public first (route spelling is not frozen:
 * dedicated PATCH /visibility first, then the generic project PATCH). The private path — anonymous
 * 401 + app-access token/cookie — is asserted in its own step.
 */
async function makeProjectPublic(projectId, token) {
	const dedicated = await req("PATCH", `/projects/${projectId}/visibility`, {
		token,
		body: { visibility: "public" },
	});
	if (dedicated.status < 400) return { status: dedicated.status, route: "PATCH /visibility" };
	const generic = await req("PATCH", `/projects/${projectId}`, { token, body: { visibility: "public" } });
	return { status: generic.status, route: generic.status < 400 ? "PATCH /projects/:id" : "none" };
}

const projectDeployment = (projectId, token) => req("GET", `/projects/${projectId}/deployment`, { token });
/** Wait until the deployment has no queued/running operation (the API 409s a concurrent command). */
async function waitNoInflight(deploymentId, token, { timeoutMs = 150_000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		const res = await req("GET", `/admin/deployments/${deploymentId}/operations?limit=1&offset=0`, { token });
		const newest = res.status < 400 && Array.isArray(res.body?.items) ? (res.body.items[0] ?? null) : null;
		if (newest === null || (newest.state !== "queued" && newest.state !== "running")) return newest;
		if (Date.now() >= deadline) return newest;
		await sleep(2000);
	}
}
const waitDeploymentOnline = (projectId, token, timeoutMs = 180_000) =>
	poll(() => projectDeployment(projectId, token), (d) => d.observedState === "running" && d.health === "healthy", {
		timeoutMs,
	});
/** Poll a release until it settles (active/failed); never throws on a missing route. */
async function waitReleaseSettled(releaseId, token, timeoutMs = 300_000) {
	const deadline = Date.now() + timeoutMs;
	let release = null;
	while (Date.now() < deadline) {
		await sleep(2000);
		const res = await req("GET", `/releases/${releaseId}`, { token });
		if (res.status < 400) release = res.body;
		if (release !== null && ["active", "failed"].includes(release.state)) return release;
	}
	return release;
}
/** Poll a docker-CLI condition until it holds (remove/purge/stop complete asynchronously). */
async function pollCli(fn, { timeoutMs = 60_000, intervalMs = 2000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	let last = fn();
	while (!last.ok && Date.now() < deadline) {
		await sleep(intervalMs);
		last = fn();
	}
	return last;
}

/**
 * Poll an /apps JSON surface until the predicate accepts the parsed body. The app runtime serves the
 * static frontend as soon as the container starts but answers 503 APP_BACKEND_UNAVAILABLE
 * (retryable) on /api/* until its child backend reports ready, so callers must retry.
 */
async function waitAppJson(path, predicate, { timeoutMs = 120_000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	let last = { status: 0, text: "" };
	for (;;) {
		last = await fetchApp(path);
		if (last.status === 200 && predicate(tryJson(last.text))) return last;
		if (Date.now() >= deadline) return last;
		await sleep(2000);
	}
}

/**
 * Read one cookie value from a Response's Set-Cookie headers. The private-app access flow issues
 * `nb_app_access`; Node exposes the individual headers through getSetCookie().
 */
function readSetCookie(res, name) {
	const raw =
		typeof res.headers.getSetCookie === "function"
			? res.headers.getSetCookie()
			: [res.headers.get("set-cookie") ?? ""];
	for (const entry of raw) {
		if (typeof entry !== "string" || entry === "") continue;
		const match = new RegExp(`(?:^|[;,\\s])${name}=([^;,\\s]+)`).exec(entry);
		if (match !== null) return match[1];
	}
	return null;
}

/** Poll an /apps surface until it serves the marker (deployer convergence is asynchronous). */
async function waitAppServing(path, marker, { timeoutMs = 120_000 } = {}) {
	const deadline = Date.now() + timeoutMs;
	let last = { status: 0, text: "" };
	for (;;) {
		try {
			last = await fetchApp(path);
		} catch (error) {
			// transient during container swaps (proxy hang → client abort, ECONNRESET): keep polling
			last = { status: 0, text: `network: ${String(error?.message ?? error)}`, contentType: "" };
		}
		if (last.status === 200 && last.text.includes(marker)) return last;
		if (Date.now() >= deadline) return last;
		await sleep(2000);
	}
}

// ============================ run ============================

const WORKSPACES = mkdtempSync(join(tmpdir(), "nb-e2e-ws-"));
const RELEASES = mkdtempSync(join(tmpdir(), "nb-e2e-rel-"));
const envCommon = {
	...process.env,
	DATABASE_URL: `postgres://nexbuild:nexbuild@127.0.0.1:${PG_PORT}/${DB_NAME}`,
	REDIS_URL: `redis://127.0.0.1:${REDIS_PORT}/${REDIS_DB}`,
	JWT_SECRET,
	WORKSPACES_DIR: WORKSPACES,
	RELEASES_DIR: RELEASES,
	PUBLIC_BASE_URL: API,
	// Published-app hosting for the self-spawned api/worker (v3 §2.7): process is the documented
	// fallback and the only mode that works without a deployer — docker mode hands the release to
	// QUEUE_DEPLOY, which nobody consumes here, and /apps would proxy to a container that never
	// exists. E2E_DOCKER=1 opts into docker mode (local deployer wired up), E2E_RUNTIME_MODE overrides.
	// The external variant (E2E_EXTERNAL=1) never spawns these children.
	RUNTIME_MODE: process.env.E2E_RUNTIME_MODE ?? (process.env.E2E_DOCKER === "1" ? "docker" : "process"),
};

// Preflight: required ports must be free (a stale mock/api from an earlier run silently hijacks
// requests and produces confusing cross-environment results).
if (!EXTERNAL) {
	for (const port of [18090, MOCK_PORT]) {
		const probe = await fetch(`http://127.0.0.1:${port}/health`, { signal: AbortSignal.timeout(800) }).catch(() => null);
		if (probe !== null) {
			console.error(`FATAL: port ${port} is already in use — kill the stale process first`);
			process.exit(2);
		}
	}
}

step(EXTERNAL ? `external stack at ${API}` : "spawn mock provider / api / worker");
const mock = EXTERNAL
	? null
	: track(spawn(process.execPath, [join(ROOT, "scripts/mock-provider.mjs"), String(MOCK_PORT)], { stdio: "ignore" }), "mock-provider");
const api = EXTERNAL
	? null
	: track(
			spawn(process.execPath, [join(ROOT, "packages/platform-server/dist/index.js")], {
				cwd: ROOT,
				env: {
					...envCommon,
					PORT: "18090",
					BOOTSTRAP_ADMIN_USERNAME: ADMIN_USER,
					BOOTSTRAP_ADMIN_PASSWORD: ADMIN_PASS,
					WORKER_HOST: "127.0.0.1",
				},
				stdio: ["ignore", "pipe", "pipe"],
			}),
			"api",
		);
const worker = EXTERNAL
	? null
	: track(
			spawn(process.execPath, [join(ROOT, "packages/platform-worker/dist/index.js")], {
				cwd: ROOT,
				env: {
					...envCommon,
					PI_CLI_PATH: join(ROOT, "packages/coding-agent/dist/bundle/cli.js"),
					WORKER_HOST: "127.0.0.1",
					PREVIEW_HOST: "127.0.0.1",
					NB_HEARTBEAT_FILE: "/tmp/nb-e2e-worker-alive",
				},
				stdio: ["ignore", "pipe", "pipe"],
			}),
			"worker",
		);
for (const [, name, child] of [
	[api, "api", api],
	[worker, "worker", worker],
]) {
	if (child === null) continue;
	let logs = "";
	child.stdout.on("data", (d) => {
		logs += d;
		if (process.env.E2E_VERBOSE) process.stdout.write(`[${name}] ${d}`);
	});
	child.stderr.on("data", (d) => {
		logs += d;
		if (process.env.E2E_VERBOSE) process.stderr.write(`[${name}:err] ${d}`);
	});
	child.__logs = () => logs;
}
if (!EXTERNAL) {
	await waitHttp(`http://127.0.0.1:${MOCK_PORT}/v1/models`, { timeoutMs: 15_000 });
	ok("mock provider ready");
	await waitHttp(`${API}/health/ready`, { timeoutMs: 90_000 });
	ok("api /health/ready");
} else {
	await waitHttp(`${API}/api/v1/public/config`, { timeoutMs: 60_000 });
	ok(`external api reachable at ${API}`);
}
await sleep(2000);
ok("worker consumers attaching / stack ready");

try {
	step("public config + admin login");
	const cfg = await mustReq("GET", "/public/config");
	assert(typeof cfg.registrationEnabled === "boolean" && cfg.platformName === "NexBuild", "public config shape");
	const login = await mustReq("POST", "/auth/login", { body: { username: ADMIN_USER, password: ADMIN_PASS } });
	const token = login.accessToken;
	adminToken = token;
	assert(typeof token === "string" && login.user?.role === "admin", `admin login (user=${login.user?.username})`);
	const me = await mustReq("GET", "/auth/me", { token });
	assert(me.username === ADMIN_USER, "GET /auth/me");

	step("admin: provider + model (mock) — config takes effect");
	// Idempotent setup: E2E_EXTERNAL runs against a long-lived stack, so an existing provider/model
	// from an earlier verification is reused instead of failing with 409.
	const providerCreate = await req("POST", "/admin/providers", {
		token,
		body: { name: "mock", api: "openai-completions", baseUrl: PROVIDER_BASE_URL, apiKey: "mock-key" },
	});
	let provider = providerCreate.body;
	if (providerCreate.status === 409) {
		const listed = asList(await mustReq("GET", "/admin/providers", { token }));
		provider = listed.find((p) => p?.name === "mock");
		assert(provider !== undefined, "existing mock provider reused (409 on create)");
		// keep the configured base URL in sync with this run's mock endpoint
		provider = await mustReq("PUT", `/admin/providers/${provider.id}`, { token, body: { baseUrl: PROVIDER_BASE_URL } });
	} else {
		assert(
			providerCreate.status < 400 && provider.id && provider.apiKeyMasked && !JSON.stringify(provider).includes("mock-key"),
			"provider created, key masked",
		);
	}
	const ptest = await mustReq("POST", `/admin/providers/${provider.id}/test`, { token });
	assert(ptest.ok === true, `provider test ok (${ptest.message ?? ""})`);
	const modelCreate = await req("POST", "/admin/models", {
		token,
		body: { providerId: provider.id, modelId: "mock-model", displayName: "Mock Model", isDefault: true },
	});
	let model = modelCreate.body;
	if (modelCreate.status === 409) {
		const listedModels = asList(await mustReq("GET", "/admin/models", { token }));
		model = listedModels.find((m) => m?.modelId === "mock-model");
		assert(model !== undefined, "existing mock model reused (409 on create)");
		await mustReq("POST", `/admin/models/${model.id}/set-default`, { token });
	} else {
		assert(model.id && model.isDefault === true, "model created + default");
	}
	const mtest = await mustReq("POST", `/admin/models/${model.id}/test`, { token });
	assert(mtest.ok === true, "model test ok");
	const modelList = await mustReq("GET", "/models", { token });
	assert(Array.isArray(modelList) && modelList.some((m) => m.modelId === "mock-model"), "GET /models lists mock");

	step("create project (first turn auto-queued)");
	// Pinned light template: the platform default flips to react-fullstack (v4), and this static v1
	// baseline step must never seed the heavy skeleton (antd npm install in preview → timeouts).
	const project = await mustReq("POST", "/projects", {
		token,
		body: { prompt: "帮我创建一个简单的个人主页应用", name: "E2E 应用", templateKey: "web-app" },
	});
	assert(project.id && project.conversationId, `project ${project.id} conversation ${project.conversationId}`);
	const conv = project.conversationId;

	step("SSE: generation timeline until turn.completed");
	const t0 = Date.now();
	const events = await collectEvents(conv, token, { untilType: "turn.completed", timeoutMs: 240_000 });
	const types = events.map((e) => e.type);
	const seqs = events.map((e) => e.sequence);
	const monotonic = seqs.every((s, i) => i === 0 || s > seqs[i - 1]);
	console.log(`  events: ${events.length} in ${((Date.now() - t0) / 1000).toFixed(1)}s; types: ${[...new Set(types)].join(",")}`);
	assert(types.includes("turn.started"), "turn.started");
	assert(types.includes("agent.message.delta") || types.includes("agent.message.completed"), "assistant message streamed");
	assert(types.includes("agent.tool.started") && types.includes("agent.tool.completed"), "tool events");
	assert(types.includes("agent.file.changed"), "file.changed");
	assert(types.includes("turn.completed"), "turn.completed");
	assert(monotonic, "sequence monotonic");
	const failed = events.find((e) => e.type === "turn.failed");
	assert(!failed, failed ? `turn.failed: ${JSON.stringify(failed.payload).slice(0, 200)}` : "no turn.failed");

	step(EXTERNAL ? "workspace files via API" : "workspace file on disk");
	const wsDir = join(WORKSPACES, sha24(project.id));
	const indexPath = join(wsDir, "index.html");
	if (!EXTERNAL) {
		assert(existsSync(indexPath), `workspace index.html exists (${wsDir})`);
		if (existsSync(indexPath)) {
			const html = readFileSync(indexPath, "utf8");
			assert(html.includes("NexBuild Mock App"), "index.html content marker");
		}
	}
	const files = await mustReq("GET", `/projects/${project.id}/files`, { token });
	const fileList = Array.isArray(files) ? files : files.items ?? [];
	assert(fileList.some((f) => f.path === "index.html"), "files API lists index.html");
	const fileContent = await mustReq("GET", `/projects/${project.id}/files?path=index.html`, { token });
	assert(
		typeof fileContent.content === "string" && fileContent.content.includes("NexBuild Mock App"),
		"file content API returns generated markup",
	);

	step("second turn (multi-turn resume)");
	const lastSeq = events.length > 0 ? events[events.length - 1].sequence : 0;
	const send = await mustReq("POST", `/conversations/${conv}/messages`, { token, body: { content: "请继续补充 README" } });
	assert(send.messageId && send.turnId, `message accepted (turn ${send.turnId})`);
	const events2 = await collectEvents(conv, token, { after: lastSeq, untilType: "turn.completed", timeoutMs: 240_000 });
	const types2 = events2.map((e) => e.type);
	assert(types2.includes("turn.completed"), "second turn completed");
	const failed2 = events2.find((e) => e.type === "turn.failed");
	assert(!failed2, failed2 ? `second turn failed: ${JSON.stringify(failed2.payload).slice(0, 200)}` : "second turn no failure");
	const readmePath = join(wsDir, "README.md");
	if (!EXTERNAL) {
		assert(existsSync(readmePath), "second turn wrote README.md (session resumed)");
	} else {
		const files2 = await mustReq("GET", `/projects/${project.id}/files`, { token });
		const list2 = Array.isArray(files2) ? files2 : files2.items ?? [];
		assert(list2.some((f) => f.path === "README.md"), "second turn wrote README.md (session resumed)");
	}
	const cursor2 = events2.length > 0 ? events2[events2.length - 1].sequence : lastSeq;

	step("admin model config change takes effect on the next turn");
	const model2Create = await req("POST", "/admin/models", {
		token,
		body: { providerId: provider.id, modelId: "mock-model-2", displayName: "Mock Model 2" },
	});
	const model2 =
		model2Create.status === 409
			? asList(await mustReq("GET", "/admin/models", { token })).find((m) => m?.modelId === "mock-model-2")
			: model2Create.body;
	assert(model2 !== undefined && typeof model2.id === "string", "mock-model-2 ready (created or reused)");
	await mustReq("POST", `/admin/models/${model2.id}/set-default`, { token });
	const switchRes = await req("POST", `/conversations/${conv}/select-model`, { token, body: { modelId: model2.id } });
	assert(switchRes.status < 400, `select-model accepted (${switchRes.status})`);
	const send4 = await mustReq("POST", `/conversations/${conv}/messages`, { token, body: { content: "换个模型再做一轮" } });
	const events4 = await collectEvents(conv, token, { after: cursor2, untilType: "turn.completed", timeoutMs: 240_000 });
	const turnStarted = events4.find((e) => e.type === "turn.started" && e.turnId === send4.turnId);
	const effective = events4.find((e) => e.type === "model.change.effective");
	assert(turnStarted !== undefined, "turn.started observed for model-switch turn");
	assert(
		turnStarted?.payload?.modelRef?.displayName === "Mock Model 2" || effective?.payload?.modelRef?.displayName === "Mock Model 2",
		`new admin-configured model used by the engine (turn model=${turnStarted?.payload?.modelRef?.displayName ?? "?"}, effective=${effective?.payload?.modelRef?.displayName ?? "?"})`,
	);

	step("SSE cursor replay (Last-Event-ID reconnect contract)");
	const replayFrom = Math.max(0, cursor2 - 3);
	const replayed = await collectEvents(conv, token, { after: replayFrom, timeoutMs: 6000 });
	assert(replayed.length > 0, `replay returned events (n=${replayed.length} from seq>${replayFrom})`);
	assert(
		replayed.every((e) => e.sequence > replayFrom),
		"replay honors the cursor (no re-send of events at or before it)",
	);
	assert(
		replayed.every((e, i) => i === 0 || e.sequence > replayed[i - 1].sequence),
		"replayed sequences strictly increasing",
	);

	step("preview: start -> ready -> serve through api proxy");
	const previewRes = await req("POST", `/projects/${project.id}/preview`, { token });
	assert(previewRes.status === 200 || previewRes.status === 202, `preview start accepted (${previewRes.status})`);
	const previewId = previewRes.body.id;
	if (typeof previewId === "string") openedPreviews.push(previewId);
	let preview = null;
	for (let i = 0; i < 45; i++) {
		await sleep(2000);
		preview = await mustReq("GET", `/previews/${previewId}`, { token });
		if (preview.state === "ready" || preview.state === "failed") break;
	}
	assert(preview?.state === "ready", `preview ready (state=${preview?.state} err=${preview?.error ?? ""})`);
	if (preview?.state === "ready") {
		const served = await fetch(`${API}${preview.url}`, { signal: AbortSignal.timeout(10_000) });
		const servedText = await served.text();
		assert(served.status === 200 && servedText.includes("NexBuild Mock App"), `preview served via ${preview.url} (${served.status})`);
	}

	step("publish: release -> build -> active -> /apps serving");
	const rel = await mustReq("POST", `/projects/${project.id}/releases`, { token, body: { notes: "e2e first release" } });
	assert(rel.id && rel.state === "building", `release created (${rel.version})`);
	let release = null;
	for (let i = 0; i < 60; i++) {
		await sleep(2000);
		release = await mustReq("GET", `/releases/${rel.id}`, { token });
		if (["active", "failed"].includes(release.state)) break;
	}
	assert(release?.state === "active", `release active (state=${release?.state} log=${(release?.buildLog ?? "").slice(-200)})`);
	const proj2 = await mustReq("GET", `/projects/${project.id}`, { token });
	assert(proj2.status === "published" && proj2.activeReleaseId === release.id, "project published + active_release_id");
	const publicStatic = await makeProjectPublic(project.id, token);
	assert(
		publicStatic.status < 400,
		`static project switched to public for anonymous serving (${publicStatic.status} via ${publicStatic.route})`,
	);
	const appUrl = `${API}/apps/${proj2.slug}/`;
	// docker mode: the container is created and health-gated asynchronously after activation, so a
	// single fetch races the container start (503 APP_OFFLINE); process mode still serves immediately.
	let appStatus = 0;
	let appText = "";
	if (API_CONTAINERS) {
		const served = await waitAppServing(appUrl, "NexBuild Mock App");
		appStatus = served.status;
		appText = served.text;
	} else {
		const raw = await fetch(appUrl, { signal: AbortSignal.timeout(10_000) });
		appStatus = raw.status;
		appText = await raw.text();
	}
	assert(appStatus === 200 && appText.includes("NexBuild Mock App"), `GET /apps/${proj2.slug}/ serves artifact (${appStatus})`);

	step("rollback + offline");
	const rel2 = await mustReq("POST", `/projects/${project.id}/releases`, { token, body: { notes: "e2e second" } });
	let release2 = null;
	for (let i = 0; i < 60; i++) {
		await sleep(2000);
		release2 = await mustReq("GET", `/releases/${rel2.id}`, { token });
		if (["active", "failed"].includes(release2.state)) break;
	}
	assert(release2?.state === "active", "second release active (first superseded)");
	const back = await mustReq("POST", `/releases/${rel.id}/rollback`, { token });
	assert(back && (await mustReq("GET", `/releases/${rel.id}`, { token })).state === "active", "rollback to v1");
	const off = await mustReq("POST", `/releases/${rel.id}/offline`, { token });
	assert(off !== undefined, "offline accepted");
	const appRes2 = await fetch(appUrl, { signal: AbortSignal.timeout(10_000) });
	if (API_CONTAINERS) {
		// docker mode: /apps is deployment-driven (§5.3 反代容器), so the release-level offline must not
		// leave the app publicly served — the docker answer is 503 APP_OFFLINE (or 404 when there is no
		// deployment row). The container teardown itself is asserted by the v3 deployment stop action.
		assert(
			appRes2.status === 503 || appRes2.status === 404,
			`/apps not served after release-level offline (503 APP_OFFLINE or 404; got ${appRes2.status})`,
		);
	} else {
		assert(appRes2.status === 404, `/apps 404 after offline (${appRes2.status})`);
	}

	step("admin console API surface (shapes the admin UI consumes)");
	const overview = await mustReq("GET", "/admin/overview", { token });
	assert(typeof overview.users === "number" && typeof overview.projects === "number", "overview counters");
	const adminUsers = await mustReq("GET", "/admin/users?limit=50&offset=0", { token });
	assert(Array.isArray(adminUsers.items) && typeof adminUsers.total === "number", `users page {items,total} (n=${adminUsers.items?.length})`);
	const adminModels = await mustReq("GET", "/admin/models", { token });
	const adminModel = (Array.isArray(adminModels) ? adminModels : adminModels.items ?? []).find((m) => m.modelId === "mock-model");
	assert(adminModel !== undefined && typeof adminModel.enabled === "boolean", "admin model row exposes enabled/params");
	const adminTemplates = await mustReq("GET", "/admin/templates", { token });
	const templateList = Array.isArray(adminTemplates) ? adminTemplates : adminTemplates.items ?? [];
	assert(templateList.length >= 1 && typeof templateList[0].systemPrompt === "string", `templates list (n=${templateList.length})`);
	const adminReleases = await mustReq("GET", "/admin/releases?limit=20&offset=0", { token });
	assert(Array.isArray(adminReleases.items) && adminReleases.items.length >= 2, `releases page (n=${adminReleases.items?.length})`);
	const adminAudits = await mustReq("GET", "/admin/audits?limit=20&offset=0", { token });
	assert(Array.isArray(adminAudits.items) && adminAudits.items.length >= 1, `audit page (n=${adminAudits.items?.length})`);
	const usage = await mustReq("GET", "/admin/token-usage", { token });
	assert(Array.isArray(usage.byModel) && Array.isArray(usage.byUser), "token usage summary shape");
	const settingsList = await mustReq("GET", "/admin/settings", { token });
	assert(Object.keys(settingsList).length >= 8, `settings keys present (${Object.keys(settingsList).length})`);

	step("admin settings effect: registration toggle");
	const settings = await mustReq("GET", "/admin/settings", { token });
	assert(settings.registration_enabled === true || settings.registration_enabled === false, "settings readable");
	await mustReq("PUT", "/admin/settings", { token, body: { registration_enabled: false } });
	await sleep(6000); // settings cache 5s
	const regBlocked = await req("POST", "/auth/register", {
		token,
		body: { username: "shouldfail1", password: "whatever12345" },
	});
	assert(regBlocked.status === 403, `register blocked when disabled (${regBlocked.status})`);
	await mustReq("PUT", "/admin/settings", { token, body: { registration_enabled: true } });
	await sleep(6000);
	const regUser = `e2euser_${Date.now().toString(36)}`;
	const regOk = await req("POST", "/auth/register", { token, body: { username: regUser, password: "e2e-pass-12345" } });
	assert(regOk.status === 200 || regOk.status === 201, `register re-enabled (${regOk.status})`);

	step("regular user isolation");
	const userToken = regOk.body?.accessToken;
	if (userToken) {
		const forbidden = await req("GET", "/admin/overview", { token: userToken });
		assert(forbidden.status === 403, `non-admin blocked from /admin (${forbidden.status})`);
		const otherProject = await req("GET", `/projects/${project.id}`, { token: userToken });
		assert(otherProject.status === 403 || otherProject.status === 404, `other user's project hidden (${otherProject.status})`);
	} else fail("register did not return token");

	step("cancel path (turn must reach a terminal state, never stay queued)");
	const cursor4 = events4.length > 0 ? events4[events4.length - 1].sequence : cursor2;
	const send3 = await mustReq("POST", `/conversations/${conv}/messages`, { token, body: { content: "再来一轮修改" } });
	const cancelRes = await req("POST", `/turns/${send3.turnId}/cancel`, { token });
	assert(cancelRes.status < 400, `cancel accepted (${cancelRes.status})`);
	let terminal3 = null;
	for (let i = 0; i < 40 && terminal3 === null; i++) {
		const evs = await collectEvents(conv, token, { after: cursor4, timeoutMs: 8000 });
		terminal3 = evs.find(
			(e) => e.turnId === send3.turnId && ["turn.cancelled", "turn.completed", "turn.failed"].includes(e.type),
		);
		if (terminal3 === null) await sleep(1500);
	}
	// A fast mock turn may legitimately finish before the cancel lands; the contract is that the turn
	// reaches a terminal state (no black hole) and that a cancel request is never rejected.
	assert(terminal3 !== null, `turn reached terminal state after cancel (${terminal3?.type ?? "TIMEOUT"})`);

	// ==================== v2 feature completion (specs/zhida/10-features-v2.md §3) ====================
	// All v2 steps are appended after the v1 chain so the 15-step regression baseline keeps its exact
	// order and semantics. A missing v2 route surfaces as a FAIL with its status, never as an exception.

	step("v2 templates: GET /templates + templateKey echoed on project creation");
	const templatesRes = await req("GET", "/templates", { token });
	const templateOptions = asList(templatesRes.body);
	assert(
		templatesRes.status < 400 && templateOptions.length >= 1,
		`GET /templates non-empty (status=${templatesRes.status} n=${templateOptions.length})`,
	);
	const templateOption = templateOptions.find((t) => typeof t?.key === "string" && typeof t?.name === "string");
	assert(
		templateOption !== undefined && !("systemPrompt" in (templateOption ?? {})),
		"template option exposes the user-visible TemplateOptionDto (id/key/name, no prompts)",
	);
	// v4: the default template is install-dependent (new installs seed react-fullstack; existing DBs
	// keep whatever the admin set), so the VALUE is not asserted — only consistency: the configured
	// default must be one of the enabled template keys, or every no-templateKey create would 400.
	const defaultSettingsRes = await req("GET", "/admin/settings", { token });
	const defaultTemplateKey = defaultSettingsRes.body?.default_template_key;
	assert(
		defaultSettingsRes.status < 400 &&
			typeof defaultTemplateKey === "string" &&
			templateOptions.some((t) => t?.key === defaultTemplateKey),
		`admin default_template_key is one of the enabled template keys (got ${defaultTemplateKey} of ${templateOptions
			.map((t) => t?.key)
			.join(",")})`,
	);
	if (templateOption !== undefined) {
		const templatedRes = await req("POST", "/projects", {
			token,
			body: { prompt: "帮我生成一个简单的介绍页面", name: "E2E 模板项目", templateKey: templateOption.key },
		});
		const templatedProject = templatedRes.body ?? {};
		assert(
			templatedRes.status < 400,
			`project created with templateKey=${templateOption.key} (${templatedRes.status}${templatedRes.status >= 400 ? ` ${JSON.stringify(templatedRes.body).slice(0, 120)}` : ""})`,
		);
		assert(
			templatedProject.templateKey === templateOption.key,
			`created project echoes templateKey (got ${templatedProject.templateKey})`,
		);
		if (typeof templatedProject.id === "string") {
			const templatedReload = await mustReq("GET", `/projects/${templatedProject.id}`, { token });
			assert(
				templatedReload.templateKey === templateOption.key,
				`templateKey persists on GET /projects/{id} (got ${templatedReload.templateKey})`,
			);
			// Creating a project enqueues its first generation turn, and the per-user quota allows
			// exactly one active turn: drain it before creating the next project (step 18).
			if (typeof templatedProject.conversationId === "string") {
				const drain = await collectEvents(templatedProject.conversationId, token, {
					untilType: "turn.completed",
					timeoutMs: 240_000,
				});
				const drainTypes = drain.map((e) => e.type);
				assert(
					drainTypes.includes("turn.completed") || drainTypes.includes("turn.failed"),
					`templated project's first turn drained (${drainTypes.slice(-3).join(",") || "no events"})`,
				);
			}
		}
	} else {
		fail("no usable template option: templateKey creation assertion skipped");
	}

	step("v2 full-stack: prompt 全栈 → frontend/ + backend/ files land");
	const fsProject = await mustReq("POST", "/projects", {
		token,
		body: {
			prompt: "帮我做一个全栈应用：前端页面调用后端接口 /api/hello，后端用零依赖 Node 实现",
			name: "E2E 全栈应用",
			templateKey: "fullstack-app",
		},
	});
	const fsConv = fsProject.conversationId;
	assert(
		typeof fsProject.id === "string" && typeof fsConv === "string",
		`fullstack project ${fsProject.id} conversation ${fsConv}`,
	);
	const fsEvents = await collectEvents(fsConv, token, { untilType: "turn.completed", timeoutMs: 300_000 });
	const fsTypes = fsEvents.map((e) => e.type);
	assert(fsTypes.includes("turn.completed"), `fullstack turn.completed (events=${fsEvents.length})`);
	const fsFailed = fsEvents.find((e) => e.type === "turn.failed");
	assert(
		fsFailed === undefined,
		fsFailed ? `fullstack turn.failed: ${JSON.stringify(fsFailed.payload).slice(0, 200)}` : "fullstack turn no failure",
	);
	let fsCursor = fsEvents.length > 0 ? fsEvents[fsEvents.length - 1].sequence : 0;

	const FULLSTACK_FILES = ["frontend/index.html", "backend/server.js", "backend/package.json", "README.md"];
	const fsFiles = asList(await mustReq("GET", `/projects/${fsProject.id}/files`, { token }));
	const fsPaths = fsFiles.map((f) => f.path);
	for (const path of FULLSTACK_FILES) {
		assert(fsPaths.includes(path), `files API lists ${path}`);
	}
	const fsHtml = await mustReq("GET", `/projects/${fsProject.id}/files?path=frontend/index.html`, { token });
	assert(
		typeof fsHtml.content === "string" && fsHtml.content.includes("NexBuild Mock Fullstack"),
		"frontend/index.html carries the full-stack frontend marker",
	);
	const fsServer = await mustReq("GET", `/projects/${fsProject.id}/files?path=backend/server.js`, { token });
	assert(
		typeof fsServer.content === "string" && fsServer.content.includes("/health/live"),
		"backend/server.js implements /health/live (zero-dep Node contract)",
	);
	if (!EXTERNAL) {
		const fsWs = join(WORKSPACES, sha24(fsProject.id));
		assert(
			existsSync(join(fsWs, "frontend", "index.html")) && existsSync(join(fsWs, "backend", "server.js")),
			`workspace on disk holds frontend/ + backend/ (${fsWs})`,
		);
	}

	step("v2 full-stack preview: frontend served + /api proxied to the backend");
	const fsPreviewRes = await req("POST", `/projects/${fsProject.id}/preview`, { token });
	assert(
		fsPreviewRes.status === 200 || fsPreviewRes.status === 202,
		`fullstack preview start accepted (${fsPreviewRes.status})`,
	);
	const fsPreviewId = fsPreviewRes.body?.id;
	if (typeof fsPreviewId === "string") openedPreviews.push(fsPreviewId);
	// A missing preview route (feature not deployed yet) must fail this step, not abort the run.
	if (typeof fsPreviewId !== "string") {
		fail(`fullstack preview start returned no id (status=${fsPreviewRes.status}: ${JSON.stringify(fsPreviewRes.body).slice(0, 160)})`);
	} else {
		let fsPreview = null;
		for (let i = 0; i < 45; i++) {
			await sleep(2000);
			fsPreview = await mustReq("GET", `/previews/${fsPreviewId}`, { token });
			if (fsPreview.state === "ready" || fsPreview.state === "failed") break;
		}
		assert(fsPreview?.state === "ready", `fullstack preview ready (state=${fsPreview?.state} err=${fsPreview?.error ?? ""})`);
		if (fsPreview?.state === "ready") {
			const fsPreviewPath = fsPreview.url ?? `/preview/${fsPreviewId}/`;
			const front = await fetchApp(fsPreviewPath);
			assert(
				front.status === 200 && front.text.includes("NexBuild Mock Fullstack"),
				`preview frontend via ${fsPreviewPath} (${front.status})`,
			);
			const proxied = await fetchApp(`/preview/${fsPreviewId}/api/hello`);
			const proxiedJson = tryJson(proxied.text);
			assert(
				proxied.status === 200 &&
					typeof proxiedJson?.message === "string" &&
					proxiedJson.message.includes("hello from NexBuild backend"),
				`preview /api/hello proxied to the backend runtime (${proxied.status}, body=${proxied.text.slice(0, 120)})`,
			);
		}
	}

	step("v2 full-stack publish: node artifact + supervised runtime + /apps serves frontend and /api");
	const fsRelRes = await req("POST", `/projects/${fsProject.id}/releases`, { token, body: { notes: "e2e fullstack" } });
	const fsRel = fsRelRes.body ?? {};
	const fsRelId = typeof fsRel.id === "string" ? fsRel.id : null;
	assert(
		fsRelRes.status < 400 && fsRelId !== null && fsRel.state === "building",
		`fullstack release created (${fsRelRes.status}, ${fsRel.version})`,
	);
	let fsRelease = null;
	for (let i = 0; fsRelId !== null && i < 90; i++) {
		await sleep(2000);
		fsRelease = await mustReq("GET", `/releases/${fsRelId}`, { token });
		if (["active", "failed"].includes(fsRelease.state)) break;
	}
	assert(
		fsRelease?.state === "active",
		`fullstack release active (state=${fsRelease?.state} log=${(fsRelease?.buildLog ?? "").slice(-200)})`,
	);
	assert(fsRelease?.artifactKind === "node", `release artifactKind=node (got ${fsRelease?.artifactKind})`);
	const publicFullstack = await makeProjectPublic(fsProject.id, token);
	assert(
		publicFullstack.status < 400,
		`full-stack project switched to public for anonymous serving (${publicFullstack.status} via ${publicFullstack.route})`,
	);
	let runtime = fsRelease;
	if (API_CONTAINERS) {
		// docker mode: nb_releases.runtime_* is process-mode bookkeeping only (worker publish writes
		// runtime_state=null, platform-deployer owns the container), so the equivalent evidence for
		// "the published app is running" is the deployment row + the live container.
		const published = await waitDeploymentOnline(fsProject.id, token);
		assert(
			published?.observedState === "running" && published?.health === "healthy",
			`docker mode: deployment running/healthy after publish (observed=${published?.observedState} health=${published?.health} container=${published?.containerName ?? "-"})`,
		);
		console.log("  note: release runtimeState is process-mode-only (docker mode keeps it null; nb_deployments carries the live state)");
	} else {
		for (let i = 0; fsRelId !== null && i < 45 && runtime?.runtimeState !== "running"; i++) {
			if (runtime?.runtimeState === "failed" || runtime?.runtimeState === "stopped") break;
			await sleep(2000);
			runtime = await mustReq("GET", `/releases/${fsRelId}`, { token });
		}
		assert(
			runtime?.runtimeState === "running",
			`release runtimeState=running (state=${runtime?.runtimeState} port=${runtime?.runtimePort} err=${runtime?.runtimeError ?? ""})`,
		);
	}
	const fsSlug = (await mustReq("GET", `/projects/${fsProject.id}`, { token })).slug;
	const fsAppFront = API_CONTAINERS
		? await waitAppServing(`/apps/${fsSlug}/`, "NexBuild Mock Fullstack")
		: await fetchApp(`/apps/${fsSlug}/`);
	assert(
		fsAppFront.status === 200 && fsAppFront.text.includes("NexBuild Mock Fullstack"),
		`GET /apps/${fsSlug}/ serves the frontend artifact (${fsAppFront.status})`,
	);
	const fsAppApi = API_CONTAINERS
		? await waitAppJson(`/apps/${fsSlug}/api/hello`, (json) => typeof json?.message === "string")
		: await fetchApp(`/apps/${fsSlug}/api/hello`);
	const fsAppApiJson = tryJson(fsAppApi.text);
	assert(
		fsAppApi.status === 200 &&
			typeof fsAppApiJson?.message === "string" &&
			fsAppApiJson.message.includes("hello from NexBuild backend"),
		`GET /apps/${fsSlug}/api/hello serves the backend runtime (${fsAppApi.status}, body=${fsAppApi.text.slice(0, 120)})`,
	);
	const runtimeEvents = await collectEvents(fsConv, token, { after: fsCursor, timeoutMs: 8000 });
	fsCursor = runtimeEvents.length > 0 ? runtimeEvents[runtimeEvents.length - 1].sequence : fsCursor;
	const runtimeStarted = runtimeEvents.find((e) => e.type === "release.runtime.started");
	if (API_CONTAINERS) {
		// docker mode: the worker never spawns the process, so release.runtime.started does not exist;
		// the deployment row + the 200 above are the evidence that the published app is live.
		const live = await waitDeploymentOnline(fsProject.id, token);
		assert(
			live?.observedState === "running" && live?.health === "healthy",
			`docker mode: deployment live instead of release.runtime.started (observed=${live?.observedState} health=${live?.health})`,
		);
		console.log("  note: release.runtime.* timeline events are process-mode-only (docker mode uses deployment.* events)");
	} else {
		assert(
			runtimeStarted !== undefined,
			`release.runtime.started on the timeline (types: ${[...new Set(runtimeEvents.map((e) => e.type))].join(",") || "none"})`,
		);
		if (runtimeStarted !== undefined) {
			assert(
				runtimeStarted.payload?.kind === "node" || typeof runtimeStarted.payload?.port === "number",
				`release.runtime.started payload ${JSON.stringify(runtimeStarted.payload)}`,
			);
		}
	}
	const runtimeFailed = runtimeEvents.find((e) => e.type === "release.runtime.failed");
	assert(
		runtimeFailed === undefined,
		runtimeFailed ? `release.runtime.failed: ${JSON.stringify(runtimeFailed.payload).slice(0, 200)}` : "no release.runtime.failed",
	);

	step("v2 runtime restart: POST /releases/{id}/restart-runtime keeps serving");
	if (fsRelId === null) {
		fail("restart-runtime skipped: the fullstack release was never created");
	} else {
		const restartRes = await req("POST", `/releases/${fsRelId}/restart-runtime`, { token });
		assert(
			restartRes.status < 400,
			`restart-runtime accepted (${restartRes.status}${restartRes.status >= 400 ? ` ${JSON.stringify(restartRes.body).slice(0, 120)}` : ""})`,
		);
		let restartedFront = { status: 0, text: "" };
		let restartedApi = { status: 0, text: "" };
		for (let i = 0; i < 40; i++) {
			await sleep(2000);
			restartedFront = await fetchApp(`/apps/${fsSlug}/`);
			restartedApi = await fetchApp(`/apps/${fsSlug}/api/hello`);
			if (restartedFront.status === 200 && restartedApi.status === 200) break;
		}
		assert(
			restartedFront.status === 200 && restartedFront.text.includes("NexBuild Mock Fullstack"),
			`frontend still served after restart (${restartedFront.status})`,
		);
		const restartedApiJson = tryJson(restartedApi.text);
		assert(
			restartedApi.status === 200 && typeof restartedApiJson?.message === "string",
			`backend still served after restart (${restartedApi.status}, body=${restartedApi.text.slice(0, 120)})`,
		);
		const restartedRelease = await mustReq("GET", `/releases/${fsRelId}`, { token });
		if (API_CONTAINERS) {
			// docker mode: the release-level restart is inert (the deployment action owns restarts),
			// so the contract that must hold is "the app never stopped serving" (asserted above) plus a
			// healthy deployment row. See the D5 note in specs/zhida/20-deployment.md §5.1.
			const stillLive = await poll(
				() => projectDeployment(fsProject.id, token),
				(d) => d.observedState === "running" && d.health === "healthy",
				{ timeoutMs: 120_000 },
			);
			assert(
				stillLive?.observedState === "running" && stillLive?.health === "healthy",
				`docker mode: deployment running/healthy after restart-runtime (observed=${stillLive?.observedState} health=${stillLive?.health})`,
			);
			console.log("  note: POST /releases/{id}/restart-runtime is a no-op in docker mode (use the deployment action)");
		} else {
			assert(
				restartedRelease.runtimeState === "running",
				`runtimeState=running after restart (got ${restartedRelease.runtimeState})`,
			);
		}
	}

	step("v2 visibility + gallery (gallery_enabled toggle)");
	// The contract freezes updateVisibilityRequest but not its route: try the dedicated route, then the
	// generic project PATCH (a 404 on the first is reported, not thrown).
	const visRes = await req("PATCH", `/projects/${fsProject.id}/visibility`, { token, body: { visibility: "public" } });
	let visibilityRoute = visRes.status < 400 ? `/projects/${fsProject.id}/visibility` : null;
	if (visibilityRoute === null) {
		const altVis = await req("PATCH", `/projects/${fsProject.id}`, { token, body: { visibility: "public" } });
		if (altVis.status < 400) visibilityRoute = `/projects/${fsProject.id}`;
		else {
			fail(
				`PATCH visibility failed (dedicated ${visRes.status}, generic ${altVis.status}: ${JSON.stringify(altVis.body).slice(0, 160)})`,
			);
		}
	}
	if (visibilityRoute !== null) ok(`visibility=public applied via PATCH ${visibilityRoute}`);
	const fsProjectPublic = await mustReq("GET", `/projects/${fsProject.id}`, { token });
	assert(fsProjectPublic.visibility === "public", `project visibility=public (got ${fsProjectPublic.visibility})`);
	const galleryRes = await req("GET", "/gallery", { token });
	const gallery = asList(galleryRes.body);
	assert(
		galleryRes.status < 400 && gallery.some((g) => g.projectId === fsProject.id || g.slug === fsSlug),
		`GET /gallery includes the public published app (status=${galleryRes.status} n=${gallery.length})`,
	);
	const galleryEntry = gallery.find((g) => g.projectId === fsProject.id);
	if (galleryEntry !== undefined) {
		assert(
			typeof galleryEntry.url === "string" && galleryEntry.url.includes(fsSlug),
			`gallery entry exposes GalleryAppDto.url (${galleryEntry.url})`,
		);
	}
	const galleryOffPut = await req("PUT", "/admin/settings", { token, body: { gallery_enabled: false } });
	assert(
		galleryOffPut.status < 400,
		`gallery_enabled=false accepted by admin settings (${galleryOffPut.status}${galleryOffPut.status >= 400 ? ` ${JSON.stringify(galleryOffPut.body).slice(0, 120)}` : ""})`,
	);
	await sleep(6000); // settings cache 5s
	const galleryOffRes = await req("GET", "/gallery", { token });
	const galleryOff = asList(galleryOffRes.body);
	assert(
		galleryOffRes.status < 400 && galleryOff.length === 0,
		`gallery_enabled=false → empty gallery (status=${galleryOffRes.status} n=${galleryOff.length})`,
	);
	const galleryOnPut = await req("PUT", "/admin/settings", { token, body: { gallery_enabled: true } });
	assert(galleryOnPut.status < 400, `gallery_enabled restored (${galleryOnPut.status})`);
	await sleep(6000);
	const galleryBack = asList((await req("GET", "/gallery", { token })).body);
	assert(
		galleryBack.some((g) => g.projectId === fsProject.id || g.slug === fsSlug),
		`gallery restored after gallery_enabled=true (n=${galleryBack.length})`,
	);

	step("v2 source export: signed downloadUrl → store-only ZIP");
	const exportRes = await req("GET", `/projects/${project.id}/export`, { token });
	const exportDto = exportRes.body;
	assert(
		exportRes.status < 400 && typeof exportDto?.downloadUrl === "string" && exportDto.downloadUrl.length > 0,
		`GET /projects/{id}/export returns downloadUrl (status=${exportRes.status})`,
	);
	if (typeof exportDto?.downloadUrl === "string") {
		assert(typeof exportDto.fileName === "string" && exportDto.fileName.endsWith(".zip"), `export fileName is a zip (${exportDto.fileName})`);
		const dlUrl = exportDto.downloadUrl.startsWith("http") ? exportDto.downloadUrl : `${API}${exportDto.downloadUrl}`;
		const dl = await fetch(dlUrl, { signal: AbortSignal.timeout(30_000) });
		const bytes = new Uint8Array(await dl.arrayBuffer());
		assert(dl.status === 200, `export download http ${dl.status}`);
		assert(bytes.length > 200, `export zip larger than 200 bytes (${bytes.length})`);
		assert(bytes[0] === 0x50 && bytes[1] === 0x4b, `export body starts with PK (${bytes[0]?.toString(16)} ${bytes[1]?.toString(16)})`);
		assert(Buffer.from(bytes).toString("latin1").includes("index.html"), "static export zip contains the index.html entry");
	}
	const fsExportRes = await req("GET", `/projects/${fsProject.id}/export`, { token });
	if (fsExportRes.status < 400 && typeof fsExportRes.body?.downloadUrl === "string") {
		const fsDlUrl = fsExportRes.body.downloadUrl.startsWith("http") ? fsExportRes.body.downloadUrl : `${API}${fsExportRes.body.downloadUrl}`;
		const fsBytes = new Uint8Array(await (await fetch(fsDlUrl, { signal: AbortSignal.timeout(30_000) })).arrayBuffer());
		const fsZipText = Buffer.from(fsBytes).toString("latin1");
		assert(fsBytes[0] === 0x50 && fsBytes[1] === 0x4b, "fullstack export body starts with PK");
		assert(
			fsZipText.includes("frontend/index.html") && fsZipText.includes("backend/server.js"),
			"fullstack export zip contains the frontend/ + backend/ entries",
		);
	} else {
		fail(`fullstack export failed (${fsExportRes.status}: ${JSON.stringify(fsExportRes.body).slice(0, 160)})`);
	}

	step("v2 conversations: list + copy branch + conversation.copied event");
	const convListRes = await req("GET", `/projects/${fsProject.id}/conversations`, { token });
	const convList = asList(convListRes.body);
	assert(
		convListRes.status < 400 && convList.length >= 1,
		`GET /projects/{id}/conversations ≥1 (status=${convListRes.status} n=${convList.length})`,
	);
	const sourceSummary = convList.find((c) => c.id === fsConv) ?? convList[0];
	assert(
		sourceSummary !== undefined && typeof sourceSummary.latestSequence === "number",
		`conversation summary shape (latestSequence=${sourceSummary?.latestSequence} messages=${sourceSummary?.messageCount})`,
	);
	const copyRes = await req("POST", `/conversations/${fsConv}/copy`, { token, body: { title: "E2E 分支副本" } });
	let copyPath = `/conversations/${fsConv}/copy`;
	let copied = copyRes.body;
	if (copyRes.status >= 400) {
		const altCopy = await req("POST", `/projects/${fsProject.id}/conversations/${fsConv}/copy`, {
			token,
			body: { title: "E2E 分支副本" },
		});
		if (altCopy.status < 400) {
			copyPath = `/projects/${fsProject.id}/conversations/${fsConv}/copy`;
			copied = altCopy.body;
		} else {
			fail(`conversation copy failed (primary ${copyRes.status}, alt ${altCopy.status}: ${JSON.stringify(altCopy.body).slice(0, 160)})`);
		}
	}
	const copiedId = copied?.id ?? copied?.conversationId;
	if (typeof copiedId === "string" && copiedId.length > 0) {
		ok(`conversation copied via ${copyPath} → ${copiedId}`);
		assert(copiedId !== fsConv, "copy created a distinct conversation");
		const convList2 = asList(await mustReq("GET", `/projects/${fsProject.id}/conversations`, { token }));
		assert(convList2.length >= convList.length + 1, `conversation list grew (${convList.length} → ${convList2.length})`);
		const copiedSummary = convList2.find((c) => c.id === copiedId);
		assert(copiedSummary !== undefined, "copied conversation appears in the project's conversation list");
		assert(
			copiedSummary?.sourceConversationId === fsConv,
			`copy records its source (sourceConversationId=${copiedSummary?.sourceConversationId}, copiedFromSequence=${copiedSummary?.copiedFromSequence})`,
		);
		const copiedEvents = await collectEvents(copiedId, token, { after: 0, timeoutMs: 10_000 });
		const copiedEvent = copiedEvents.find((e) => e.type === "conversation.copied");
		assert(
			copiedEvent !== undefined,
			`conversation.copied replayable on the new branch (types: ${[...new Set(copiedEvents.map((e) => e.type))].join(",") || "none"})`,
		);
		if (copiedEvent !== undefined) {
			assert(
				copiedEvent.payload?.conversationId === copiedId || copiedEvent.payload?.sourceConversationId === fsConv,
				`conversation.copied payload ${JSON.stringify(copiedEvent.payload)}`,
			);
		}
		const copiedSeqs = copiedEvents.map((e) => e.sequence);
		assert(
			copiedSeqs.length === 0 || copiedSeqs.every((s, i) => s > 0 && (i === 0 || s > copiedSeqs[i - 1])),
			`new branch owns its sequence space (n=${copiedSeqs.length}, min=${copiedSeqs[0] ?? "-"})`,
		);
		const copiedConv = await mustReq("GET", `/conversations/${copiedId}`, { token });
		assert(
			copiedConv.id === copiedId && copiedConv.projectId === fsProject.id,
			"GET /conversations/{copy} resolves the branch on the same project",
		);
		const sourceEventsAfter = await collectEvents(fsConv, token, { after: fsCursor, timeoutMs: 8000 });
		fsCursor = sourceEventsAfter.length > 0 ? sourceEventsAfter[sourceEventsAfter.length - 1].sequence : fsCursor;
		if (sourceEventsAfter.some((e) => e.type === "conversation.copied")) ok("conversation.copied also mirrored on the source timeline");
	} else {
		fail("conversation copy returned no conversation id");
	}

	step("v2 runtime offline: /apps 404 + runtime process stopped");
	if (fsRelId === null) {
		fail("offline skipped: the fullstack release was never created");
	} else {
		const fsOffRes = await req("POST", `/releases/${fsRelId}/offline`, { token });
		assert(
			fsOffRes.status < 400,
			`fullstack offline accepted (${fsOffRes.status}${fsOffRes.status >= 400 ? ` ${JSON.stringify(fsOffRes.body).slice(0, 120)}` : ""})`,
		);
		const offFront = await fetchApp(`/apps/${fsSlug}/`);
		const offApi = await fetchApp(`/apps/${fsSlug}/api/hello`);
		if (API_CONTAINERS) {
			// See the v1 offline note: docker mode answers 503 APP_OFFLINE from the deployment while the
			// release-level route only clears the project's active release.
			assert(
				offFront.status === 503 || offFront.status === 404,
				`GET /apps/${fsSlug}/ not served after offline (503/404; got ${offFront.status})`,
			);
			assert(
				offApi.status === 503 || offApi.status === 404,
				`GET /apps/${fsSlug}/api/hello not served after offline (503/404; got ${offApi.status})`,
			);
		} else {
			assert(offFront.status === 404, `GET /apps/${fsSlug}/ 404 after offline (${offFront.status})`);
			assert(offApi.status === 404, `GET /apps/${fsSlug}/api/hello 404 after offline (${offApi.status})`);
		}
		let stoppedRelease = null;
		if (API_CONTAINERS) {
			// docker mode: release-level offline only clears the project's active release (/apps 404,
			// asserted above); nb_releases.runtime_* and the container belong to the deployment action
			// (v3 step 34 asserts desired=offline + observed=stopped). See 20-deployment.md §5.1.
			const afterOffline = await projectDeployment(fsProject.id, token);
			console.log(
				`  note: release-level offline in docker mode leaves the deployment untouched (desired=${
					afterOffline.body?.desiredState ?? "-"
				} observed=${afterOffline.body?.observedState ?? "-"}); the deployment action owns container teardown`,
			);
			ok(`/apps ${offFront.status} after release-level offline; container teardown asserted in v3 step 34`);
		} else {
			for (let i = 0; i < 20; i++) {
				await sleep(1500);
				stoppedRelease = await mustReq("GET", `/releases/${fsRelId}`, { token });
				if (stoppedRelease.runtimeState === "stopped" || stoppedRelease.runtimeState === "failed") break;
			}
			assert(
				stoppedRelease?.runtimeState === "stopped",
				`runtime stopped after offline (runtimeState=${stoppedRelease?.runtimeState})`,
			);
		}
		if (!EXTERNAL && typeof runtime?.runtimePort === "number") {
			const stillListening = await fetch(`http://127.0.0.1:${runtime.runtimePort}/health/live`, {
				signal: AbortSignal.timeout(2000),
			})
				.then(() => true)
				.catch(() => false);
			assert(!stillListening, `runtime process on port ${runtime.runtimePort} no longer listening`);
		}
	}
	// ==================== v3 deployment management (specs/zhida/20-deployment.md §5) ====================
	// Appended after the v2 chain: the 25-step regression baseline above stays bit-identical. Every new
	// endpoint goes through the non-throwing req() helper, so a route a lane has not landed yet is one
	// precise FAIL plus SKIPs for its dependents — never an aborted run.
	let v3DeploymentId = null;
	let v3Container = { name: null, id: null };
	let v3Volume = null;
	console.log(
		`  v3 mode: ${EXTERNAL ? "external stack" : "self-spawned local stack"} | container assertions: ${
			API_CONTAINERS ? "ON" : `OFF (${containerChecksOffReason()})`
		} | docker CLI: ${
			SKIP_DOCKER_ENV ? "skipped (E2E_SKIP_DOCKER=1)" : dockerProbe.ok ? dockerProbe.reason : "unavailable"
		}`,
	);

	step("v3 publish (full-stack) → GET /projects/{id}/deployment converges to running/healthy");
	// v2 step 25 offlined the full-stack release; the v3 chain starts from a publish it owns end to end.
	const v3RelRes = await req("POST", `/projects/${fsProject.id}/releases`, {
		token,
		body: { notes: "e2e v3 deployment" },
	});
	const v3RelId = typeof v3RelRes.body?.id === "string" ? v3RelRes.body.id : null;
	assert(
		v3RelRes.status < 400 && v3RelId !== null,
		`v3 full-stack release created (${v3RelRes.status}${
			v3RelRes.status >= 400 ? ` ${JSON.stringify(v3RelRes.body).slice(0, 160)}` : ` ${v3RelRes.body?.version}`
		})`,
	);
	const v3Release = v3RelId === null ? null : await waitReleaseSettled(v3RelId, token);
	assert(
		v3Release?.state === "active",
		`v3 release active (state=${v3Release?.state} log=${(v3Release?.buildLog ?? "").slice(-200)})`,
	);
	const depRes = await req("GET", `/projects/${fsProject.id}/deployment`, { token });
	const depDto = depRes.body;
	const depErrorText = JSON.stringify(depDto ?? {});
	// 404 is overloaded: Fastify answers "no route" when lane D2 has not mounted the route at all,
	// while the route itself answers "project has no deployment" when the row is absent — which is the
	// expected state in process mode (no deployer creates nb_deployments rows; §2.7).
	const routeMissing = depRes.status === 404 && /no route for/i.test(depErrorText);
	const rowMissing = depRes.status === 404 && !routeMissing;
	const depOk =
		depRes.status < 400 && depDto !== null && typeof depDto === "object" && typeof depDto.id === "string";
	if (routeMissing) {
		fail(`GET /projects/{id}/deployment route missing (lane D2): ${depErrorText.slice(0, 160)}`);
	} else if (rowMissing && !API_CONTAINERS) {
		skip(
			`v3 deployment assertions: no deployment row after publish [${containerChecksOffReason()}] — process mode hosts the release inside the worker, docker mode creates nb_deployments and deploys a container`,
		);
	} else if (!depOk) {
		fail(`GET /projects/{id}/deployment did not return a DeploymentDto (${depRes.status} ${depErrorText.slice(0, 160)})`);
	} else {
		ok(`GET /projects/{id}/deployment returns DeploymentDto (id=${depDto.id})`);
		v3DeploymentId = depDto.id;
		const missingKeys = DEPLOYMENT_DTO_KEYS.filter((k) => !(k in depDto));
		assert(
			missingKeys.length === 0,
			`DeploymentDto exposes the frozen fields (missing: ${missingKeys.join(",") || "none"})`,
		);
		assert(
			["online", "offline", "deleted"].includes(depDto.desiredState) &&
				["running", "stopped", "missing", "failed", "unknown"].includes(depDto.observedState) &&
				typeof depDto.drift === "boolean",
			`desired/observed/drift use the frozen enums (${depDto.desiredState}/${depDto.observedState}/drift=${depDto.drift})`,
		);
		if (skipContainers("deployment running/healthy/container/digest assertions")) {
			ok(`deployment row present (desired=${depDto.desiredState} observed=${depDto.observedState})`);
		} else {
			let online = depDto;
			if (!(online.observedState === "running" && online.health === "healthy")) {
				online = await waitDeploymentOnline(fsProject.id, token);
			}
			assert(
				online?.observedState === "running",
				`observedState=running (got ${online?.observedState} desired=${online?.desiredState} err=${online?.lastError ?? ""})`,
			);
			assert(online?.health === "healthy", `health=healthy (got ${online?.health})`);
			assert(
				typeof online?.containerName === "string" && online.containerName.length > 0,
				`containerName non-empty (${online?.containerName})`,
			);
			assert(
				typeof online?.imageDigest === "string" && online.imageDigest.length > 0,
				`imageDigest non-empty (${online?.imageDigest})`,
			);
			assert(online?.drift === false, `drift=false after convergence (got ${online?.drift})`);
			assert(
				online?.activeReleaseId === v3RelId,
				`activeReleaseId tracks the published release (got ${online?.activeReleaseId} want ${v3RelId})`,
			);
		}
	}

	step("v3 resources: GET /admin/deployments/{id}/resources (live Docker inventory)");
	if (v3DeploymentId === null) {
		skip("resources: no deployment id (blocked on GET /projects/{id}/deployment)");
	} else {
		const resResp = await req("GET", `/admin/deployments/${v3DeploymentId}/resources`, { token });
		const resDto = resResp.body;
		if (resResp.status >= 400 && !API_CONTAINERS) {
			// process mode now writes deployment rows (B7), but the live-inventory routes read through
			// the deployer service, which does not exist in the self-spawned variant (api answers 502).
			skip(
				`resources: live inventory needs the deployer service, absent in this variant (${resResp.status} ${JSON.stringify(resDto).slice(0, 120)})`,
			);
		}
		const resOk = resResp.status >= 400 && !API_CONTAINERS ? false : assert(
			resResp.status < 400 && resDto !== null && typeof resDto === "object",
			`resources endpoint returns DeploymentResourcesDto (status=${resResp.status}${
				resResp.status >= 400 ? ` ${JSON.stringify(resDto).slice(0, 160)}` : ""
			})`,
		);
		if (resOk) {
			const nets = Array.isArray(resDto.networks) ? resDto.networks : [];
			const volumes = Array.isArray(resDto.volumes) ? resDto.volumes : [];
			assert(
				typeof resDto.labels === "object" && resDto.labels !== null,
				`labels map present (${Object.keys(resDto.labels ?? {}).length} labels)`,
			);
			assert(typeof resDto.limits === "object" && resDto.limits !== null, "limits object present");
			if (skipContainers("container state/health/digest/labels/limits/volume/network assertions")) {
				assert(
					Array.isArray(resDto.networks) && Array.isArray(resDto.volumes) && Array.isArray(resDto.ports),
					"resources DTO arrays shaped (networks/volumes/ports)",
				);
			} else {
				assert(resDto.state === "running", `container state=running (got ${resDto.state}/${resDto.status})`);
				assert(resDto.health === "healthy", `container health=healthy (got ${resDto.health})`);
				assert(
					typeof resDto.image === "string" && resDto.image.length > 0,
					`image ref present (${resDto.image})`,
				);
				assert(
					typeof resDto.imageDigest === "string" && resDto.imageDigest.length > 0,
					`image digest present (${resDto.imageDigest})`,
				);
				assert(
					resDto.labels?.["com.nexbuild.managed"] === "true",
					`label com.nexbuild.managed=true (labels=${JSON.stringify(resDto.labels ?? {})})`,
				);
				assert(
					resDto.limits?.cpus !== null &&
						resDto.limits?.cpus !== undefined &&
						resDto.limits?.memoryMb !== null &&
						resDto.limits?.memoryMb !== undefined,
					`limits non-null (cpus=${resDto.limits?.cpus} memoryMb=${resDto.limits?.memoryMb} pids=${resDto.limits?.pidsLimit})`,
				);
				// v3 storage: app data is a HOST BIND (deploy/data/apps/{projectId8}) — zero docker-managed
				// volumes. DeploymentResourcesDto.volumes[].name carries the host Source for binds.
				const dataMount = volumes.find((v) => v?.destination === "/data");
				assert(
					dataMount !== undefined,
					`app data mounted at /data (mounts=${volumes.map((v) => v?.destination).join(",") || "none"})`,
				);
				assert(
					dataMount !== undefined && typeof dataMount.name === "string" && dataMount.name.startsWith("/"),
					`/data is a host bind with an absolute source (${dataMount?.name ?? "?"}, mode=${dataMount?.mode ?? "?"})`,
				);
				assert(
					dataMount !== undefined && dataMount.name.startsWith("/") && existsSync(dataMount.name),
					`bind source exists on this host (${dataMount?.name ?? "?"})`,
				);
				assert(
					nets.length === 1,
					`attached to exactly one network (${nets.map((n) => n?.name).join(",") || "none"})`,
				);
				assert(
					nets.length === 1 &&
						typeof nets[0]?.name === "string" &&
						nets[0].name.endsWith(PLATFORM_RUNTIME_NETWORK),
					`network is ${PLATFORM_RUNTIME_NETWORK} (got ${nets[0]?.name})`,
				);
				assert(
					nets.length === 1 &&
						typeof nets[0]?.ipAddress === "string" &&
						nets[0].ipAddress.startsWith(RUNTIME_IP_PREFIX),
					`IPv4 inside ${PLATFORM_RUNTIME_SUBNET} (got ${nets[0]?.ipAddress})`,
				);
				// DeploymentResourcesDto.ports lists the container's EXPOSED ports (Docker
				// NetworkSettings.Ports), which exist with or without host bindings — the absence of
				// host bindings is asserted authoritatively via docker inspect in the network step.
				assert(
					Array.isArray(resDto.ports) && resDto.ports.every((p) => Number.isInteger(p?.containerPort)),
					`container ports are container-internal only (${JSON.stringify(resDto.ports ?? [])})`,
				);
				if (nets.length === 1 && nets[0]?.name !== PLATFORM_RUNTIME_NETWORK) {
					console.log(`  note: runtime network is prefixed by compose (${nets[0]?.name})`);
				}
				v3Container = { name: resDto.containerName ?? null, id: resDto.containerId ?? null };
			}
		}
	}

	step("v3 logs: GET /admin/deployments/{id}/logs?tail=100");
	if (v3DeploymentId === null) {
		skip("logs: no deployment id");
	} else {
		const logsResp = await req("GET", `/admin/deployments/${v3DeploymentId}/logs?tail=100`, { token });
		const logsDto = logsResp.body;
		if (logsResp.status >= 400 && !API_CONTAINERS) {
			skip(
				`logs: container logs need the deployer service, absent in this variant (${logsResp.status} ${JSON.stringify(logsDto).slice(0, 120)})`,
			);
		}
		const logsOk = logsResp.status >= 400 && !API_CONTAINERS ? false : assert(
			logsResp.status < 400 && logsDto !== null && Array.isArray(logsDto.lines),
			`logs endpoint returns DeploymentLogsDto (status=${logsResp.status}${
				logsResp.status >= 400 ? ` ${JSON.stringify(logsDto).slice(0, 160)}` : ""
			})`,
		);
		if (logsOk) {
			assert(typeof logsDto.truncated === "boolean", `truncated is a boolean (${logsDto.truncated})`);
			if (skipContainers("log line assertions")) {
				ok(`log lines captured (${logsDto.lines.length})`);
			} else {
				assert(
					typeof logsDto.containerName === "string" && logsDto.containerName.length > 0,
					`logs DTO carries containerName (${logsDto.containerName})`,
				);
				assert(
					logsDto.lines.length > 0,
					`logs non-empty (${logsDto.lines.length} lines; first=${JSON.stringify(logsDto.lines[0] ?? "").slice(0, 100)})`,
				);
				assert(logsDto.lines.length <= 100, `tail=100 respected (${logsDto.lines.length} lines)`);
				assert(
					logsDto.lines.every((line) => typeof line === "string"),
					"log lines are strings",
				);
			}
		}
	}

	step("v3 actions: restart → RestartCount+1 or new container id, /apps keeps serving");
	if (v3DeploymentId === null) {
		skip("restart: no deployment id");
	} else if (skipContainers("deployment action round-trip (needs a live deployer)")) {
		// nothing further: the action endpoints are exercised in the external/docker variant
	} else {
		await waitNoInflight(v3DeploymentId, token);
		const before = await req("GET", `/admin/deployments/${v3DeploymentId}/resources`, { token });
		const beforeId = before.body?.containerId ?? null;
		const beforeRestarts = Number(before.body?.restartCount ?? 0);
		const restartRes = await req("POST", `/admin/deployments/${v3DeploymentId}/actions`, {
			token,
			body: { action: "restart" },
		});
		assert(
			restartRes.status < 400,
			`restart accepted (${restartRes.status}${
				restartRes.status >= 400 ? ` ${JSON.stringify(restartRes.body).slice(0, 160)}` : ""
			})`,
		);
		const afterRestart = await poll(
			() => req("GET", `/admin/deployments/${v3DeploymentId}/resources`, { token }),
			(r) =>
				(typeof r.containerId === "string" && r.containerId !== beforeId) ||
				Number(r.restartCount ?? 0) > beforeRestarts,
			{ timeoutMs: 120_000 },
		);
		assert(
			(afterRestart?.containerId != null && afterRestart.containerId !== beforeId) ||
				Number(afterRestart?.restartCount ?? 0) > beforeRestarts,
			`container restarted (id ${String(beforeId).slice(0, 12)}→${String(afterRestart?.containerId).slice(0, 12)}, restartCount ${beforeRestarts}→${afterRestart?.restartCount})`,
		);
		const servedAfterRestart = await waitAppServing(`/apps/${fsSlug}/`, "NexBuild Mock Fullstack");
		assert(
			servedAfterRestart.status === 200 && servedAfterRestart.text.includes("NexBuild Mock Fullstack"),
			`/apps/${fsSlug}/ still serves the frontend after restart (${servedAfterRestart.status})`,
		);
		v3Container = {
			name: afterRestart?.containerName ?? v3Container.name,
			id: afterRestart?.containerId ?? v3Container.id,
		};
	}

	step("v3 actions: redeploy → new container id, /apps + /api/hello still served");
	if (v3DeploymentId === null) {
		skip("redeploy: no deployment id");
	} else if (skipContainers("redeploy action")) {
		// covered by the external/docker variant
	} else {
		await waitNoInflight(v3DeploymentId, token);
		const beforeRedeploy = await req("GET", `/admin/deployments/${v3DeploymentId}/resources`, { token });
		const beforeRedeployId = beforeRedeploy.body?.containerId ?? null;
		const redeployRes = await req("POST", `/admin/deployments/${v3DeploymentId}/actions`, {
			token,
			body: { action: "redeploy" },
		});
		assert(
			redeployRes.status < 400,
			`redeploy accepted (${redeployRes.status}${
				redeployRes.status >= 400 ? ` ${JSON.stringify(redeployRes.body).slice(0, 160)}` : ""
			})`,
		);
		const afterRedeploy = await poll(
			() => req("GET", `/admin/deployments/${v3DeploymentId}/resources`, { token }),
			(r) => typeof r.containerId === "string" && r.containerId !== beforeRedeployId,
			{ timeoutMs: 150_000 },
		);
		assert(
			typeof afterRedeploy?.containerId === "string" && afterRedeploy.containerId !== beforeRedeployId,
			`redeploy replaced the container (${String(beforeRedeployId).slice(0, 12)}→${String(afterRedeploy?.containerId).slice(0, 12)})`,
		);
		const redeployedFront = await waitAppServing(`/apps/${fsSlug}/`, "NexBuild Mock Fullstack");
		assert(
			redeployedFront.status === 200 && redeployedFront.text.includes("NexBuild Mock Fullstack"),
			`/apps/${fsSlug}/ serves the frontend after redeploy (${redeployedFront.status})`,
		);
		const redeployedApi = await waitAppJson(`/apps/${fsSlug}/api/hello`, (json) => typeof json?.message === "string");
		const redeployedApiJson = tryJson(redeployedApi.text);
		assert(
			redeployedApi.status === 200 && typeof redeployedApiJson?.message === "string",
			`/apps/${fsSlug}/api/hello serves the backend after redeploy (${redeployedApi.status}, body=${redeployedApi.text.slice(0, 120)})`,
		);
		v3Container = {
			name: afterRedeploy?.containerName ?? v3Container.name,
			id: afterRedeploy?.containerId ?? v3Container.id,
		};
	}

	step("v3 admin API: list + operations pagination shapes, non-admin 403");
	const adminDeployments = await req("GET", "/admin/deployments?limit=20&offset=0", { token });
	const listOk = assert(
		adminDeployments.status < 400 &&
			Array.isArray(adminDeployments.body?.items) &&
			typeof adminDeployments.body?.total === "number",
		`GET /admin/deployments returns {items,total} (status=${adminDeployments.status}${
			adminDeployments.status >= 400 ? ` ${JSON.stringify(adminDeployments.body).slice(0, 160)}` : ""
		})`,
	);
	if (listOk) {
		const items = adminDeployments.body.items;
		// Without a deployer (process mode) nothing ever creates nb_deployments rows, so the list is
		// legitimately empty: the shape above is asserted, the content assertions are skipped.
		if (items.length === 0 && !API_CONTAINERS) {
			skip(
				`deployment list content: no deployment rows exist [${containerChecksOffReason()}] — process mode hosts releases inside the worker`,
			);
			const emptyPage = await req("GET", "/admin/deployments?limit=1&offset=0", { token });
			assert(
				emptyPage.status < 400 && emptyPage.body?.items?.length === 0 && emptyPage.body?.total === 0,
				`empty list stays paginated (${emptyPage.body?.items?.length}/${emptyPage.body?.total})`,
			);
		} else {
			assert(
				adminDeployments.body.total >= 1 &&
					items.some((d) => d?.id === v3DeploymentId || d?.projectId === fsProject.id),
				`deployment list includes the published app (total=${adminDeployments.body.total} n=${items.length})`,
			);
			const listRow = items.find((d) => d?.id === v3DeploymentId) ?? items[0];
			const rowKeys = ["projectSlug", "desiredState", "observedState", "health", "containerName", "drift"];
			assert(
				listRow !== undefined && rowKeys.every((k) => k in listRow),
				`list row carries the admin columns (missing: ${rowKeys.filter((k) => !(k in (listRow ?? {}))).join(",") || "none"})`,
			);
			const listPage1 = await req("GET", "/admin/deployments?limit=1&offset=0", { token });
			assert(
				listPage1.status < 400 &&
					listPage1.body?.items?.length === 1 &&
					listPage1.body?.total === adminDeployments.body.total,
				`limit=1 → one item, same total (${listPage1.body?.items?.length}/${listPage1.body?.total})`,
			);
			const listPageEnd = await req(
				"GET",
				`/admin/deployments?limit=20&offset=${adminDeployments.body.total}`,
				{ token },
			);
			assert(
				listPageEnd.status < 400 && listPageEnd.body?.items?.length === 0,
				`offset=total → empty page (${listPageEnd.body?.items?.length})`,
			);
		}
	}
	if (v3DeploymentId === null) {
		skip("operations pagination: no deployment id");
	} else {
		const opsRes = await poll(
			() => req("GET", `/admin/deployments/${v3DeploymentId}/operations?limit=20&offset=0`, { token }),
			(o) => Array.isArray(o.items) && o.items.some((op) => op?.state === "succeeded"),
			{ timeoutMs: API_CONTAINERS ? 90_000 : 0, intervalMs: 3000 },
		);
		const opsOk = assert(
			opsRes !== null && Array.isArray(opsRes.items) && typeof opsRes.total === "number",
			`operations endpoint returns {items,total} (total=${opsRes?.total})`,
		);
		if (opsOk) {
			const opsList = await req("GET", `/admin/deployments/${v3DeploymentId}/operations?limit=20&offset=0`, {
				token,
			});
			const ops = Array.isArray(opsList.body?.items) ? opsList.body.items : [];
			const op = ops[0];
			if (ops.length === 0 && !API_CONTAINERS) {
				skip("operation rows: no actions were queued (container checks off)");
			} else {
				assert(
					op !== undefined &&
						typeof op.action === "string" &&
						["queued", "running", "succeeded", "failed"].includes(op.state) &&
						"startedAt" in op &&
						"finishedAt" in op &&
						"requestedBy" in op,
					`operation row shape (action/state/startedAt/finishedAt/requestedBy; first=${op ? `${op.action}:${op.state}` : "none"})`,
				);
				assert(
					ops.some((o) => ["restart", "redeploy"].includes(o?.action) && o?.state === "succeeded"),
					`restart/redeploy operations recorded as succeeded (${ops.map((o) => `${o?.action}:${o?.state}`).join(",") || "none"})`,
				);
			}
			if (ops.length === 0) {
				skip("operations pagination: no rows to page through yet");
			} else {
				const opsPage1 = await req(
					"GET",
					`/admin/deployments/${v3DeploymentId}/operations?limit=1&offset=0`,
					{ token },
				);
				assert(
					opsPage1.status < 400 &&
						opsPage1.body?.items?.length === 1 &&
						opsPage1.body?.total === opsList.body?.total,
					`operations limit=1 → one item, same total (${opsPage1.body?.items?.length}/${opsPage1.body?.total})`,
				);
				const opsPageEnd = await req(
					"GET",
					`/admin/deployments/${v3DeploymentId}/operations?limit=20&offset=${opsList.body?.total ?? 0}`,
					{ token },
				);
				assert(
					opsPageEnd.status < 400 && opsPageEnd.body?.items?.length === 0,
					`operations offset=total → empty page (${opsPageEnd.body?.items?.length})`,
				);
			}
		}
	}
	// Non-admin 403: a fresh regular user (registration is enabled again after the v1 toggle step).
	const viewerRes = await req("POST", "/auth/register", {
		token,
		body: { username: `e2eviewer_${Date.now().toString(36)}`, password: "e2e-pass-12345" },
	});
	const viewerToken = viewerRes.body?.accessToken ?? null;
	if (typeof viewerToken !== "string") {
		fail(`no non-admin token for the 403 checks (register status=${viewerRes.status})`);
	} else {
		/** @type {Array<[string, string, unknown]>} method/path/body triples that must answer 403. */
		const adminPaths = [["GET", "/admin/deployments", undefined]];
		if (v3DeploymentId !== null) {
			adminPaths.push(
				["GET", `/admin/deployments/${v3DeploymentId}`, undefined],
				["GET", `/admin/deployments/${v3DeploymentId}/resources`, undefined],
				["GET", `/admin/deployments/${v3DeploymentId}/logs?tail=10`, undefined],
				["GET", `/admin/deployments/${v3DeploymentId}/operations`, undefined],
				["POST", `/admin/deployments/${v3DeploymentId}/actions`, { action: "restart" }],
			);
		} else {
			skip("non-admin 403 on /admin/deployments/{id}/*: no deployment id");
		}
		for (const [method, path, body] of adminPaths) {
			const denied = await req(method, path, { token: viewerToken, body });
			assert(denied.status === 403, `non-admin ${method} ${path} → 403 (got ${denied.status})`);
		}
		if (v3DeploymentId !== null) {
			const userAction = await req("POST", `/projects/${fsProject.id}/deployment/actions`, {
				token: viewerToken,
				body: { action: "restart" },
			});
			assert(
				userAction.status === 403 || userAction.status === 404,
				`non-owner POST /projects/{id}/deployment/actions denied (got ${userAction.status})`,
			);
		}
	}

	step("v3 reconciler: docker stop → drift detected → self-heal to running");
	if (v3DeploymentId === null) {
		skip("reconciler drift: no deployment id");
	} else if (skipCli("reconciler drift drill (docker stop + timeline)")) {
		// no docker CLI for this test process: nothing to stop
	} else if (typeof v3Container.name !== "string" || v3Container.name === "") {
		skip("reconciler drift: containerName was never observed");
	} else {
		const stopped = dockerCli(["stop", v3Container.name], { timeoutMs: 60_000 });
		assert(
			stopped.code === 0,
			`docker stop ${v3Container.name} (code=${stopped.code} ${stopped.err.slice(0, 160)})`,
		);
		const convIds = asList((await req("GET", `/projects/${fsProject.id}/conversations`, { token })).body)
			.map((c) => c?.id)
			.filter((id) => typeof id === "string");
		const cursors = new Map(convIds.map((id) => [id, 0]));
		let degraded = null;
		let driftEvent = false;
		let healed = null;
		const driftDeadline = Date.now() + 150_000;
		while (Date.now() < driftDeadline) {
			await sleep(3000);
			const state = (await projectDeployment(fsProject.id, token)).body;
			if (state !== null && (state.observedState !== "running" || state.health !== "healthy")) {
				degraded ??= state;
			}
			const drained = await Promise.all(
				convIds.map((cid) => collectEvents(cid, token, { after: cursors.get(cid), timeoutMs: 3500 })),
			);
			drained.forEach((evs, i) => {
				if (evs.length === 0) return;
				cursors.set(convIds[i], evs[evs.length - 1].sequence);
				if (evs.some((e) => e.type === "deployment.drift.detected")) driftEvent = true;
			});
			if ((degraded !== null || driftEvent) && state?.observedState === "running" && state?.health === "healthy") {
				healed = state;
				break;
			}
		}
		assert(
			degraded !== null || driftEvent,
			`observed state degraded after docker stop (${
				degraded === null ? "no degrade sample, drift event only" : `${degraded.observedState}/${degraded.health}`
			})`,
		);
		assert(
			driftEvent,
			`deployment.drift.detected appeared on the project timeline (conversations=${convIds.length})`,
		);
		assert(
			healed !== null,
			`reconciler self-healed to running/healthy (${healed === null ? "not within 150s" : "yes"})`,
		);
		const healedResources = await req("GET", `/admin/deployments/${v3DeploymentId}/resources`, { token });
		if (healedResources.status < 400 && typeof healedResources.body?.containerName === "string") {
			v3Container = { name: healedResources.body.containerName, id: healedResources.body.containerId ?? null };
		}
	}

	step("v3 network pinning: fixed subnets + app container attachment");
	if (skipCli("network pinning (docker network inspect)")) {
		// nothing to inspect without a docker CLI
	} else {
		for (const [name, subnet] of [
			[PLATFORM_INTERNAL_NETWORK, PLATFORM_INTERNAL_SUBNET],
			[PLATFORM_RUNTIME_NETWORK, PLATFORM_RUNTIME_SUBNET],
		]) {
			const actual = dockerNetworkName(name);
			if (actual === null) {
				fail(`docker network ${name} not found (docker network ls)`);
				continue;
			}
			const inspected = dockerCli([
				"network",
				"inspect",
				actual,
				"--format",
				"{{range .IPAM.Config}}{{.Subnet}} {{end}}",
			]);
			const subnets = inspected.out.split(/\s+/).filter((s) => s !== "");
			assert(
				inspected.code === 0 && subnets.includes(subnet),
				`${actual} subnet == ${subnet} (got ${subnets.join(",") || inspected.err.slice(0, 120)})`,
			);
		}
		if (typeof v3Container.name !== "string" || v3Container.name === "") {
			skip("app container attachment: containerName was never observed");
		} else {
			const runtimeNetwork = dockerNetworkName(PLATFORM_RUNTIME_NETWORK) ?? PLATFORM_RUNTIME_NETWORK;
			const inspected = dockerCli([
				"inspect",
				v3Container.name,
				"--format",
				"{{range $k,$v := .NetworkSettings.Networks}}{{$k}} {{end}}",
			]);
			const nets = inspected.out.split(/\s+/).filter((s) => s !== "");
			assert(
				inspected.code === 0 && nets.length === 1 && nets[0].endsWith(PLATFORM_RUNTIME_NETWORK),
				`app container attached only to ${PLATFORM_RUNTIME_NETWORK} (got ${nets.join(",") || inspected.err.slice(0, 120)}) [${runtimeNetwork}]`,
			);
			const labels = dockerCli(["inspect", v3Container.name, "--format", "{{.Config.Labels}}"]);
			assert(
				labels.out.includes("com.nexbuild.managed:true") || labels.out.includes('"com.nexbuild.managed":"true"'),
				`docker inspect confirms com.nexbuild.managed=true (${labels.out.slice(0, 120)})`,
			);
			const readOnly = dockerCli(["inspect", v3Container.name, "--format", "{{.HostConfig.ReadonlyRootfs}}"]);
			assert(readOnly.out === "true", `read-only rootfs (security baseline §7; got ${readOnly.out || "?"})`);
			const portBindings = dockerCli([
				"inspect",
				v3Container.name,
				"--format",
				"{{json .HostConfig.PortBindings}}",
			]);
			assert(
				portBindings.out === "null" || portBindings.out === "{}",
				`no host port bindings (got ${portBindings.out.slice(0, 80) || "?"})`,
			);
		}
	}

	step("v3 actions: offline → desired offline, observed stopped, /apps 503/404");
	if (v3DeploymentId === null) {
		skip("offline: no deployment id");
	} else if (skipContainers("offline action")) {
		// covered by the external/docker variant
	} else {
		await waitNoInflight(v3DeploymentId, token);
		const offRes = await req("POST", `/admin/deployments/${v3DeploymentId}/actions`, {
			token,
			body: { action: "stop" },
		});
		assert(
			offRes.status < 400,
			`stop action accepted (${offRes.status}${
				offRes.status >= 400 ? ` ${JSON.stringify(offRes.body).slice(0, 160)}` : ""
			})`,
		);
		const offline = await poll(
			() => projectDeployment(fsProject.id, token),
			(d) => d.desiredState === "offline" && d.observedState === "stopped",
			{ timeoutMs: 120_000 },
		);
		assert(offline?.desiredState === "offline", `desiredState=offline (got ${offline?.desiredState})`);
		assert(offline?.observedState === "stopped", `observedState=stopped (got ${offline?.observedState})`);
		let offlineStatus = 0;
		for (let i = 0; i < 20; i++) {
			await sleep(1500);
			offlineStatus = (await fetchApp(`/apps/${fsSlug}/`)).status;
			if (offlineStatus === 503 || offlineStatus === 404) break;
		}
		assert(
			offlineStatus === 503 || offlineStatus === 404,
			`GET /apps/${fsSlug}/ → 503/404 after offline (got ${offlineStatus})`,
		);
		if (!skipCli("container stopped cross-check")) {
			const stopped = await pollCli(() => {
				const state = dockerCli(["inspect", v3Container.name, "--format", "{{.State.Status}}"]);
				return { ok: state.out !== "" && state.out !== "running", out: state.out };
			});
			assert(stopped.ok, `docker inspect state != running after offline (got ${stopped.out || "?"})`);
		}
	}

	step("v3 actions: remove (purgeVolume=false keeps app data) → final remove (purge deletes the host dir)");
	if (v3DeploymentId === null) {
		skip("remove: no deployment id");
	} else if (skipContainers("remove action")) {
		// covered by the external/docker variant
	} else {
		await waitNoInflight(v3DeploymentId, token);
		const beforeRemove = await req("GET", `/projects/${fsProject.id}/deployment`, { token });
		// v3 storage: volumeName is the absolute HOST directory deploy/data/apps/{projectId8} (bind mount),
		// so the survival/purge checks read the host filesystem from this test process.
		v3Volume = typeof beforeRemove.body?.volumeName === "string" ? beforeRemove.body.volumeName : null;
		assert(
			v3Volume !== null && v3Volume.startsWith("/"),
			`deployment DTO exposes the app data host directory (${v3Volume ?? "null"})`,
		);
		const removeRes = await req("POST", `/admin/deployments/${v3DeploymentId}/actions`, {
			token,
			body: { action: "remove", purgeVolume: false },
		});
		assert(
			removeRes.status < 400,
			`remove(purgeVolume=false) accepted (${removeRes.status}${
				removeRes.status >= 400 ? ` ${JSON.stringify(removeRes.body).slice(0, 160)}` : ""
			})`,
		);
		const afterRemove = await poll(
			() => req("GET", `/admin/deployments/${v3DeploymentId}/resources`, { token }),
			(r) => r.containerId === null || r.state === null || r.state !== "running",
			{ timeoutMs: 120_000 },
		);
		assert(
			afterRemove !== null && (afterRemove.containerId === null || afterRemove.state !== "running"),
			`container gone after remove (containerId=${afterRemove?.containerId ?? "null"} state=${afterRemove?.state ?? "null"})`,
		);
		if (typeof v3Volume !== "string" || v3Volume === "") {
			skip("app data survival: the deployment DTO exposed no host directory");
		} else {
			const survived = await pollCli(() => ({ ok: existsSync(v3Volume), out: v3Volume }), { timeoutMs: 30_000 });
			assert(survived.ok, `app data host dir survived remove(purgeVolume=false): ${v3Volume}`);
			const strayVolumes = dockerCli(["volume", "ls", "--format", "{{.Name}}"]);
			if (strayVolumes.code === 0) {
				const appVolumes = strayVolumes.out
					.split("\n")
					.map((line) => line.trim())
					.filter((name) => name.startsWith("nb-app-"));
				assert(appVolumes.length === 0, `no docker-managed app volumes exist (${appVolumes.join(",") || "none"})`);
			}
		}
		if (!skipCli("container removal cross-check (docker ps -a)")) {
			if (typeof v3Container.name === "string" && v3Container.name !== "") {
				// the 202 only queues the command: wait for the deployer to apply it
				const gone = await pollCli(() => {
					const ps = dockerCli(["ps", "-a", "--filter", `name=^/${v3Container.name}$`, "--format", "{{.Names}}"]);
					return { ok: ps.out === "", out: ps.out };
				});
				assert(gone.ok, `docker ps -a no longer lists ${v3Container.name} (got ${gone.out || "-"})`);
			}
		}
		// final remove: purgeVolume=true deletes the app data host directory with the container
		await waitNoInflight(v3DeploymentId, token);
		const purgeRes = await req("POST", `/admin/deployments/${v3DeploymentId}/actions`, {
			token,
			body: { action: "remove", purgeVolume: true },
		});
		if (purgeRes.status >= 400) {
			if (purgeRes.status === 404 || purgeRes.status === 409) {
				skip(
					`final remove(purgeVolume=true): deployment already terminal (${purgeRes.status} ${JSON.stringify(purgeRes.body).slice(0, 120)})`,
				);
			} else {
				fail(
					`final remove(purgeVolume=true) rejected (${purgeRes.status} ${JSON.stringify(purgeRes.body).slice(0, 160)})`,
				);
			}
		} else {
			ok(`final remove(purgeVolume=true) accepted (${purgeRes.status})`);
			if (!skipCli("container removal cross-check (docker ps -a)")) {
				if (typeof v3Container.name === "string" && v3Container.name !== "") {
					const gone = await pollCli(() => {
						const ps = dockerCli(["ps", "-a", "--filter", `name=^/${v3Container.name}$`, "--format", "{{.Names}}"]);
						return { ok: ps.out === "", out: ps.out };
					});
					assert(gone.ok, `container still absent after final remove (${gone.out || "-"})`);
				}
			}
			if (typeof v3Volume === "string" && v3Volume !== "") {
				// the deployer purges the host directory after the 202: poll until it disappears
				const purged = await pollCli(() => ({ ok: !existsSync(v3Volume), out: v3Volume }), { timeoutMs: 90_000 });
				assert(purged.ok, `app data host dir purged by purgeVolume=true (${v3Volume} still present)`);
			} else {
				skip("app data purge: the deployment DTO exposed no host directory");
			}
		}
	}

	step("v3 rollback: second release → deploy r1 → /apps content switches back");
	// The static project is the only app whose consecutive releases differ in served content (static
	// site → full-stack node artifact), so the rollback's content switch is observable there. The
	// release flip uses the admin deployment action (releaseId = rollback target) with the v1
	// release-level rollback route as a fallback.
	if (skipContainers("rollback redeploy + content switch")) {
		// covered by the external/docker variant
	} else {
		const staticSlug = (await mustReq("GET", `/projects/${project.id}`, { token })).slug;
		const r1Res = await req("POST", `/projects/${project.id}/releases`, {
			token,
			body: { notes: "e2e v3 rollback base" },
		});
		const r1Id = typeof r1Res.body?.id === "string" ? r1Res.body.id : null;
		assert(
			r1Res.status < 400 && r1Id !== null,
			`rollback base release created (${r1Res.status}${
				r1Res.status >= 400 ? ` ${JSON.stringify(r1Res.body).slice(0, 160)}` : ""
			})`,
		);
		const r1Release = r1Id === null ? null : await waitReleaseSettled(r1Id, token);
		assert(r1Release?.state === "active", `rollback base release active (state=${r1Release?.state})`);
		const r1Deployment = r1Id === null ? null : (await projectDeployment(project.id, token)).body;
		if (r1Id === null || typeof r1Deployment?.id !== "string") {
			fail("rollback chain blocked: no deployment row for the static project");
		} else {
			const rollbackDeploymentId = r1Deployment.id;
			await waitDeploymentOnline(project.id, token);
			const r1Served = await waitAppServing(`/apps/${staticSlug}/`, "NexBuild Mock App");
			assert(
				r1Served.status === 200 && r1Served.text.includes("NexBuild Mock App"),
				`r1 serves the static artifact (${r1Served.status})`,
			);
			// second release with different content: a 全栈 turn rewrites the workspace into a node artifact
			const cursorEvents = await collectEvents(conv, token, { after: 0, timeoutMs: 4000 });
			const staticCursor = cursorEvents.length > 0 ? cursorEvents[cursorEvents.length - 1].sequence : 0;
			const fullstackTurn = await req("POST", `/conversations/${conv}/messages`, {
				token,
				body: { content: "把应用改成全栈：前端调用后端接口 /api/hello" },
			});
			assert(
				fullstackTurn.status < 400,
				`full-stack turn accepted on the static project (${fullstackTurn.status})`,
			);
			const turnEvents = await collectEvents(conv, token, {
				after: staticCursor,
				untilType: "turn.completed",
				timeoutMs: 300_000,
			});
			assert(
				turnEvents.some((e) => e.type === "turn.completed"),
				`full-stack turn completed (types: ${[...new Set(turnEvents.map((e) => e.type))].join(",") || "none"})`,
			);
			const r2Res = await req("POST", `/projects/${project.id}/releases`, {
				token,
				body: { notes: "e2e v3 rollback target" },
			});
			const r2Id = typeof r2Res.body?.id === "string" ? r2Res.body.id : null;
			assert(
				r2Res.status < 400 && r2Id !== null,
				`rollback target release created (${r2Res.status}${
					r2Res.status >= 400 ? ` ${JSON.stringify(r2Res.body).slice(0, 160)}` : ""
				})`,
			);
			const r2Release = r2Id === null ? null : await waitReleaseSettled(r2Id, token);
			assert(r2Release?.state === "active", `rollback target release active (state=${r2Release?.state})`);
			assert(r2Release?.artifactKind === "node", `rollback target is a node artifact (got ${r2Release?.artifactKind})`);
			await waitDeploymentOnline(project.id, token);
			const r2Served = await waitAppServing(`/apps/${staticSlug}/`, "NexBuild Mock Fullstack");
			assert(
				r2Served.status === 200 && r2Served.text.includes("NexBuild Mock Fullstack"),
				`r2 serves the full-stack artifact (${r2Served.status})`,
			);
			const r2Api = await waitAppJson(`/apps/${staticSlug}/api/hello`, (json) => typeof json?.message === "string");
			assert(
				r2Api.status === 200 && tryJson(r2Api.text)?.message?.includes("hello from NexBuild backend") === true,
				`r2 serves the backend (${r2Api.status})`,
			);
			// rollback to r1 through the admin deployment action, then the release-level fallback
			await waitNoInflight(rollbackDeploymentId, token);
			const redeployR1 = await req("POST", `/admin/deployments/${rollbackDeploymentId}/actions`, {
				token,
				body: { action: "deploy", releaseId: r1Id },
			});
			if (redeployR1.status >= 400) {
				console.log(
					`  note: admin action deploy(releaseId=r1) → ${redeployR1.status} ${JSON.stringify(redeployR1.body).slice(0, 120)}; falling back to POST /releases/{r1}/rollback`,
				);
				const releaseRollback = await req("POST", `/releases/${r1Id}/rollback`, { token });
				assert(
					releaseRollback.status < 400,
					`release rollback accepted (${releaseRollback.status}${
						releaseRollback.status >= 400 ? ` ${JSON.stringify(releaseRollback.body).slice(0, 160)}` : ""
					})`,
				);
			} else {
				ok(`admin action deploy(releaseId=r1) accepted (${redeployR1.status})`);
			}
			const backToR1 = await poll(
				() => projectDeployment(project.id, token),
				(d) =>
					d.observedState === "running" &&
					d.health === "healthy" &&
					(d.observedReleaseId === r1Id || d.activeReleaseId === r1Id),
				{ timeoutMs: 180_000 },
			);
			assert(
				backToR1?.observedReleaseId === r1Id || backToR1?.activeReleaseId === r1Id,
				`deployment converged back to r1 (active=${backToR1?.activeReleaseId} observed=${backToR1?.observedReleaseId})`,
			);
			const afterRollback = await waitAppServing(`/apps/${staticSlug}/`, "NexBuild Mock App");
			assert(
				afterRollback.status === 200 && afterRollback.text.includes("NexBuild Mock App"),
				`/apps/${staticSlug}/ content switched back to r1 (${afterRollback.status})`,
			);
			const afterRollbackApi = await fetchApp(`/apps/${staticSlug}/api/hello`);
			const staleBackend = tryJson(afterRollbackApi.text);
			assert(
				!(
					afterRollbackApi.status === 200 &&
					typeof staleBackend?.message === "string" &&
					staleBackend.message.includes("hello from NexBuild backend")
				),
				`the r2 backend is no longer served after rollback (${afterRollbackApi.status})`,
			);
			const rollbackCleanup = await req("POST", `/admin/deployments/${rollbackDeploymentId}/actions`, {
				token,
				body: { action: "remove", purgeVolume: true },
			});
			if (rollbackCleanup.status < 400) ok(`rollback deployment cleaned up (remove ${rollbackCleanup.status})`);
			else console.log(`  note: rollback deployment cleanup returned ${rollbackCleanup.status}`);
		}
	}
		step("v3 isolation: two projects published back-to-back own distinct app data directories");
		// ids are uuidv7, so two projects created inside the same ~65 s window share their first 8 hex
		// characters (the ms-timestamp prefix). The app data directory must NOT be derived from that
		// prefix: this step publishes two fresh projects back-to-back and asserts their host directories
		// differ. Read-only on purpose — the destructive purge-isolation case is covered by D1's smoke.
		if (skipContainers("app data isolation (needs two published deployments)")) {
			// process mode creates no deployments at all
		} else {
			const isoProjects = [];
			for (const tag of ["A", "B"]) {
				const created = await req("POST", "/projects", {
					token,
					// pinned light template (v4): the isolation drill must stay fast regardless of the platform default
					body: { prompt: `帮我创建一个简单的个人主页应用（隔离用例 ${tag}）`, name: `E2E 隔离 ${tag}`, templateKey: "web-app" },
				});
				const isoProject = created.body ?? {};
				assert(
					created.status < 400 && typeof isoProject.id === "string" && typeof isoProject.conversationId === "string",
					`isolation project ${tag} created (${created.status}${
						created.status >= 400 ? ` ${JSON.stringify(created.body).slice(0, 140)}` : ` ${isoProject.id}`
					})`,
				);
				isoProjects.push(isoProject);
				// the per-user quota allows one active turn: drain it before creating the next project
				if (typeof isoProject.conversationId === "string") {
					const drained = await collectEvents(isoProject.conversationId, token, {
						untilType: "turn.completed",
						timeoutMs: 300_000,
					});
					assert(
						drained.some((e) => e.type === "turn.completed"),
						`isolation project ${tag} first turn completed`,
					);
				}
			}
			const isoDeployments = [];
			for (const [index, isoProject] of isoProjects.entries()) {
				if (typeof isoProject.id !== "string") {
					isoDeployments.push(null);
					continue;
				}
				const releaseRes = await req("POST", `/projects/${isoProject.id}/releases`, {
					token,
					body: { notes: `e2e isolation ${index}` },
				});
				const releaseId = typeof releaseRes.body?.id === "string" ? releaseRes.body.id : null;
				assert(releaseRes.status < 400 && releaseId !== null, `isolation release ${index} created (${releaseRes.status})`);
				const settled = releaseId === null ? null : await waitReleaseSettled(releaseId, token);
				assert(settled?.state === "active", `isolation release ${index} active (state=${settled?.state})`);
				const online = await waitDeploymentOnline(isoProject.id, token);
				assert(
					online?.observedState === "running" && online?.health === "healthy",
					`isolation deployment ${index} running/healthy (observed=${online?.observedState} health=${online?.health})`,
				);
				isoDeployments.push(online ?? null);
			}
			const [isoA, isoB] = isoDeployments;
			const id8 = (project) => (typeof project?.id === "string" ? project.id.replaceAll("-", "").slice(0, 8) : "?");
			console.log(
				`  note: isolation id8 A=${id8(isoProjects[0])} B=${id8(isoProjects[1])} (equal prefix = the uuidv7 timestamp window was exercised)`,
			);
			const dirA = typeof isoA?.volumeName === "string" ? isoA.volumeName : null;
			const dirB = typeof isoB?.volumeName === "string" ? isoB.volumeName : null;
			assert(
				dirA !== null && dirA.startsWith("/") && dirB !== null && dirB.startsWith("/"),
				`both deployments expose an absolute app data directory (A=${dirA ?? "null"} B=${dirB ?? "null"})`,
			);
			assert(
				dirA !== null && dirB !== null && dirA !== dirB,
				`app data directories are distinct (A=${dirA ?? "null"} B=${dirB ?? "null"})`,
			);
			if (!skipCli("app data bind cross-check (docker inspect)")) {
				const bindSource = (containerName) =>
					dockerCli([
						"inspect",
						containerName,
						"--format",
						'{{range .Mounts}}{{if eq .Destination "/data"}}{{.Source}}{{end}}{{end}}',
					]).out;
				for (const [label, isoDeployment, expected] of [
					["A", isoA, dirA],
					["B", isoB, dirB],
				]) {
					const containerName = isoDeployment?.containerName;
					if (typeof containerName !== "string" || containerName === "") {
						skip(`isolation ${label}: containerName not observed`);
						continue;
					}
					const source = bindSource(containerName);
					assert(
						source !== "" && source === expected,
						`container ${containerName} /data bind Source matches its DTO directory (${source || "?"} vs ${expected ?? "?"})`,
					);
				}
				const [containerA, containerB] = [isoA?.containerName, isoB?.containerName];
				if (typeof containerA === "string" && typeof containerB === "string" && containerA !== "" && containerB !== "") {
					const sourceA = bindSource(containerA);
					const sourceB = bindSource(containerB);
					assert(
						sourceA !== "" && sourceB !== "" && sourceA !== sourceB,
						`docker inspect bind Sources differ (A=${sourceA || "?"} B=${sourceB || "?"})`,
					);
				}
			}
		}
		// ============ v3.5 defect round (specs/zhida/30-defect-backlog.md 验收) ============
		// B2 private-app access, B4 preview list, B5 unarchive, B6 admin q search, B1 egress.
		// Same discipline: every endpoint goes through req(), a missing route is one precise FAIL.
		let accessProjectId = null;
		let accessProjectSlug = null;
	
		step("v3.5 visibility: private app → anonymous 401, app-access token+cookie → 200, public → 200");
		{
			const created = await req("POST", "/projects", {
				token,
				// pinned light template (v4): the visibility matrix asserts the static "NexBuild Mock App" artifact
				body: { prompt: "帮我创建一个简单的个人主页应用（可见性用例）", name: "E2E 可见性", templateKey: "web-app" },
			});
			const visProject = created.body ?? {};
			assert(
				created.status < 400 && typeof visProject.id === "string" && typeof visProject.conversationId === "string",
				`visibility project created (${created.status}${
					created.status >= 400 ? ` ${JSON.stringify(created.body).slice(0, 140)}` : ` ${visProject.id}`
				})`,
			);
			if (typeof visProject.conversationId === "string") {
				const drained = await collectEvents(visProject.conversationId, token, {
					untilType: "turn.completed",
					timeoutMs: 300_000,
				});
				assert(drained.some((e) => e.type === "turn.completed"), "visibility project first turn completed");
			}
			if (typeof visProject.id === "string") {
				const releaseRes = await req("POST", `/projects/${visProject.id}/releases`, {
					token,
					body: { notes: "e2e v3.5 visibility" },
				});
				const releaseId = typeof releaseRes.body?.id === "string" ? releaseRes.body.id : null;
				assert(releaseRes.status < 400 && releaseId !== null, `visibility release created (${releaseRes.status})`);
				const settled = releaseId === null ? null : await waitReleaseSettled(releaseId, token);
				assert(settled?.state === "active", `visibility release active (state=${settled?.state})`);
				if (API_CONTAINERS) await waitDeploymentOnline(visProject.id, token);
				const slug = (await req("GET", `/projects/${visProject.id}`, { token })).body?.slug ?? null;
				assert(typeof slug === "string" && slug.length > 0, `visibility project slug available (${slug})`);
				accessProjectId = visProject.id;
				accessProjectSlug = slug;
				if (typeof slug === "string") {
					const anonPrivate = await fetchApp(`/apps/${slug}/`);
					assert(
						anonPrivate.status === 401,
						`anonymous /apps on a PRIVATE app → 401 (got ${anonPrivate.status}; body=${anonPrivate.text.slice(0, 120)})`,
					);
					const access = await req("GET", `/projects/${visProject.id}/app-access`, { token });
					const accessDto = access.body;
					const accessOk = assert(
						access.status < 400 && typeof accessDto?.url === "string" && accessDto.url.length > 0,
						`GET /projects/{id}/app-access returns a url (${access.status}${
							access.status >= 400 ? ` ${JSON.stringify(accessDto).slice(0, 140)}` : ` ${accessDto?.url}`
						})`,
					);
					assert(
						typeof accessDto?.expiresAt === "string" && !Number.isNaN(Date.parse(accessDto.expiresAt)),
						`app-access exposes a parseable expiresAt (${accessDto?.expiresAt})`,
					);
					if (accessOk) {
						const accessUrl = accessDto.url.startsWith("http") ? accessDto.url : `${API}${accessDto.url}`;
						const tokened = await fetch(accessUrl, { signal: AbortSignal.timeout(10_000) });
						const tokenedText = await tokened.text();
						const cookie = readSetCookie(tokened, "nb_app_access");
						assert(
							tokened.status === 200 && tokenedText.includes("NexBuild Mock App"),
							`tokenized app url serves the artifact anonymously (${tokened.status})`,
						);
						assert(
							cookie !== null,
							`tokenized app url sets the nb_app_access cookie (set-cookie=${JSON.stringify(
								tokened.headers.getSetCookie?.() ?? tokened.headers.get("set-cookie"),
							).slice(0, 140)})`,
						);
						if (cookie !== null) {
							const cookieOnly = await fetch(`${API}/apps/${slug}/`, {
								headers: { Cookie: `nb_app_access=${cookie}` },
								signal: AbortSignal.timeout(10_000),
							});
							const cookieText = await cookieOnly.text();
							assert(
								cookieOnly.status === 200 && cookieText.includes("NexBuild Mock App"),
								`cookie-only follow-up serves the artifact (${cookieOnly.status})`,
							);
						}
					}
				// The contract freezes updateVisibilityRequest but not one route spelling: try the
				// dedicated route first, then the generic project PATCH (same convention as v2 step 22).
				const setVisibility = async (visibility) => {
					const dedicated = await req("PATCH", `/projects/${visProject.id}/visibility`, {
						token,
						body: { visibility },
					});
					if (dedicated.status < 400) return { status: dedicated.status, route: "PATCH /visibility" };
					const generic = await req("PATCH", `/projects/${visProject.id}`, { token, body: { visibility } });
					return {
						status: generic.status,
						route:
							generic.status < 400
								? "PATCH /projects/:id"
								: `none (dedicated ${dedicated.status}, generic ${generic.status})`,
					};
				};
				const toPublic = await setVisibility("public");
				assert(toPublic.status < 400, `visibility=public accepted (${toPublic.status} via ${toPublic.route})`);
				const anonPublic = await fetchApp(`/apps/${slug}/`);
				assert(
					anonPublic.status === 200 && anonPublic.text.includes("NexBuild Mock App"),
					`anonymous /apps on a PUBLIC app → 200 (got ${anonPublic.status})`,
				);
				const toPrivate = await setVisibility("private");
				assert(toPrivate.status < 400, `visibility restored to private (${toPrivate.status} via ${toPrivate.route})`);
					const anonPrivateAgain = await fetchApp(`/apps/${slug}/`);
					assert(
						anonPrivateAgain.status === 401,
						`anonymous /apps is 401 again after restoring private (got ${anonPrivateAgain.status})`,
					);
				}
			}
		}
	
		step("v3.5 previews: GET /previews lists the run's previews with projectName, stop via the list path");
		{
			const listRes = await req("GET", "/previews", { token });
			const firstList = asList(listRes.body);
			assert(
				listRes.status < 400 && (Array.isArray(listRes.body) || Array.isArray(listRes.body?.items)),
				`GET /previews returns a list (${listRes.status}${
					listRes.status >= 400 ? ` ${JSON.stringify(listRes.body).slice(0, 140)}` : ` n=${firstList.length}`
				})`,
			);
			const openIds = new Set(openedPreviews);
			const listed = firstList.find((row) => openIds.has(row?.id)) ?? firstList[0] ?? null;
			if (listed === null) {
				// nothing active (all reaped): start one for the visibility project and re-list
				if (accessProjectId !== null) {
					const started = await req("POST", `/projects/${accessProjectId}/preview`, { token });
					const startedId = started.body?.id;
					if (started.status === 429) {
						skip(
							`preview list fallback: per-user preview quota is full (${JSON.stringify(started.body).slice(0, 120)})`,
						);
					} else {
						assert(
							(started.status === 200 || started.status === 202) && typeof startedId === "string",
							`preview started for the list check (${started.status})`,
						);
					}
					if (typeof startedId === "string") {
						openedPreviews.push(startedId);
						let ready = null;
						for (let i = 0; i < 45; i++) {
							await sleep(2000);
							ready = await req("GET", `/previews/${startedId}`, { token });
							if (ready.body?.state === "ready" || ready.body?.state === "failed") break;
						}
						assert(
							ready?.body?.state === "ready",
							`preview ready for the list check (state=${ready?.body?.state})`,
						);
						const relist = await req("GET", "/previews", { token });
						firstList.length = 0;
						firstList.push(...asList(relist.body));
					}
				}
			}
			const row = firstList.find((entry) => openIds.has(entry?.id)) ?? firstList[0] ?? null;
			assert(row !== null, `GET /previews returns at least one row (n=${firstList.length})`);
			if (row !== null) {
				assert(
					typeof row.projectName === "string" && row.projectName.length > 0,
					`preview row carries projectName (${row.projectName ?? "missing"})`,
				);
				assert(
					typeof row.state === "string" && ["starting", "ready", "stopped", "failed"].includes(row.state),
					`preview row carries the frozen state vocabulary (${row.state})`,
				);
				const stopRes = await req("POST", `/previews/${row.id}/stop`, { token });
				assert(stopRes.status < 400, `stop via the list path accepted (${stopRes.status})`);
				const stopped = await poll(
					() => req("GET", "/previews", { token }),
					(body) => {
						const rows = asList(body);
						return !rows.some((entry) => entry?.id === row.id && entry.state === "ready");
					},
					{ timeoutMs: 60_000, intervalMs: 3000 },
				);
				const after = asList(stopped).find((entry) => entry?.id === row.id);
				assert(
					after === undefined || after.state === "stopped" || after.state === "failed",
					`stopped preview leaves the active list or reports stopped (${after?.state ?? "absent"})`,
				);
			}
		}
	
		step("v3.5 conversations: archive → includeArchived=1 → unarchive → default list");
		{
			const archiveRes = await req("POST", `/conversations/${conv}/archive`, { token });
			assert(archiveRes.status < 400, `archive accepted (${archiveRes.status}${archiveRes.status >= 400 ? ` ${JSON.stringify(archiveRes.body).slice(0, 120)}` : ""})`);
			const withArchived = await req("GET", `/projects/${project.id}/conversations?includeArchived=1`, { token });
			const archivedRows = asList(withArchived.body);
			const archivedRow = archivedRows.find((row) => row?.id === conv);
			assert(
				withArchived.status < 400 && archivedRow !== undefined && archivedRow.archivedAt !== null && archivedRow.archivedAt !== undefined,
				`includeArchived=1 lists the archived conversation with archivedAt (${archivedRow?.archivedAt ?? "missing"})`,
			);
			const defaultList = await req("GET", `/projects/${project.id}/conversations`, { token });
			assert(
				!asList(defaultList.body).some((row) => row?.id === conv),
				"the archived conversation is hidden from the default list",
			);
			const unarchiveRes = await req("POST", `/conversations/${conv}/unarchive`, { token });
			assert(
				unarchiveRes.status < 400,
				`unarchive accepted (${unarchiveRes.status}${
					unarchiveRes.status >= 400 ? ` ${JSON.stringify(unarchiveRes.body).slice(0, 120)}` : ""
				})`,
			);
			const afterUnarchive = await req("GET", `/projects/${project.id}/conversations`, { token });
			assert(
				asList(afterUnarchive.body).some((row) => row?.id === conv),
				"the conversation is back in the default list after unarchive",
			);
			const afterArchivedFlag = asList(afterUnarchive.body).find((row) => row?.id === conv);
			if (afterArchivedFlag !== undefined) {
				assert(
					afterArchivedFlag.archivedAt === null || afterArchivedFlag.archivedAt === undefined,
					`unarchive clears archivedAt (${afterArchivedFlag.archivedAt ?? "null"})`,
				);
			}
		}

		step("v3.5 admin search: q filters /admin/deployments and /admin/releases by project name/slug");
		{
			const needle = (accessProjectSlug ?? "").slice(-6);
			if (needle.length < 3) {
				skip("admin q search: no usable slug fragment from the visibility project");
			} else {
				const depSearch = await req("GET", `/admin/deployments?q=${encodeURIComponent(needle)}&limit=50&offset=0`, { token });
				const depRows = Array.isArray(depSearch.body?.items) ? depSearch.body.items : [];
				const depOk = assert(
					depSearch.status < 400,
					`GET /admin/deployments?q=… accepted (${depSearch.status}${
						depSearch.status >= 400 ? ` ${JSON.stringify(depSearch.body).slice(0, 140)}` : ` n=${depRows.length}`
					})`,
				);
				if (depOk) {
					assert(
						depRows.length >= 1,
						`q=${needle} matches at least the visibility project's deployment (n=${depRows.length})`,
					);
					assert(
						depRows.every((row) =>
							`${row?.projectName ?? ""} ${row?.projectSlug ?? ""}`.toLowerCase().includes(needle.toLowerCase()),
						),
						`every returned deployment matches q=${needle} (${depRows
							.map((row) => row?.projectSlug ?? row?.projectName ?? "?")
							.join(",") || "none"})`,
					);
				}
				const relSearch = await req("GET", `/admin/releases?q=${encodeURIComponent(needle)}&limit=50&offset=0`, { token });
				const relRows = Array.isArray(relSearch.body?.items) ? relSearch.body.items : [];
				const relOk = assert(
					relSearch.status < 400,
					`GET /admin/releases?q=… accepted (${relSearch.status}${
						relSearch.status >= 400 ? ` ${JSON.stringify(relSearch.body).slice(0, 140)}` : ` n=${relRows.length}`
					})`,
				);
				if (relOk) {
					assert(relRows.length >= 1, `q=${needle} matches at least one release (n=${relRows.length})`);
					assert(
						relRows.every((row) =>
							`${row?.projectName ?? ""} ${row?.projectSlug ?? ""}`.toLowerCase().includes(needle.toLowerCase()),
						),
						`every returned release matches q=${needle} (${relRows
							.map((row) => row?.projectSlug ?? row?.projectName ?? "?")
							.join(",") || "none"})`,
					);
				}
				const noMatch = await req("GET", "/admin/deployments?q=zzz-no-such-project-zzz&limit=50&offset=0", { token });
				assert(
					noMatch.status < 400 && (noMatch.body?.items?.length ?? 0) === 0,
					`q with no match returns an empty page (n=${noMatch.body?.items?.length ?? "?"})`,
				);
			}
		}
	
		step("v3.5 egress: the worker container reaches the public internet (conditional)");
		{
			if (process.env.E2E_SKIP_EGRESS === "1") {
				skip("egress check [E2E_SKIP_EGRESS=1]");
			} else if (!EXTERNAL) {
				skip("egress check [self-spawned local variant has no worker container]");
			} else if (!CLI_CHECKS) {
				skip(`egress check [docker CLI unavailable: ${dockerProbe.reason}]`);
			} else {
				const hostOnline = await fetch("https://registry.npmjs.org/-/ping", { signal: AbortSignal.timeout(8000) })
					.then((res) => res.ok)
					.catch(() => false);
				if (!hostOnline) {
					skip("egress check [this host has no internet access]");
				} else {
					const container = process.env.E2E_EGRESS_CONTAINER ?? "nexbuild-worker-1";
					const probe = dockerCli(
						[
							"exec",
							container,
							"node",
							"-e",
							"fetch('https://registry.npmjs.org/-/ping').then((r) => { console.log('HTTP', r.status); process.exit(r.ok ? 0 : 1); }).catch((e) => { console.error(String(e)); process.exit(2); })",
						],
						{ timeoutMs: 30_000 },
					);
					assert(
						probe.code === 0 && /HTTP 200/.test(probe.out),
						`${container} reaches registry.npmjs.org (code=${probe.code} out=${probe.out.slice(0, 120)} err=${probe.err.slice(0, 140)})`,
					);
				}
			}
		}
		// ==================== v4 heavy full-stack (specs/zhida/40-fullstack-template.md §3 G4) ====================
		// Step 43: react-fullstack skeleton -> real preview (vite dev + express tsx + node:sqlite CRUD) ->
		// publish (tsc -> dist, omit-dev) -> /apps serves the BUILT React page + /api/tasks + SQLite persistence,
		// browsable through the 数据库 tab backend chain (data/files + data/sqlite/rows). Heavy by nature (npm
		// install react+antd / vite build / tsc): E2E_SKIP_HEAVY=1 skips it; it runs in BOTH variants by default
		// because process mode runs vite + tsx + tsc inside the worker too. Same discipline as above: non-throwing
		// req(), bounded polls with progress logging, and a diagnostics dump (build_log tail + preview error +
		// backend/package.json + deployment hints) on any FAIL.
		step("v4 heavy full-stack: react-fullstack skeleton → preview (vite+express+sqlite) → publish (tsc) → /apps + data/sqlite");
		{
			if (process.env.E2E_SKIP_HEAVY === "1") {
				skip("heavy full-stack step 43 [E2E_SKIP_HEAVY=1]");
			} else {
				const HV_PREVIEW_READY_MS = 720_000; // 12 min: npm install react+antd is the long pole
				const HV_RELEASE_ACTIVE_MS = 480_000; // 8 min: vite build + tsc + install --omit=dev
				const HV_TASKS_JSON_MS = 120_000; // backend cold start (tsx / node dist) + first CRUD
				const HV_PROGRESS_MS = 30_000;
				let hvProjectId = null;
				let hvMark = null; // preview-created task marker (lands in the workspace db)
				let hvAppMark = null; // apps-created task marker (lands in the published volume db)

				/** POST JSON to a preview/apps surface; returns {status,text,json} without throwing. */
				async function postApp(path, body, { timeoutMs = 20_000 } = {}) {
					const url = /^https?:\/\//.test(path) ? path : `${API}${path}`;
					const res = await fetch(url, {
						method: "POST",
						headers: { "Content-Type": "application/json", Accept: "application/json" },
						body: JSON.stringify(body),
						signal: AbortSignal.timeout(timeoutMs),
					});
					const text = await res.text();
					return { status: res.status, text, json: tryJson(text) };
				}
				/** True when a parsed /api/tasks body is array-like (bare array or {items|data|tasks}). */
				function isTasksJson(j) {
					return Array.isArray(j) || Array.isArray(j?.items) || Array.isArray(j?.data) || Array.isArray(j?.tasks);
				}
				/** Normalize a parsed /api/tasks body to an array. */
				function tasksArray(j) {
					if (Array.isArray(j)) return j;
					if (Array.isArray(j?.items)) return j.items;
					if (Array.isArray(j?.data)) return j.data;
					if (Array.isArray(j?.tasks)) return j.tasks;
					return [];
				}
				/** Create a task trying common field names (the skeleton route schema is not frozen in the harness). */
				async function createTask(basePath, marker) {
					let last = { status: 0, text: "" };
					for (const body of [
						{ title: marker },
						{ name: marker },
						{ title: marker, name: marker, description: marker, status: "open" },
					]) {
						last = await postApp(`${basePath}/api/tasks`, body);
						if (last.status >= 200 && last.status < 300) return { ok: true, status: last.status, text: last.text, sent: body };
					}
					return { ok: false, status: last.status, text: last.text, sent: null };
				}
				/** On FAIL: dump backend/package.json (mock-overwrite tell), preview error, build_log tail, deployment hints. */
				async function heavyDiag({ releaseId = null, previewId = null } = {}) {
					const pkg = await req("GET", `/projects/${hvProjectId}/files?path=backend/package.json`, { token });
					const pkgText = typeof pkg.body?.content === "string" ? pkg.body.content : JSON.stringify(pkg.body ?? null);
					console.error(`  [heavy diag] backend/package.json (${pkg.status}): ${pkgText.slice(0, 500)}`);
					console.error("  [heavy diag] tell: scripts.start should be `tsx src/server.ts` and scripts.build `tsc …`; if it is `node server.js` the mock provider overwrote the skeleton backend (see G4 report)");
					if (previewId !== null) {
						const pv = await req("GET", `/previews/${previewId}`, { token });
						console.error(`  [heavy diag] preview state=${pv.body?.state ?? "?"} error=${pv.body?.error ?? "-"}`);
					}
					if (releaseId !== null) {
						const rl = await req("GET", `/releases/${releaseId}`, { token });
						console.error(`  [heavy diag] release state=${rl.body?.state ?? "?"} artifactKind=${rl.body?.artifactKind ?? "-"} runtimeState=${rl.body?.runtimeState ?? "-"} runtimeError=${rl.body?.runtimeError ?? "-"}`);
						console.error(`  [heavy diag] build_log tail:\n${(rl.body?.buildLog ?? "").slice(-1500)}`);
					}
					const dep = await req("GET", `/projects/${hvProjectId}/deployment`, { token });
					if (dep.status < 400) {
						console.error(`  [heavy diag] deployment desired=${dep.body?.desiredState} observed=${dep.body?.observedState} health=${dep.body?.health} lastError=${dep.body?.lastError ?? "-"}`);
					}
				}

				// 43.1 create the react-fullstack project (the worker seeds the skeleton on the first turn).
				const hvCreate = await req("POST", "/projects", {
					token,
					// prompt 必须避开 mock 的全栈关键词（全栈|后端|接口|API），否则 mock 会覆写骨架文件
					body: { prompt: "做一个设备报修工单应用：工单列表、新建工单、状态流转（处理中/已完成）", templateKey: "react-fullstack", name: "E2E 全栈骨架" },
				});
				const hvProject = hvCreate.body ?? {};
				const hvCreated = assert(
					hvCreate.status < 400 && typeof hvProject.id === "string" && typeof hvProject.conversationId === "string",
					`react-fullstack project created (${hvCreate.status}${hvCreate.status >= 400 ? ` ${JSON.stringify(hvCreate.body).slice(0, 160)}` : ` ${hvProject.id}`})`,
				);
				if (!hvCreated) {
					skip("heavy chain: react-fullstack project not created (template missing/disabled pre-integration, or create failed) — remaining step-43 assertions skipped");
				} else {
					hvProjectId = hvProject.id;
					assert(hvProject.templateKey === "react-fullstack", `templateKey echoed on create (got ${hvProject.templateKey})`);

					// 43.2 first turn completes (skeleton seeded + the mock engine also writes its own files).
					const hvEvents = await collectEvents(hvProject.conversationId, token, { untilType: "turn.completed", timeoutMs: 300_000 });
					const hvTypes = hvEvents.map((e) => e.type);
					assert(hvTypes.includes("turn.completed"), `first turn completed (events=${hvEvents.length})`);
					const hvTurnFailed = hvEvents.find((e) => e.type === "turn.failed");
					assert(hvTurnFailed === undefined, hvTurnFailed ? `turn.failed: ${JSON.stringify(hvTurnFailed.payload).slice(0, 200)}` : "no turn.failed");

					// 43.3 file tree: skeleton-owned paths the mock engine never touches.
					const SKELETON_FILES = ["frontend/package.json", "frontend/src/pages/Tasks.tsx", "backend/src/server.ts", "backend/src/db.ts"];
					const hvFiles = asList(await mustReq("GET", `/projects/${hvProjectId}/files`, { token }));
					const hvPaths = hvFiles.map((f) => f.path);
					for (const p of SKELETON_FILES) assert(hvPaths.includes(p), `skeleton file present: ${p}`);

					// 43.4 preview: POST -> poll ready (12 min) -> vite dev HTML -> /api/tasks JSON array -> write path.
					const hvPreviewRes = await req("POST", `/projects/${hvProjectId}/preview`, { token });
					const hvPreviewId = typeof hvPreviewRes.body?.id === "string" ? hvPreviewRes.body.id : null;
					assert(
						(hvPreviewRes.status === 200 || hvPreviewRes.status === 202) && hvPreviewId !== null,
						`heavy preview start accepted (${hvPreviewRes.status}${hvPreviewRes.status >= 400 ? ` ${JSON.stringify(hvPreviewRes.body).slice(0, 160)}` : ""})`,
					);
					if (hvPreviewId !== null) openedPreviews.push(hvPreviewId);
					let hvPreview = null;
					if (hvPreviewId !== null) {
						const startedAt = Date.now();
						let lastLog = startedAt;
						const deadline = startedAt + HV_PREVIEW_READY_MS;
						while (Date.now() < deadline) {
							await sleep(3000);
							const r = await req("GET", `/previews/${hvPreviewId}`, { token });
							if (r.status < 400) hvPreview = r.body;
							const st = hvPreview?.state;
							if (Date.now() - lastLog >= HV_PROGRESS_MS) {
								console.log(`  [heavy preview] state=${st ?? "?"} elapsed=${Math.round((Date.now() - startedAt) / 1000)}s (budget ${HV_PREVIEW_READY_MS / 1000}s)`);
								lastLog = Date.now();
							}
							if (st === "ready" || st === "failed") break;
						}
					}
					const hvPreviewReady = assert(hvPreview?.state === "ready", `heavy preview ready (state=${hvPreview?.state ?? "?"} err=${hvPreview?.error ?? ""})`);
					if (!hvPreviewReady) await heavyDiag({ previewId: hvPreviewId });
					if (hvPreview?.state === "ready") {
						const hvPreviewBase = (hvPreview.url ?? `/preview/${hvPreviewId}/`).replace(/\/+$/, "");
						const hvFront = await fetchApp(`${hvPreviewBase}/`);
						const hvViteMarker = /\/@vite\/|@vite\/client|\/src\/main\.tsx/.test(hvFront.text);
						assert(hvFront.status === 200 && hvViteMarker, `preview serves the vite dev page (${hvFront.status}; vite marker=${hvViteMarker})`);
						// /api/tasks -> 200 JSON array (skeleton express + node:sqlite CRUD; retry while tsx cold-starts).
						let hvTasks = await fetchApp(`${hvPreviewBase}/api/tasks`);
						const hvTasksDeadline = Date.now() + HV_TASKS_JSON_MS;
						while (!(hvTasks.status === 200 && isTasksJson(tryJson(hvTasks.text))) && Date.now() < hvTasksDeadline) {
							await sleep(3000);
							hvTasks = await fetchApp(`${hvPreviewBase}/api/tasks`);
						}
						const hvTasksJson = tryJson(hvTasks.text);
						const hvTasksArr = tasksArray(hvTasksJson);
						const hvTasksOk = assert(
							hvTasks.status === 200 && isTasksJson(hvTasksJson),
							`preview GET /api/tasks → 200 JSON array (${hvTasks.status}; n=${hvTasksArr.length} body=${hvTasks.text.slice(0, 120)})`,
						);
						if (!hvTasksOk) await heavyDiag({ previewId: hvPreviewId });
						// POST a task then GET the list: proves the SQLite write path inside the preview.
						hvMark = `E2E-heavy-prev-${Date.now().toString(36)}`;
						const hvCreatedTask = await createTask(hvPreviewBase, hvMark);
						assert(hvCreatedTask.ok, `preview POST /api/tasks created a task (${hvCreatedTask.status} sent=${JSON.stringify(hvCreatedTask.sent)} body=${hvCreatedTask.text.slice(0, 120)})`);
						const hvListAfter = await fetchApp(`${hvPreviewBase}/api/tasks`);
						const hvListArr = tasksArray(tryJson(hvListAfter.text));
						const hvListBlob = JSON.stringify(hvListArr);
						assert(
							hvListArr.length > hvTasksArr.length || hvListBlob.includes(hvMark),
							`preview list reflects the created task (n ${hvTasksArr.length}→${hvListArr.length}; markerFound=${hvListBlob.includes(hvMark)})`,
						);
					}

					// 43.5 publish: POST releases -> poll active (8 min) -> artifactKind=node -> runtime/deployment online.
					const hvRelRes = await req("POST", `/projects/${hvProjectId}/releases`, { token, body: { notes: "e2e v4 heavy full-stack" } });
					const hvRelId = typeof hvRelRes.body?.id === "string" ? hvRelRes.body.id : null;
					assert(
						hvRelRes.status < 400 && hvRelId !== null,
						`heavy release created (${hvRelRes.status}${hvRelRes.status >= 400 ? ` ${JSON.stringify(hvRelRes.body).slice(0, 160)}` : ` ${hvRelRes.body?.version}`})`,
					);
					const hvRelease = hvRelId === null ? null : await waitReleaseSettled(hvRelId, token, HV_RELEASE_ACTIVE_MS);
					const hvActive = assert(hvRelease?.state === "active", `heavy release active (state=${hvRelease?.state ?? "?"} log=${(hvRelease?.buildLog ?? "").slice(-200)})`);
					if (!hvActive) await heavyDiag({ releaseId: hvRelId });
					assert(hvRelease?.artifactKind === "node", `heavy release artifactKind=node (got ${hvRelease?.artifactKind ?? "?"})`);
					const hvPublic = await makeProjectPublic(hvProjectId, token);
					assert(hvPublic.status < 400, `heavy project switched to public for anonymous serving (${hvPublic.status} via ${hvPublic.route})`);
					if (API_CONTAINERS) {
						const hvDep = await waitDeploymentOnline(hvProjectId, token, 240_000);
						const hvDepOk = assert(
							hvDep?.observedState === "running" && hvDep?.health === "healthy",
							`docker: deployment running/healthy (observed=${hvDep?.observedState ?? "?"} health=${hvDep?.health ?? "?"} container=${hvDep?.containerName ?? "-"})`,
						);
						if (!hvDepOk) await heavyDiag({ releaseId: hvRelId });
					} else {
						let hvRt = hvRelease;
						for (let i = 0; hvRelId !== null && i < 90 && hvRt?.runtimeState !== "running"; i++) {
							if (hvRt?.runtimeState === "failed" || hvRt?.runtimeState === "stopped") break;
							await sleep(2000);
							hvRt = await mustReq("GET", `/releases/${hvRelId}`, { token });
						}
						const hvRtOk = assert(
							hvRt?.runtimeState === "running",
							`process: release runtimeState=running (state=${hvRt?.runtimeState ?? "?"} port=${hvRt?.runtimePort ?? "-"} err=${hvRt?.runtimeError ?? ""})`,
						);
						if (!hvRtOk) await heavyDiag({ releaseId: hvRelId });
					}

					// 43.6 /apps serves the BUILT React page (assets/ refs, NOT the vite dev marker) + /api/tasks + write path.
					const hvSlug = (await mustReq("GET", `/projects/${hvProjectId}`, { token })).slug;
					const hvAppFront = API_CONTAINERS
						? await waitAppServing(`/apps/${hvSlug}/`, "assets/", { timeoutMs: 180_000 })
						: await fetchApp(`/apps/${hvSlug}/`);
					const hvBuilt =
						hvAppFront.status === 200 &&
						/assets\//.test(hvAppFront.text) &&
						!/@vite\/client|\/@vite\//.test(hvAppFront.text) &&
						!/\/src\/main\.tsx/.test(hvAppFront.text);
					const hvBuiltOk = assert(hvBuilt, `GET /apps/${hvSlug}/ serves the BUILT React page (assets/ ref, no vite dev marker) (${hvAppFront.status})`);
					if (!hvBuiltOk) await heavyDiag({ releaseId: hvRelId });
					const hvAppApi = API_CONTAINERS
						? await waitAppJson(`/apps/${hvSlug}/api/tasks`, (j) => isTasksJson(j), { timeoutMs: HV_TASKS_JSON_MS })
						: await fetchApp(`/apps/${hvSlug}/api/tasks`);
					const hvAppApiOk = assert(
						hvAppApi.status === 200 && isTasksJson(tryJson(hvAppApi.text)),
						`GET /apps/${hvSlug}/api/tasks → 200 JSON (${hvAppApi.status} body=${hvAppApi.text.slice(0, 120)})`,
					);
					if (!hvAppApiOk) await heavyDiag({ releaseId: hvRelId });
					hvAppMark = `E2E-heavy-app-${Date.now().toString(36)}`;
					const hvAppCreated = await createTask(`/apps/${hvSlug}`, hvAppMark);
					assert(hvAppCreated.ok, `POST /apps/${hvSlug}/api/tasks created a task (${hvAppCreated.status} sent=${JSON.stringify(hvAppCreated.sent)} body=${hvAppCreated.text.slice(0, 120)})`);

					// 43.7 数据库 tab backend chain: data/files lists the app sqlite (docker: the volume dir is
					//      deploy/data/apps/{sha256(projectId)[:16]}); data/sqlite/rows reads the created task back.
					const hvHash16 = createHash("sha256").update(hvProjectId).digest("hex").slice(0, 16);
					const hvDataFiles = await req("GET", `/projects/${hvProjectId}/data/files`, { token });
					const hvDataList = Array.isArray(hvDataFiles.body?.files) ? hvDataFiles.body.files : [];
					const hvSqlite = hvDataList.find((f) => f?.kind === "sqlite" || /\.(db|sqlite|sqlite3)$/.test(f?.path ?? ""));
					const hvDataOk = assert(
						hvDataFiles.status < 400 && hvSqlite !== undefined,
						`data/files lists the app sqlite (${hvDataFiles.status}; source=${hvDataFiles.body?.source ?? "?"} files=${hvDataList.map((f) => f?.path).join(",") || "none"})`,
					);
					if (!hvDataOk) await heavyDiag({ releaseId: hvRelId });
					if (hvDataFiles.body?.source === "volume") {
						assert(
							typeof hvDataFiles.body?.volumeName === "string" && hvDataFiles.body.volumeName.includes(hvHash16),
							`docker: app data volume dir uses sha256(projectId)[:16] (${hvDataFiles.body?.volumeName ?? "?"} ~ ${hvHash16})`,
						);
					} else {
						console.log(`  note: data/files source=${hvDataFiles.body?.source ?? "?"} (process mode reads the workspace draft db; the published-runtime db is proven by the /apps write path above); expected hash16=${hvHash16}`);
					}
					if (hvSqlite !== undefined) {
						const hvTables = await req("GET", `/projects/${hvProjectId}/data/sqlite?path=${encodeURIComponent(hvSqlite.path)}`, { token });
						const hvTableList = Array.isArray(hvTables.body?.tables) ? hvTables.body.tables : [];
						const hvTaskTable = hvTableList.find((t) => /task/i.test(t?.name ?? "")) ?? hvTableList[0];
						assert(hvTables.status < 400 && hvTaskTable !== undefined, `data/sqlite lists tables (${hvTables.status}; tables=${hvTableList.map((t) => t?.name).join(",") || "none"})`);
						if (hvTaskTable !== undefined) {
							const hvRows = await req("GET", `/projects/${hvProjectId}/data/sqlite/rows?path=${encodeURIComponent(hvSqlite.path)}&table=${encodeURIComponent(hvTaskTable.name)}`, { token });
							const hvRowList = Array.isArray(hvRows.body?.rows) ? hvRows.body.rows : [];
							const hvRowBlob = JSON.stringify(hvRowList);
							const hvMarkers = [hvMark, hvAppMark].filter((m) => typeof m === "string" && m.length > 0);
							assert(
								hvRows.status < 400 && hvRowList.length > 0,
								`data/sqlite/rows returns rows (${hvRows.status}; table=${hvTaskTable.name} n=${hvRowList.length} cols=${(hvRows.body?.columns ?? []).join(",")})`,
							);
							assert(
								hvMarkers.some((m) => hvRowBlob.includes(m)),
								`created task visible via data/sqlite/rows (markers=${hvMarkers.join(",") || "none"})`,
							);
						}
					}
				}
			}
		}
} catch (err) {
	fail(`EXCEPTION: ${err?.stack ?? err}`);
	if (api.__logs) console.error("--- api logs (tail) ---\n" + api.__logs().slice(-3000));
	if (worker.__logs) console.error("--- worker logs (tail) ---\n" + worker.__logs().slice(-3000));
} finally {
	console.log(
		`\n==== E2E RESULT: ${failures === 0 ? "PASS" : `FAIL (${failures})`} | steps ${stepNo} | skips ${skips} | workspaces ${WORKSPACES} | releases ${RELEASES}`,
	);
	if (failures === 0 && !process.env.E2E_KEEP) {
		rmSync(WORKSPACES, { recursive: true, force: true });
		rmSync(RELEASES, { recursive: true, force: true });
	}
	// best-effort: release preview leases this run opened (keeps the quota reusable on reruns)
	for (const previewId of openedPreviews) {
		try {
			await fetch(`${API}/api/v1/previews/${previewId}/stop`, {
				method: "POST",
				headers: { Authorization: `Bearer ${adminToken ?? ""}`, "Idempotency-Key": randomUUID(), Accept: "application/json" },
				signal: AbortSignal.timeout(8000),
			});
		} catch {
			// ignored: the idle reaper releases it eventually
		}
	}
	cleanup();
	await sleep(800);
	process.exit(failures === 0 ? 0 : 1);
}
