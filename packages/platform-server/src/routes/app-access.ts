// GET /projects/:id/app-access (B2) — mint the short-lived capability URL for a published app.
//
// The owner (or an admin) asks for an access URL; the returned `/apps/{slug}/?nb_access=…` is a
// plain browser navigation target, so the platform bearer token never has to travel in a URL. The
// gate in apps/serve.ts validates the token, exchanges it for the `nb_app_access` cookie and then
// keeps serving the app. Server-local DTO shape (reported to the orchestrator for freezing):
//   { url: string; expiresAt: string }   // expiresAt is an ISO timestamp
import type { FastifyPluginAsync } from "fastify";
import { isAppPublicForAnonymousServing } from "../apps/serve.ts";
import type { AppDeps } from "../deps.ts";
import { signAppAccessToken } from "../lib/app-access-token.ts";
import { isAppGrantedToUser } from "../lib/app-grants.ts";
import { writeAudit } from "../lib/audit.ts";
import { requireUser } from "../lib/auth.ts";
import { ApiError } from "../lib/errors.ts";
import { parseUuidParam } from "../lib/query.ts";

export interface AppAccessDto {
	/** `/apps/{slug}/?nb_access=…` — open it directly (sets the /apps/ cookie). */
	url: string;
	/** ISO timestamp of the capability expiry (15 minutes by default). */
	expiresAt: string;
}

export function appAccessRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/projects/:id/app-access", async (request): Promise<AppAccessDto> => {
			const user = requireUser(request);
			// Owner / admin，或可见性快照 allowUsernames 命中的被授权人；其余 404。
			const params = request.params as { id?: string };
			const projectId = parseUuidParam(params.id ?? "", "project id");
			const project = await deps.repos.projects.findById(projectId);
			if (project === undefined) {
				throw ApiError.notFound("project not found");
			}
			const isOwnerOrAdmin = user.role === "admin" || project.ownerId === user.id;
			const granted = isAppGrantedToUser(project.slug, user.username ?? "");
			if (!isOwnerOrAdmin && !granted) {
				throw ApiError.notFound("project not found");
			}
			const release = await deps.repos.releases.findActiveByProjectId(project.id);
			if (release === undefined) {
				throw ApiError.notFound("app has no active release to open");
			}
			const { token, expiresAt } = signAppAccessToken(deps.config.jwtSecret, {
				slug: project.slug,
				userId: user.id,
			});
			await writeAudit(deps.repos.audits, {
				actorId: user.id,
				action: "project.app_access",
				resourceType: "project",
				resourceId: project.id,
				payload: {
					slug: project.slug,
					releaseId: release.id,
					visibility: project.visibility,
					releaseVisibility: release.visibility,
					publicWithoutToken: isAppPublicForAnonymousServing(project, release),
					expiresAt: expiresAt.toISOString(),
					byAdmin: user.role === "admin",
				},
			});
			return {
				url: `/apps/${project.slug}/?nb_access=${encodeURIComponent(token)}`,
				expiresAt: expiresAt.toISOString(),
			};
		});
	};
}
