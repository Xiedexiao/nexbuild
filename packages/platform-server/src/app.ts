// Fastify app assembly: CORS, error handler, auth + idempotency hooks under /api/v1,
// root-level health, preview reverse proxy and public /apps artifact serving.
// Health is mounted twice: root path (ws2-server.md) and /api/v1/health (compose healthcheck
// + integration runbook curl http://…/api/v1/health/live).
import { randomUUID } from "node:crypto";
import cors from "@fastify/cors";
import type { FastifyInstance, FastifyServerOptions } from "fastify";
import Fastify from "fastify";
import { appsRoutes } from "./apps/serve.ts";
import type { AppDeps } from "./deps.ts";
import { createAuthHook } from "./lib/auth.ts";
import { registerDesktopPublishSync } from "./lib/desktop-publish-sync.ts";
import { registerErrorHandler } from "./lib/errors.ts";
import { idempotencyOnSend } from "./lib/idempotency.ts";
import { registerNewapiAutoSync } from "./lib/newapi-auto-sync.ts";
import { assertApiRateAllowed } from "./lib/ratelimit.ts";
import { registerPreviewProxy } from "./proxy/preview.ts";
import { adminRoutes } from "./routes/admin/index.ts";
import { appAccessRoutes } from "./routes/app-access.ts";
import { authRoutes } from "./routes/auth.ts";
import { conversationRoutes } from "./routes/conversations.ts";
import { dataRoutes } from "./routes/data.ts";
import { deploymentRoutes } from "./routes/deployment.ts";
import { exportRoutes } from "./routes/exports.ts";
import { galleryRoutes } from "./routes/gallery.ts";
import { healthRoutes } from "./routes/health.ts";
import { interactionRoutes } from "./routes/interactions.ts";
import { internalAppGrantsRoutes } from "./routes/internal-app-grants.ts";
import { internalDesktopRoutes } from "./routes/internal-desktop.ts";
import { modelRoutes } from "./routes/models.ts";
import { previewRoutes } from "./routes/previews.ts";
import { projectRoutes } from "./routes/projects.ts";
import { publicRoutes } from "./routes/public.ts";
import { releaseRoutes } from "./routes/releases.ts";
import { snapshotRoutes } from "./routes/snapshots.ts";
import { templateRoutes } from "./routes/templates.ts";
import { turnRoutes } from "./routes/turns.ts";

export interface BuildAppOptions {
	/** Override the fastify logger (tests pass false). */
	logger?: FastifyServerOptions["logger"];
}

/**
 * Baseline security response headers (00-architecture.md §10). nginx already sets
 * X-Content-Type-Options and the /preview `frame-ancestors` CSP; these cover traffic that reaches
 * the api directly. Deliberately NOT setting X-Frame-Options/CSP frame-ancestors here: /apps/* and
 * /preview/* are meant to be framed same-origin, and cache-control is owned by the artifact server
 * (immutable for hashed assets, no-cache for the SPA entry).
 */
function registerSecurityHeaders(app: FastifyInstance): void {
	app.addHook("onRequest", async (request, reply) => {
		void reply.header("x-content-type-options", "nosniff");
		void reply.header("referrer-policy", "no-referrer");
		// Echo the trace id so a client or an upstream proxy can correlate its own logs with ours.
		void reply.header("x-request-id", request.id);
	});
}

