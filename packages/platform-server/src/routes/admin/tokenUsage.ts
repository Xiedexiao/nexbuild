// GET /admin/token-usage — TokenUsageSummaryDto: totals + per-model + per-user aggregates.
// Window selection (orchestrator ruling 2026-09-15): ?from&to (ISO, take precedence) or
// ?bucket=day|week|month (rolling 24h/7d/30d windows); optional ?user_id filter.
import type { TokenUsageSummaryDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { ApiError } from "../../lib/errors.ts";
import { parseDateQuery, parseUuidQuery, queryString } from "../../lib/query.ts";

const BUCKET_WINDOW_MS: Record<string, number> = {
	day: 24 * 60 * 60 * 1000,
	week: 7 * 24 * 60 * 60 * 1000,
	month: 30 * 24 * 60 * 60 * 1000,
};

export function adminTokenUsageRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/token-usage", async (request): Promise<TokenUsageSummaryDto> => {
			const query = queryString(request);
			let from = parseDateQuery(query.from, "from");
			const to = parseDateQuery(query.to, "to");
			const userId = parseUuidQuery(query.user_id, "user_id");
			if (from === undefined && query.bucket !== undefined && query.bucket.length > 0) {
				const windowMs = BUCKET_WINDOW_MS[query.bucket];
				if (windowMs === undefined) {
					throw ApiError.validation(`invalid bucket: ${query.bucket} (expected day|week|month)`);
				}
				from = new Date(Date.now() - windowMs);
			}
			return deps.repos.tokenUsage.summary({
				...(from !== undefined ? { from } : {}),
				...(to !== undefined ? { to } : {}),
				...(userId !== undefined ? { userId } : {}),
			});
		});
	};
}
