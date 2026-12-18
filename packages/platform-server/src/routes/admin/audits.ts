// GET /admin/audits — filterable audit trail (actor_id, action, resource_type), paginated,
// with the actor username joined when available (WS5 contract: actorName optional).
import type { AuditDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { auditDto } from "../../lib/dto.ts";
import { parseUuidQuery, queryString } from "../../lib/query.ts";
import { pageResult, parsePageParams } from "./pagination.ts";

export function adminAuditRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/audits", async (request): Promise<{ items: AuditDto[]; total: number }> => {
			const query = queryString(request);
			const { limit, offset } = parsePageParams(query);
			const actorId = parseUuidQuery(query.actor_id, "actor_id");
			const action = query.action !== undefined && query.action.length > 0 ? query.action : undefined;
			const resourceType =
				query.resource_type !== undefined && query.resource_type.length > 0 ? query.resource_type : undefined;
			const page = await deps.repos.audits.list({
				...(actorId !== undefined ? { actorId } : {}),
				...(action !== undefined ? { action } : {}),
				...(resourceType !== undefined ? { resourceType } : {}),
				limit,
				offset,
			});
			return pageResult(
				page.rows.map((row) => auditDto(row, row.actorName)),
				page.total,
			);
		});
	};
}