export function buildApp(deps: AppDeps, options: BuildAppOptions = {}): FastifyInstance {
	// A hop budget, not `true`. `trustProxy: true` trusts every X-Forwarded-For entry, so a client that
	// can reach the api port directly forges the header and gets a fresh rate-limit bucket on every
	// request. Fastify 5's types take boolean | string | string[] | predicate (not a bare count), so
	// the budget is expressed as proxy-addr's trust predicate: trust the first N hops counting from
	// the socket peer. N=1 means "one reverse proxy in front", which is the compose/HA topology.
	const hops = deps.config.trustProxyHops;
	const trustProxy: boolean | ((addr: string, index: number) => boolean) =
		hops > 0 ? (_addr: string, index: number) => index < hops : false;
	const app = Fastify({
		logger: options.logger ?? { level: deps.config.logLevel },
		trustProxy,
		bodyLimit: 4 * 1024 * 1024,
		routerOptions: { ignoreTrailingSlash: true },
		// Propagate an upstream trace id when present so one request can be followed across the LB,
		// nginx and every api replica; Fastify's default `req-N` counter collides across replicas.
		genReqId: (request) => {
			const forwarded = request.headers["x-request-id"];
			if (typeof forwarded === "string" && forwarded.length > 0 && forwarded.length <= 200) return forwarded;
			return randomUUID();
		},
	});

	// An explicit allowlist is required for a multi-origin deployment: `origin: true` reflects any
	// Origin back with credentials:true, which lets any site issue credentialed cross-origin reads.
	// Empty list = the single-host behaviour (reflect), so existing installs are unaffected.
	// Methods: the full REST set, not the plugin default (GET,HEAD,POST) — the sandboxed preview
	// iframe is an opaque origin whose preflights are answered here, and generated apps may use
	// PUT/PATCH/DELETE against their own backend through the preview proxy.
	void app.register(cors, {
		origin: deps.config.corsOrigins.length > 0 ? deps.config.corsOrigins : true,
		credentials: true,
		methods: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE"],
		exposedHeaders: ["idempotent-replayed", "retry-after"],
	});
	registerErrorHandler(app);
	registerSecurityHeaders(app);

	// Metrics. onResponse runs after the payload is flushed, so the duration covers the whole request;
	// routeOptions.url is the registered route template (see lib/metrics.ts for why that matters).
	app.addHook("onResponse", (request, reply, done) => {
		deps.metrics.observeRequest(
			request.routeOptions?.url ?? "unmatched",
			request.method,
			reply.statusCode,
			reply.elapsedTime / 1000,
		);
		done();
	});

	// root-level (outside /api/v1): health, public app artifacts, preview proxy (incl. WS upgrades)
	void app.register(healthRoutes(deps));
	void app.register(appsRoutes(deps));
	registerPreviewProxy(app, deps);
	// 桌面模型同步端点：根级 + 内部 token 守卫（嵌入适配 B4.1）
	void app.register(internalDesktopRoutes(deps));
	// new-api 模型目录自动同步：桌面「拿模型」流程服务端移植，离线也能自动获取
	registerNewapiAutoSync(app, deps);
	// 桌面权限快照接收（应用市场可见性，网页/嵌入共用）
	void app.register(internalAppGrantsRoutes());
	// 发布上报 + 审核结果轮询（nexbuild 出站发起，不依赖 backend 反向可达）
	registerDesktopPublishSync(app, deps);

	// Prometheus scrape target. Deliberately root-level and unauthenticated: deploy/nginx/web.conf
	// proxies only /, /api/, /preview/ and /apps/, so this is reachable solely from inside the
	// control-plane network (docker-compose `internal: true`), which is where the scraper runs.
	app.get("/metrics", async (_request, reply) => {
		void reply.header("content-type", "text/plain; version=0.0.4; charset=utf-8");
		void reply.header("cache-control", "no-store");
		return reply.send(deps.metrics.render());
	});

	void app.register(
		async (api) => {
			// General per-IP budget, registered BEFORE auth so an unauthenticated flood is throttled
			// before it costs a JWT verify plus a nb_users lookup. Health probes are exempt: they come
			// from the orchestrator, and throttling them gets healthy replicas restarted.
			api.addHook("onRequest", async (request, reply) => {
				// API responses carry per-user state and must never be cached by an intermediary.
				void reply.header("cache-control", "no-store");
				if (request.url.startsWith("/api/v1/health")) return;
				try {
					await assertApiRateAllowed(deps.redis, request.ip, deps.config.rateLimitApiPerMinute);
				} catch (error) {
					deps.metrics.observeRateLimited("api");
					throw error;
				}
			});
			api.addHook("onRequest", createAuthHook(deps));
			api.addHook("onSend", idempotencyOnSend(deps.idempotency));
			await api.register(authRoutes(deps));
			await api.register(publicRoutes(deps));
			await api.register(healthRoutes(deps));
			await api.register(modelRoutes(deps));
			await api.register(templateRoutes(deps));
			await api.register(galleryRoutes(deps));
			await api.register(projectRoutes(deps));
			await api.register(appAccessRoutes(deps));
			await api.register(exportRoutes(deps));
			await api.register(conversationRoutes(deps));
			await api.register(turnRoutes(deps));
			await api.register(interactionRoutes(deps));
			await api.register(previewRoutes(deps));
			await api.register(snapshotRoutes(deps));
			await api.register(releaseRoutes(deps));
			await api.register(deploymentRoutes(deps));
			await api.register(dataRoutes(deps));
			await api.register(adminRoutes(deps), { prefix: "/admin" });
		},
		{ prefix: "/api/v1" },
	);

	return app;
}
