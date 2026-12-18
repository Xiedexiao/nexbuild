// GET /templates — F3 template center: enabled templates only, without prompt bodies.
// Admin management of templates stays on /admin/templates (which exposes the prompts).
import type { TemplateOptionDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { requireUser } from "../lib/auth.ts";
import { templateOptionDto } from "../lib/dto.ts";

export function templateRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/templates", async (request): Promise<TemplateOptionDto[]> => {
			requireUser(request);
			const rows = await deps.repos.templates.list();
			return rows.filter((row) => row.enabled).map(templateOptionDto);
		});
	};
}
