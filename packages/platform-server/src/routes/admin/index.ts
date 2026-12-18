// /admin aggregate: applies the role=admin guard once and mounts every admin sub-router.
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { requireAdmin } from "../../lib/auth.ts";
import { adminAuditRoutes } from "./audits.ts";
import { adminDeploymentRoutes } from "./deployments.ts";
import { adminInsightsRoutes } from "./insights.ts";
import { adminMcpServerRoutes } from "./mcp-servers.ts";
import { adminModelRoutes } from "./models.ts";
import { adminOverviewRoutes } from "./overview.ts";
import { adminProviderRoutes } from "./providers.ts";
import { adminReleaseRoutes } from "./releases.ts";
import { adminRsiRoutes } from "./rsi.ts";
import { adminSettingsRoutes } from "./settings.ts";
import { adminTemplateRoutes } from "./templates.ts";
import { adminTokenUsageRoutes } from "./tokenUsage.ts";
import { adminUserRoutes } from "./users.ts";

export function adminRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.addHook("preHandler", async (request) => {
			requireAdmin(request);
		});
		await app.register(adminOverviewRoutes(deps));
		await app.register(adminUserRoutes(deps));
		await app.register(adminProviderRoutes(deps));
		await app.register(adminModelRoutes(deps));
		await app.register(adminTemplateRoutes(deps));
		await app.register(adminSettingsRoutes(deps));
		await app.register(adminReleaseRoutes(deps));
		await app.register(adminDeploymentRoutes(deps));
		await app.register(adminAuditRoutes(deps));
		await app.register(adminTokenUsageRoutes(deps));
		await app.register(adminMcpServerRoutes(deps));
		await app.register(adminInsightsRoutes(deps));
		await app.register(adminRsiRoutes(deps));
	};
}
