// POST /internal/app-grants — 桌面权限快照推送（X-Internal-Token 守卫）。
// 桌面 backend 在审核/权限变更/定时同步时全量覆盖推送；nexbuild 内存保存。
// body.apps = null 表示重置快照（恢复“默认全员可见”，用于联调/回滚）。
import type { FastifyPluginAsync } from "fastify";
import { type AppGrant, setAppGrants } from "../lib/app-grants.ts";

export function internalAppGrantsRoutes(): FastifyPluginAsync {
	return async (app) => {
		app.post("/internal/app-grants", async (request, reply) => {
			const expected = process.env.NB_DESKTOP_SYNC_TOKEN ?? "";
			const got = request.headers["x-internal-token"];
			if (expected.length === 0 || got !== expected) {
				return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "invalid internal token" } });
			}
			const body = request.body as { apps?: AppGrant[] | null } | undefined;
			if (!body || (!Array.isArray(body.apps) && body.apps !== null)) {
				return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "apps array or null required" } });
			}
			setAppGrants(body.apps);
			app.log.info({ apps: Array.isArray(body.apps) ? body.apps.length : "reset" }, "app grants snapshot updated");
			return { ok: true, apps: Array.isArray(body.apps) ? body.apps.length : 0 };
		});
	};
}
