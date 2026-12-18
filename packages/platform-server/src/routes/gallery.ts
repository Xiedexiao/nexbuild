// GET /gallery — F4 discovery gallery: public + published projects.
// settings.gallery_enabled=false turns the gallery off platform-wide and answers [] (never 403, so
// the front-end renders an empty state instead of an error).
import type { GalleryAppDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { filterVisibleGrants } from "../lib/app-grants.ts";
import { requireUser } from "../lib/auth.ts";
import { galleryAppDto } from "../lib/dto.ts";
import { parseListPage, queryString } from "../lib/query.ts";

export function galleryRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/gallery", async (request): Promise<GalleryAppDto[]> => {
			const user = requireUser(request);
			const settings = await deps.settingsStore.get();
			if (!settings.gallery_enabled) return [];
			const rows = await deps.repos.projects.listGallery(parseListPage(queryString(request)));
			// 桌面权限快照过滤：快照缺省放行；存在时只显示公开/被授权条目
			const visible = filterVisibleGrants(
				rows.map((row) => ({ ...row, slug: row.project.slug })),
				user.username,
			);
			return visible.map((row) => ({
				...galleryAppDto(row.project, row.ownerName, row.activeReleasePublishedAt),
				source: "nexbuild",
			}));
		});
	};
}
