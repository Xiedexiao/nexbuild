// Integration test for the app runtime image's serve.mjs (plain JS, so it is driven as a child
// process instead of imported).
//
// Regression (D5 defect): readiness was only refreshed inside the /health/ready handler, while the
// container healthcheck and the deployer's health gate poll /health/live — so a freshly deployed
// full-stack container reported "healthy" while every /api/* request answered 503
// APP_BACKEND_UNAVAILABLE until something probed /health/ready once.
import { type ChildProcess, spawn } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, test } from "vitest";

const SERVE_ENTRY = fileURLToPath(new URL("../../../deploy/app-runtime/serve.mjs", import.meta.url));

let child: ChildProcess | null = null;
let workDir: string | null = null;

/** Ask the OS for a free port (fixed port ranges collide with leftovers from earlier runs). */
function freePort(): Promise<number> {
	return new Promise((resolve, reject) => {
		const probe = createServer();
		probe.once("error", reject);
		probe.listen(0, "127.0.0.1", () => {
			const address = probe.address();
			const port = typeof address === "object" && address !== null ? address.port : 0;
			probe.close(() => (port === 0 ? reject(new Error("no free port")) : resolve(port)));
		});
	});
}

function startRuntime(options: {
	backendDelayMs: number | null;
	port: number;
	backendPort: number;
	/** readiness poll interval; a huge value isolates the lazy /api probe */
	readyPollMs?: number;
	/** extra env for the serve.mjs process itself (e.g. DATA_DIR passthrough checks) */
	extraEnv?: Record<string, string>;
	/** replaces the generated delayed backend with a custom server.js source */
	backendSource?: string;
	/** simulate a compiled TS artifact: entry comes from manifest.json (server/dist/server.js), SERVER_ENTRY env is NOT set */
	compiledManifest?: boolean;
}): string {
	workDir = mkdtempSync(join(tmpdir(), "nb-serve-"));
	mkdirSync(join(workDir, "static"), { recursive: true });
	mkdirSync(join(workDir, "server"), { recursive: true });
	writeFileSync(join(workDir, "static", "index.html"), "<html><body>APP</body></html>");
	const backendRelPath =
		options.compiledManifest === true ? join("server", "dist", "server.js") : join("server", "server.js");
	if (options.compiledManifest === true) {
		mkdirSync(join(workDir, "server", "dist"), { recursive: true });
		writeFileSync(
			join(workDir, "manifest.json"),
			JSON.stringify({
				kind: "node",
				entry: "server/dist/server.js",
				staticDir: "static",
				serverDir: "server",
				startCommand: "node dist/server.js",
			}),
		);
	}
	if (options.backendSource !== undefined) {
		writeFileSync(join(workDir, backendRelPath), options.backendSource);
	} else if (options.backendDelayMs !== null) {
		writeFileSync(
			join(workDir, backendRelPath),
			[
				'const http = require("node:http");',
				`const delay = ${options.backendDelayMs};`,
				"const port = Number(process.env.PORT);",
				"setTimeout(() => {",
				'  http.createServer((req, res) => { res.writeHead(200, {"content-type":"application/json"}); res.end(JSON.stringify({ ok: true, path: req.url })); })',
				'    .listen(port, "127.0.0.1", () => console.log("late backend listening"));',
				"}, delay);",
			].join("\n"),
		);
	}
	const runtimeEnv: Record<string, string> = {
		...options.extraEnv,
		PORT: String(options.port),
		BACKEND_PORT: String(options.backendPort),
		STATIC_DIR: join(workDir, "static"),
		BACKEND_READY_POLL_MS: String(options.readyPollMs ?? 100),
	};
	if (options.compiledManifest === true) runtimeEnv.APP_MANIFEST = join(workDir, "manifest.json");
	else runtimeEnv.SERVER_ENTRY = join(workDir, "server", "server.js");
	child = spawn(process.execPath, [SERVE_ENTRY], {
		// its own process group so the spawned backend cannot outlive a failed test
		detached: true,
		env: { ...process.env, ...runtimeEnv },
		stdio: ["ignore", "pipe", "pipe"],
	});
	child.stdout?.on("data", () => undefined);
	child.stderr?.on("data", (chunk: Buffer) => process.stderr.write(`[serve] ${chunk.toString()}`));
	return `http://127.0.0.1:${options.port}`;
}

async function waitForHealth(base: string, timeoutMs = 8_000): Promise<Response> {
	const deadline = Date.now() + timeoutMs;
	for (;;) {
		try {
			const response = await fetch(`${base}/health/live`);
			if (response.ok) return response;
		} catch {
			// not listening yet
		}
		if (Date.now() > deadline) throw new Error("app runtime did not start listening");
		await new Promise((resolve) => setTimeout(resolve, 50));
	}
}

afterEach(async () => {
	const running = child;
	child = null;
	if (running?.pid !== undefined) {
		try {
			process.kill(-running.pid, "SIGTERM"); // graceful: serve.mjs stops the backend child too
		} catch {
			running.kill("SIGTERM");
		}
		await new Promise((resolve) => setTimeout(resolve, 300));
		try {
			process.kill(-running.pid, "SIGKILL");
		} catch {
			// already gone
		}
	}
	if (workDir !== null) rmSync(workDir, { recursive: true, force: true });
	workDir = null;
});

