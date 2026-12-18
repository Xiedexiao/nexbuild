// @nexbuild/platform-server — Fastify control-plane entrypoint.
// Boot: env -> pg/redis connect (fail fast) -> drizzle migrations -> seed -> build app ->
// listen 0.0.0.0:PORT -> graceful shutdown on SIGTERM/SIGINT (SSE streams, app, queues,
// redis, pool).
import { buildApp } from "./app.ts";
import { loadConfig } from "./config.ts";
import { createRuntime } from "./db/connect.ts";
import { runMigrations } from "./db/migrate.ts";
import { seed } from "./db/seed.ts";
import "./types.ts";

const SHUTDOWN_GRACE_MS = 10_000;

async function main(): Promise<void> {
	const config = loadConfig();
	const bootLog = {
		info: (message: string) => console.log(`[boot] ${message}`),
		warn: (message: string) => console.warn(`[boot] ${message}`),
		error: (message: string) => console.error(`[boot] ${message}`),
	};

	const runtime = createRuntime(config);

	// fail fast when infrastructure is unreachable
	await runtime.healthFailFast();

	await runMigrations(runtime.handle);
	await seed(runtime.handle.db, config, bootLog);

	const app = buildApp(runtime.deps);
	await app.listen({ host: config.host, port: config.port });
	app.log.info(
		{ port: config.port, publicBaseUrl: config.publicBaseUrl, workerHost: config.workerHost },
		"platform-server ready",
	);

	let shuttingDown = false;
	async function shutdown(signal: string): Promise<void> {
		if (shuttingDown) return;
		shuttingDown = true;
		app.log.info({ signal }, "shutting down");
		const forceExit = setTimeout(() => {
			app.log.error("graceful shutdown timed out; forcing exit");
			process.exit(1);
		}, SHUTDOWN_GRACE_MS);
		forceExit.unref();
		try {
			runtime.deps.sseRegistry.closeAll();
			await app.close();
			await runtime.close();
		} catch (error) {
			app.log.error({ err: error }, "error during shutdown");
			process.exit(1);
		}
		clearTimeout(forceExit);
		process.exit(0);
	}
	process.on("SIGTERM", () => void shutdown("SIGTERM"));
	process.on("SIGINT", () => void shutdown("SIGINT"));
}

main().catch((error: unknown) => {
	console.error("[boot] fatal:", error);
	process.exit(1);
});
