// /previews routes: list (B4: the caller's own previews), start (quota-checked, create +
// QUEUE_PREVIEW), get, heartbeat, stop.
// Preview lifecycle state transitions are owned by the worker; the api only enqueues jobs.
// Frozen semantics: no active preview -> create row (state=starting) + enqueue action=start;
// active preview -> idempotent return (a stuck "starting" row re-enqueues; jobId dedupes).
import type { PreviewDto } from "@nexbuild/platform-shared";
import type { PreviewRow, ProjectRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../deps.ts";
import { assertProjectAccess, parseWith, requireUser } from "../lib/auth.ts";
import { previewDto } from "../lib/dto.ts";
import { ApiError } from "../lib/errors.ts";
import { idempotencyPreHandler } from "../lib/idempotency.ts";
import { uuidv7 } from "../lib/ids.ts";
import { parseUuidParam, queryString } from "../lib/query.ts";
import { loadOwnedProject } from "./projects.ts";

async function loadOwnedPreview(
	deps: AppDeps,
	request: FastifyRequest,
): Promise<{
	preview: PreviewRow;
	project: ProjectRow;
}> {
	const user = requireUser(request);
	const { id } = request.params as { id: string };
	const previewId = parseUuidParam(id, "preview id");
	const found = await deps.repos.previews.findWithProject(previewId);
	if (found === undefined) throw ApiError.notFound("preview not found");
	assertProjectAccess(user, found.project);
	return found;
}

/**
 * B4 listing row: the frozen PreviewDto plus the project name (the UI shows it in the preview list
 * so a stale lease holder can be stopped without leaving the page).
 */
export interface PreviewListItemDto extends PreviewDto {
	projectName: string;
}

/** Optional start body: which source to preview (null/omitted = live workspace, uuid = snapshot). */
const startPreviewRequest = z.object({ snapshotId: z.string().uuid().nullish() });
/**
 * A ready preview whose heartbeat is older than this is treated as stale: the client heartbeat
 * runs every 20s, so 90s means no live viewer for 4+ beats — and after a worker restart the
 * processes are gone while the row still says ready (zombie), so start must re-enqueue.
 */
const READY_HEARTBEAT_STALE_MS = 90_000;

export function previewRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/previews", async (request): Promise<PreviewListItemDto[]> => {
			const user = requireUser(request);
			const query = queryString(request);
			const all = query.all === "1" || query.all === "true";
			if (all && user.role !== "admin") {
				throw ApiError.forbidden("only admins can list every preview");
			}
			const rows = await deps.repos.previews.listForOwner(all ? null : user.id);
			return rows.map((row) => ({ ...previewDto(row.preview), projectName: row.projectName }));
		});

		app.post(
			"/projects/:id/preview",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				requireUser(request);
				const project = await loadOwnedProject(deps, request);
				if (project.status === "archived") throw ApiError.conflict("project is archived");
				const conversation = await deps.repos.conversations.findByProjectId(project.id);
				if (conversation === undefined) throw ApiError.conflict("project has no conversation");

				const existing = await deps.repos.previews.findActiveByProjectId(project.id);

				// Optional body: which source to preview — omitted/null = live workspace, uuid = code snapshot.
				const body = parseWith(startPreviewRequest, request.body ?? {});
				let snapshotId: string | null = null;
				if (body.snapshotId !== null && body.snapshotId !== undefined) {
					const snapshot = await deps.repos.codeSnapshots.findById(body.snapshotId);
					if (snapshot === undefined || snapshot.projectId !== project.id) {
						throw ApiError.notFound("snapshot not found for this project");
					}
					snapshotId = snapshot.id;
				}

				let preview: PreviewRow | undefined = existing;
				if (existing !== undefined && (existing.snapshotId ?? null) !== snapshotId) {
					// Version switch: enqueue the stop FIRST (a lost stop would leave the old dev
					// servers running while the new preview starts beside them), then retire the
					// old row synchronously (frees the quota slot) and create a replacement below.
					try {
						await deps.queues.addPreview(
							{
								previewId: existing.id,
								projectId: project.id,
								conversationId: existing.conversationId ?? conversation.id,
								action: "stop",
							},
							// Clustering: the stop must run where the old preview's children live.
							{ nodeId: existing.nodeId },
						);
					} catch (error) {
						request.log.error({ err: error }, "failed to enqueue preview stop job for version switch");
						throw ApiError.upstream("failed to enqueue preview stop; retry");
					}
					await deps.repos.previews.retire(existing.id);
					preview = undefined;
				}
				if (preview !== undefined && preview.state === "ready") {
					// Idempotent only while the heartbeat is fresh: a worker restart orphans the
					// processes while the row stays ready, and the worker's claim only accepts
					// starting/stopped/failed rows — without the reclaim below the zombie preview
					// would short-circuit every later start and could never be revived.
					const heartbeatAt = preview.lastHeartbeatAt?.getTime() ?? 0;
					if (Date.now() - heartbeatAt <= READY_HEARTBEAT_STALE_MS) {
						return previewDto(preview);
					}
					const reclaimed = await deps.repos.previews.reclaimStaleReady(preview.id, new Date());
					if (reclaimed === undefined) {
						// A concurrent start already reclaimed it; report the row as-is.
						return previewDto(preview);
					}
					preview = reclaimed;
				}

				if (preview === undefined) {
					const user = requireUser(request);
					const settings = await deps.settingsStore.get();
					const activeCount = await deps.repos.previews.countActiveForOwner(user.id);
					if (activeCount >= settings.max_active_previews_per_user) {
						throw ApiError.quotaExceeded(
							`you already have ${activeCount} active preview(s); the per-user limit is ` +
								`${settings.max_active_previews_per_user}`,
							{ activePreviews: activeCount, limit: settings.max_active_previews_per_user },
						);
					}
					// Platform-wide total (all users combined): 0 disables the gate. Checked only when a new
					// row is about to be created — idempotent returns and version switches (which retire the
					// old row, freeing its slot, before creating the replacement) are not blocked.
					if (settings.max_active_previews_total > 0) {
						const totalActive = await deps.repos.previews.countActive();
						if (totalActive >= settings.max_active_previews_total) {
							throw ApiError.quotaExceeded(
								`the platform has ${totalActive} active preview(s); the platform-wide limit is ` +
									`${settings.max_active_previews_total}`,
								{ activePreviews: totalActive, limit: settings.max_active_previews_total },
							);
						}
					}
					preview = await deps.repos.previews.create({
						id: uuidv7(),
						projectId: project.id,
						conversationId: conversation.id,
						workerHost: deps.config.workerHost,
						snapshotId,
					});
				}
				// Otherwise: "starting" row whose start job may have been lost: re-enqueue below
				// (the frozen jobId `${previewId}-start` makes this dedupe-safe).

				try {
					await deps.queues.addPreview({
						previewId: preview.id,
						projectId: project.id,
						conversationId: conversation.id,
						action: "start",
					});
				} catch (error) {
					request.log.error({ err: error }, "failed to enqueue preview start job");
					throw ApiError.upstream("failed to enqueue preview start; retry");
				}
				return reply.code(202).send(previewDto(preview));
			},
		);

		app.get("/previews/:id", async (request) => {
			const { preview } = await loadOwnedPreview(deps, request);
			return previewDto(preview);
		});

		app.post("/previews/:id/heartbeat", async (request) => {
			const { preview } = await loadOwnedPreview(deps, request);
			if (preview.state !== "starting" && preview.state !== "ready") {
				throw ApiError.conflict(`preview is ${preview.state}; heartbeats are only accepted while active`);
			}
			const now = new Date();
			await deps.repos.previews.touchHeartbeat(preview.id, now);
			return { ok: true, lastHeartbeatAt: now.toISOString() };
		});

		/**
		 * Browser-side error relay from the previewed app (shim -> preview-tab -> here): enqueue a
		 * client-log job so the worker appends the batch to the workspace preview log. Best-effort
		 * by design: 202 regardless of preview state (a stopped preview still leaves the file for
		 * later inspection), no idempotency layer (high-frequency, non-mutating, loss-tolerant).
		 */
		const clientErrorEntry = z.object({
			kind: z.enum(["error", "elerr", "reject", "http"]),
			message: z.string().min(1).max(500),
			detail: z.string().max(2000).default(""),
			at: z.number().int().nonnegative(),
		});
		const clientErrorsRequest = z.object({ entries: z.array(clientErrorEntry).min(1).max(10) });
		app.post("/previews/:id/client-errors", async (request, reply) => {
			const { preview } = await loadOwnedPreview(deps, request);
			const body = parseWith(clientErrorsRequest, request.body ?? {});
			try {
				await deps.queues.addPreview(
					{
						previewId: preview.id,
						projectId: preview.projectId,
						conversationId: preview.conversationId ?? "",
						action: "client-log",
						entries: body.entries,
					},
					// Clustering: the log file lives in the owner node's workspace.
					{ nodeId: preview.nodeId },
				);
			} catch (error) {
				request.log.error({ err: error }, "failed to enqueue preview client-log job");
				throw ApiError.upstream("failed to enqueue client-log; retry");
			}
			return reply.code(202).send({ ok: true });
		});

		app.post(
			"/previews/:id/stop",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request) => {
				const { preview } = await loadOwnedPreview(deps, request);
				if (preview.state === "stopped") {
					return { ok: true, state: preview.state };
				}
				try {
					await deps.queues.addPreview(
						{
							previewId: preview.id,
							projectId: preview.projectId,
							conversationId: preview.conversationId ?? "",
							action: "stop",
						},
						// Clustering: the stop must run in the owner node's process tree.
						{ nodeId: preview.nodeId },
					);
				} catch (error) {
					request.log.error({ err: error }, "failed to enqueue preview stop job");
					throw ApiError.upstream("failed to enqueue preview stop; retry");
				}
				return { ok: true, state: preview.state };
			},
		);
	};
}
