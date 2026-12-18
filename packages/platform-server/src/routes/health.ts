// Liveness/readiness probes. Mounted twice (app.ts): at the root path per ws2-server.md and
// under /api/v1 because the compose healthcheck and the runbook curl /api/v1/health/live.
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";

export function healthRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/health/live", async () => {
			return { ok: true, service: "platform-server", time: new Date().toISOString() };
		});

		app.get("/health/ready", async (request, reply) => {
			let postgresOk = false;
			let redisOk = false;
			let postgresError: string | null = null;
			let redisError: string | null = null;
			try {
				await deps.health.db();
				postgresOk = true;
			} catch (error) {
				postgresError = error instanceof Error ? error.message : String(error);
			}
			try {
				await deps.health.redis();
				redisOk = true;
			} catch (error) {
				redisError = error instanceof Error ? error.message : String(error);
			}
			const body = {
				ok: postgresOk && redisOk,
				postgres: postgresOk,
				redis: redisOk,
				postgresError,
				redisError,
				time: new Date().toISOString(),
			};
			request.log.debug({ postgresOk, redisOk }, "health ready probe");
			return reply.code(body.ok ? 200 : 503).send(body);
		});
	};
}
