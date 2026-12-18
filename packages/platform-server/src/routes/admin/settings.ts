// /admin/settings — GET merged view (DEFAULT_SETTINGS + DB), PUT validated partial update.
// Updates PUBLISH nb:settings so workers re-tune concurrency immediately (§9).
import { type PlatformSettings, updateSettingsRequest } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { writeAudit } from "../../lib/audit.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { ApiError } from "../../lib/errors.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { validateSettingsConsistency, validateSettingsPatch } from "../../lib/settings.ts";

export function adminSettingsRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/settings", async (): Promise<PlatformSettings> => {
			return deps.settingsStore.get();
		});

		app.put(
			"/settings",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const body = parseWith(updateSettingsRequest, request.body);
				const validation = validateSettingsPatch(body);
				if (!validation.ok) {
					throw ApiError.validation("invalid settings patch", validation.issues);
				}
				// Cross-key rules (port-range ordering/overlap) need the merged view: a patch that moves
				// one endpoint must still be checked against the unpatched counterpart.
				const consistency = validateSettingsConsistency({
					...(await deps.settingsStore.get()),
					...validation.values,
				});
				if (consistency.length > 0) {
					throw ApiError.validation("invalid settings patch", consistency);
				}
				const updated = await deps.settingsStore.update(validation.values, actor.id);
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.settings.update",
					resourceType: "settings",
					resourceId: null,
					payload: { keys: Object.keys(validation.values) },
				});
				return updated;
			},
		);
	};
}
