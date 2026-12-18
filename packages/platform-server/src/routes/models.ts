// GET /models — enabled models with enabled providers (model selector).
// When settings.user_model_selection_enabled is false only the default model is returned (§9).
import type { ModelOptionDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { requireUser } from "../lib/auth.ts";
import { modelOptionDto } from "../lib/dto.ts";
import { maybeSyncUserCatalog } from "../lib/newapi-auto-sync.ts";

export function modelRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/models", async (request): Promise<ModelOptionDto[]> => {
			const user = requireUser(request);
			// per-user 目录自动同步：每个用户用自己的 new-api sk（TTL 节流，失败静默）
			await maybeSyncUserCatalog(deps, request.log, user.username);
			const rows = await deps.repos.models.listEnabledWithProvider();
			// 嵌入适配 B4.2：该用户有桌面同步目录时优先（权限/计费与桌面同口径），
			// 无同步行走管理台目录（独立站零回归）。
			const desktopRows = rows.filter((row) => row.providerName === `desktop:${user.username}`);
			if (desktopRows.length > 0) {
				return desktopRows.map((row) => modelOptionDto(row.model, row.providerName));
			}
			const settings = await deps.settingsStore.get();
			const visible = settings.user_model_selection_enabled ? rows : rows.filter((row) => row.model.isDefault);
			return visible.map((row) => modelOptionDto(row.model, row.providerName));
		});
	};
}
