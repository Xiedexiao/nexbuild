// GET /admin/releases — platform-wide release list (paginated {items,total}) joined with
// project name/slug and the creator username (WS5 contract 2026-09-15). Optional ?state filter and
// ?q project search (B6), composable with each other.
// The DTO now carries visibility + runtime supervision fields (F4/F7), so the console list shows
// them without an extra endpoint. Each item additionally carries `latestSmoke` (审核页增强)：
// the newest non-pending Playwright smoke result of the preview serving the release's
// sourceSnapshotId, resolved with a single IN query (no per-row N+1).
// POST /admin/releases/:id/restart-runtime — admin bypass of the owner route (F7 support action).
// POST /admin/releases/:id/review — 发布审核：approve 激活并交接部署/运行时（上架前提），reject 记录原因。
import { type ReleaseDto, type ReleaseState, reviewReleaseRequest } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import { invalidateAppSlugCache } from "../../apps/serve.ts";
import type { AppDeps } from "../../deps.ts";
import { writeAudit } from "../../lib/audit.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { notifyDesktopAppsChanged } from "../../lib/desktop-webhook.ts";
import { type AdminReleaseListItemDto, latestSmokeDto, releaseDto } from "../../lib/dto.ts";
import { ApiError } from "../../lib/errors.ts";
import { appendEvents } from "../../lib/events.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { parseUuidParam, queryString } from "../../lib/query.ts";
import { bridgeReleaseOnline } from "../../lib/release-deployment-bridge.ts";
import { restartReleaseRuntime } from "../releases.ts";
import { pageResult, parsePageParams } from "./pagination.ts";

const RELEASE_STATES: ReadonlySet<string> = new Set([
	"building",
	"pending_review",
	"active",
	"failed",
	"superseded",
	"offline",
	"rejected",
]);

export function adminReleaseRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/releases", async (request): Promise<{ items: AdminReleaseListItemDto[]; total: number }> => {
			const query = queryString(request);
			const { limit, offset } = parsePageParams(query);
			let state: ReleaseState | undefined;
			if (query.state !== undefined && query.state.length > 0) {
				if (!RELEASE_STATES.has(query.state)) {
					throw ApiError.validation(`invalid state filter: ${query.state}`);
				}
				state = query.state as ReleaseState;
			}
			const q = query.q !== undefined && query.q.trim().length > 0 ? query.q.trim() : undefined;
			const page = await deps.repos.releases.listAll(limit, offset, state, q);
			// 审核页 latestSmoke：按本页 release 的 sourceSnapshotId 去重后一次性 IN 查询最近的
			// 非 pending 冒烟结果（避免逐行查 nb_previews 的 N+1）；无快照/无记录的行不带该字段。
			const snapshotIds = [
				...new Set(page.rows.map((row) => row.release.sourceSnapshotId).filter((id): id is string => id !== null)),
			];
			const smokeBySnapshot = await deps.repos.previews.listLatestSmokeBySnapshotIds(snapshotIds);
			return pageResult(
				page.rows.map((row): AdminReleaseListItemDto => {
					const item: AdminReleaseListItemDto = releaseDto(
						row.release,
						{ name: row.projectName, slug: row.projectSlug },
						row.createdByUsername ?? row.release.createdBy,
					);
					const latest =
						row.release.sourceSnapshotId !== null ? smokeBySnapshot.get(row.release.sourceSnapshotId) : undefined;
					if (latest !== undefined) item.latestSmoke = latestSmokeDto(latest);
					return item;
				}),
				page.total,
			);
		});

		app.post(
			"/releases/:id/restart-runtime",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request): Promise<ReleaseDto> => {
				const actor = requireAdmin(request);
				const { id } = request.params as { id: string };
				const found = await deps.repos.releases.findWithProject(parseUuidParam(id, "release id"));
				if (found === undefined) throw ApiError.notFound("release not found");
				// Admin bypass: no ownership check, the audit row records byAdmin.
				return restartReleaseRuntime(deps, found, actor, request.log);
			},
		);

		// 发布审核：构建完成（pending_review）的版本必须经管理员 approve 才激活/部署/上架；
		// reject 记录原因并在时间线以 release.failed 呈现给属主。
		app.post(
			"/releases/:id/review",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request): Promise<ReleaseDto> => {
				const actor = requireAdmin(request);
				const body = parseWith(reviewReleaseRequest, request.body ?? {});
				const { id } = request.params as { id: string };
				const releaseId = parseUuidParam(id, "release id");
				const found = await deps.repos.releases.findWithProject(releaseId);
				if (found === undefined) throw ApiError.notFound("release not found");
				const release = found.release;
				if (release.state !== "pending_review") {
					throw ApiError.conflict(`only pending_review releases can be reviewed (state=${release.state})`);
				}

				if (body.action === "reject") {
					const rejected = await deps.repos.releases.rejectRelease(releaseId, {
						note: body.note ?? null,
						reviewedBy: actor.id,
					});
					if (!rejected.ok) throw ApiError.conflict("release is no longer pending review");
					const reason = body.note !== undefined && body.note !== "" ? `审核未通过：${body.note}` : "审核未通过";
					const conversation = await deps.repos.conversations.findByProjectId(release.projectId);
					if (conversation !== undefined) {
						await appendEvents(deps, conversation.id, [
							{ type: "release.failed", payload: { releaseId, version: release.version, error: reason } },
						]);
					}
					await writeAudit(deps.repos.audits, {
						actorId: actor.id,
						action: "release.review_reject",
						resourceType: "release",
						resourceId: releaseId,
						payload: { projectId: release.projectId, version: release.version, note: body.note ?? null },
					});
					return releaseDto(
						rejected.release,
						{ name: found.projectName, slug: found.projectSlug },
						found.createdByUsername ?? release.createdBy,
					);
				}

				const activated = await deps.repos.releases.activateRelease(releaseId, {
					dockerMode: deps.config.runtimeMode === "docker",
					reviewedBy: actor.id,
				});
				if (!activated.ok) throw ApiError.conflict("release is no longer pending review");
				const active = activated.release;
				// Review approval switches nb_projects.active_release_id, which is part of the cached
				// /apps slug row on every replica (they converge within APP_SLUG_CACHE_TTL_MS).
				invalidateAppSlugCache(deps, found.projectSlug);
				notifyDesktopAppsChanged("review-approve");
				// 交接：docker 模式交给 deployer（与 rollback 同桥）；process 模式由 worker 的控制任务拉起运行时。
				if (deps.config.runtimeMode === "docker") {
					await bridgeReleaseOnline(deps, { projectId: release.projectId, releaseId }, request.log);
				} else if (active.artifactKind === "node") {
					try {
						await deps.queues.addPublish({ releaseId, projectId: release.projectId });
					} catch (error) {
						request.log.error({ err: error, releaseId }, "failed to enqueue runtime start after review");
					}
				}
				const conversation = await deps.repos.conversations.findByProjectId(release.projectId);
				if (conversation !== undefined) {
					await appendEvents(deps, conversation.id, [
						{
							type: "release.succeeded",
							payload: { releaseId, version: active.version, url: `/apps/${found.projectSlug}` },
						},
					]);
				}
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "release.review_approve",
					resourceType: "release",
					resourceId: releaseId,
					payload: { projectId: release.projectId, version: active.version },
				});
				return releaseDto(
					active,
					{ name: found.projectName, slug: found.projectSlug },
					found.createdByUsername ?? release.createdBy,
				);
			},
		);
	};
}