describe("serve.mjs backend readiness", () => {
	test("serves /api/* once the backend is up, with NO /health/ready call (startup probe)", async () => {
		const port = await freePort();
		const base = startRuntime({ backendDelayMs: 1_200, port, backendPort: port + 1 });
		await waitForHealth(base);
		// wait past the backend's own start delay; the startup probe (100ms in tests) must have
		// flipped readiness on its own — this is the request that used to 503 forever.
		await new Promise((resolve) => setTimeout(resolve, 2_000));
		const response = await fetch(`${base}/api/hello`);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ok: true, path: "/api/hello" });
	});

	test("lazy probe answers /api even when the periodic poll has not fired yet", async () => {
		const port = await freePort();
		// backend listens immediately, but the poll interval is effectively disabled: the only thing
		// that can flip readiness here is the proxy's own bounded attempt (contract item b)
		const base = startRuntime({ backendDelayMs: 0, port, backendPort: port + 1, readyPollMs: 60_000 });
		await waitForHealth(base);
		await new Promise((resolve) => setTimeout(resolve, 400)); // let the backend bind its port
		const response = await fetch(`${base}/api/hello`);
		expect(response.status).toBe(200);
		expect(await response.json()).toMatchObject({ ok: true, path: "/api/hello" });
	});

	test("keeps liveness semantics while the backend is still starting (health/live 200, /api 503 retryable)", async () => {
		const port = await freePort();
		const base = startRuntime({ backendDelayMs: 6_000, port, backendPort: port + 1 });
		const health = await waitForHealth(base);
		const body = (await health.json()) as { status: string; backend: string };
		expect(body.status).toBe("ok");
		expect(body.backend).toBe("down");
		const response = await fetch(`${base}/api/hello`);
		expect(response.status).toBe(503);
		const payload = (await response.json()) as { error: { code: string; retryable: boolean } };
		expect(payload.error).toMatchObject({ code: "APP_BACKEND_UNAVAILABLE", retryable: true });
	});

	test("static + SPA fallback stay independent of backend readiness", async () => {
		const port = await freePort();
		const base = startRuntime({ backendDelayMs: 6_000, port, backendPort: port + 1 });
		await waitForHealth(base);
		const index = await fetch(`${base}/`, { headers: { accept: "text/html" } });
		expect(index.status).toBe(200);
		expect(await index.text()).toContain("APP");
		const route = await fetch(`${base}/dashboard/deep`, { headers: { accept: "text/html" } });
		expect(route.status).toBe(200);
	});
});

// v4 §3-G3: published full-stack apps persist to DATA_DIR (SQLite at DATA_DIR/app.db). serve.mjs
// builds the child env from a DENYLIST copy of process.env (not a whitelist), so DATA_DIR must
// reach the backend child untouched while platform secrets stay out.
interface EchoEnvPayload {
	dataDir: string | null;
	port: string | null;
	jwtSecret: string | null;
	nbToken: string | null;
}

describe("serve.mjs backend child env (DATA_DIR passthrough)", () => {
	test("backend child sees DATA_DIR and its internal PORT; denied keys stay out", async () => {
		const port = await freePort();
		const dataDir = join(tmpdir(), "nb-app-data-dir-check");
		const base = startRuntime({
			backendDelayMs: null,
			port,
			backendPort: port + 1,
			extraEnv: { DATA_DIR: dataDir, JWT_SECRET: "must-not-leak", NB_INTERNAL_TOKEN: "must-not-leak" },
			backendSource: [
				'const http = require("node:http");',
				"const port = Number(process.env.PORT);",
				"http.createServer((req, res) => {",
				'  res.writeHead(200, {"content-type":"application/json"});',
				"  res.end(JSON.stringify({",
				"    dataDir: process.env.DATA_DIR ?? null,",
				"    port: process.env.PORT ?? null,",
				"    jwtSecret: process.env.JWT_SECRET ?? null,",
				"    nbToken: process.env.NB_INTERNAL_TOKEN ?? null,",
				"  }));",
				"})",
				'  .listen(port, "127.0.0.1", () => console.log("echo backend listening"));',
			].join("\n"),
		});
		await waitForHealth(base);
		// the echo backend binds immediately and the startup probe (100ms) flips readiness; retry
		// briefly so the first /api request cannot race the child's port bind.
		const deadline = Date.now() + 8_000;
		let payload: EchoEnvPayload | null = null;
		for (;;) {
			const response = await fetch(`${base}/api/env`);
			if (response.status === 200) {
				payload = (await response.json()) as EchoEnvPayload;
				break;
			}
			if (Date.now() > deadline) throw new Error("echo backend never became ready");
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		expect(payload?.dataDir).toBe(dataDir);
		// the child's PORT is the internal backend port, never the container port
		expect(payload?.port).toBe(String(port + 1));
		expect(payload?.jwtSecret).toBeNull();
		expect(payload?.nbToken).toBeNull();
	});
});

describe("manifest-driven backend entry (compiled TS artifacts)", () => {
	test("spawns server/dist/server.js resolved from manifest.json without SERVER_ENTRY env", async () => {
		const port = await freePort();
		const backendPort = await freePort();
		const base = startRuntime({ backendDelayMs: 0, port, backendPort, compiledManifest: true });
		await waitForHealth(base);
		// live answers 200 immediately; poll until the readiness probe flips the backend to "up"
		const deadline = Date.now() + 8_000;
		let backendState = "down";
		while (Date.now() < deadline) {
			const live = await fetch(`${base}/health/live`);
			backendState = ((await live.json()) as { backend: string }).backend;
			if (backendState === "up") break;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		expect(backendState).toBe("up");
		const api = await fetch(`${base}/api/tasks`);
		expect(api.status).toBe(200);
		const body = (await api.json()) as { ok: boolean; path: string };
		expect(body.ok).toBe(true);
		expect(body.path).toBe("/api/tasks");
	});
});
