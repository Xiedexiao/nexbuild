// GET /models — enabled models with enabled providers (model selector).
// generation_model_source decides the catalog: "current" keeps the legacy behaviour (the user's own
// desktop catalog first when present, admin/shared providers otherwise); "admin" only lists
// admin-configured (non desktop:*) models.
// When settings.user_model_selection_enabled is false only the default model is returned (§9).
import type { ModelOptionDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { requireUser } from "../lib/auth.ts";
import { modelOptionDto } from "../lib/dto.ts";
import { visibleModelRows } from "../lib/model-source.ts";
import { maybeSyncUserCatalog } from "../lib/newapi-auto-sync.ts";

export function modelRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/models", async (request): Promise<ModelOptionDto[]> => {
			const user = requireUser(request);
			// per-user 目录自动同步：每个用户用自己的 new-api sk（TTL 节流，失败静默）
			await maybeSyncUserCatalog(deps, request.log, user.username);
			const settings = await deps.settingsStore.get();
			// 管理台来源模式（admin）下桌面按人目录整体不可见；当前模式下保持原行为。
			const rows = visibleModelRows(settings, await deps.repos.models.listEnabledWithProvider());
			const desktopRows = rows.filter((row) => row.providerName === `desktop:${user.username}`);
			if (desktopRows.length > 0) {
				return desktopRows.map((row) => modelOptionDto(row.model, row.providerName));
			}
			const visible = settings.user_model_selection_enabled ? rows : rows.filter((row) => row.model.isDefault);
			return visible.map((row) => modelOptionDto(row.model, row.providerName));
		});
	};
}
