// GET /public/config — unauthenticated bootstrap info for the login page.
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";

export const PLATFORM_NAME = "NexBuild";

export function publicRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/public/config", async () => {
			const settings = await deps.settingsStore.get();
			return { registrationEnabled: settings.registration_enabled, platformName: PLATFORM_NAME };
		});
	};
}
