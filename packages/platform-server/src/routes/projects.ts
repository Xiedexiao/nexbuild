// /projects routes: list, create (project+conversation+first turn via the transactional flow),
// get, patch (rename/visibility -> conversation.renamed / project.visibility.changed events),
// delete (archive), workspace files, and the active-preview lookup WS4 uses to restore a preview
// after refresh.
import { rm } from "node:fs/promises";
import { join } from "node:path";
import {
	cancelKey,
	createProjectRequest,
	updateProjectRequest,
	updateVisibilityRequest,
} from "@nexbuild/platform-shared";
import type { ProjectRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import { z } from "zod";
import { invalidateAppSlugCache } from "../apps/serve.ts";
import type { AppDeps } from "../deps.ts";
import { writeAudit } from "../lib/audit.ts";
import { assertProjectAccess, parseWith, requireUser } from "../lib/auth.ts";
import { extractUploadFiles } from "../lib/docs.ts";
import { previewDto, projectDto } from "../lib/dto.ts";
import { ApiError } from "../lib/errors.ts";
import { appendEvents } from "../lib/events.ts";
import { listWorkspaceFiles, readWorkspaceFileContent, workspaceDirFor } from "../lib/files.ts";
import { idempotencyPreHandler } from "../lib/idempotency.ts";
import { slugifyBase, uuidv7 } from "../lib/ids.ts";
import { forwardWorkspaceRead } from "../lib/nodes.ts";
import { parseListPage, parseUuidParam, queryString } from "../lib/query.ts";
import { assertTurnQuota, dispatchTurn } from "../lib/turns.ts";
import { CANCEL_FLAG_TTL_SECONDS } from "./turns.ts";

/** Upper bound waiting for the deployer to remove the container during a force purge. */
const DEPLOYMENT_REMOVAL_WAIT_MS = 15_000;
const DEPLOYMENT_REMOVAL_POLL_MS = 500;

/**
 * PATCH /projects/:id body. The frozen updateProjectRequest predates F4, so `visibility` is
 * composed here from the frozen updateVisibilityRequest shape (contract request L2-CR2: fold it
 * into updateProjectRequest in platform-shared).
 */
const patchProjectRequest = updateProjectRequest.merge(updateVisibilityRequest.partial());

function defaultProjectName(prompt: string): string {
	const firstLine = prompt.split("\n")[0]?.trim() ?? "";
	const base = firstLine.length > 0 ? firstLine : prompt.trim();
	const clipped = base.slice(0, 48).trim();
	return clipped.length > 0 ? clipped : "未命名项目";
}

export async function loadOwnedProject(deps: AppDeps, request: FastifyRequest): Promise<ProjectRow> {
	const user = requireUser(request);
	const { id } = request.params as { id: string };
	const project = await deps.repos.projects.findById(parseUuidParam(id, "project id"));
	if (project === undefined) throw ApiError.notFound("project not found");
	// purge-keep-runtime 墓碑：用户侧已删除，不再可打开/改名/归档/重复删除（/apps 仍服务）。
	if (project.purgedAt !== null) throw ApiError.notFound("project not found");
	assertProjectAccess(user, project);
	return project;
}

export function projectRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/projects", async (request) => {
			const user = requireUser(request);
			const query = queryString(request);
			const all = query.all === "1" || query.all === "true";
			if (all && user.role !== "admin") {
				throw ApiError.forbidden("only admins can list all projects");
			}
			const rows = await deps.repos.projects.listVisible(all ? null : user.id, all, parseListPage(query));
			return rows.map((row) => projectDto(row, row.conversationId, row.ownerName, row.activeReleasePublishedAt));
		});

		app.post(
			"/projects",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				const user = requireUser(request);
				const body = parseWith(createProjectRequest, request.body);
				const settings = await deps.settingsStore.get();
				// Quota gate before any row is written (frozen §5: 429 QUOTA_EXCEEDED).
				await assertTurnQuota(deps.repos, user.id, settings);

				const templateKey = body.templateKey ?? settings.default_template_key;
				const template = await deps.repos.templates.findByKey(templateKey);
				if (template === undefined || !template.enabled) {
					throw ApiError.validation(`unknown or disabled template: ${templateKey}`);
				}

				const name = body.name?.trim() ?? defaultProjectName(body.prompt);
				// 文档附件：入队前抽取纯文本（txt/md 直读、docx 解包正文），解析失败转 4xx。
				const files =
					body.files !== undefined && body.files.length > 0 ? await extractUploadFiles(body.files) : undefined;
				const created = await deps.flows.createProjectWithFirstTurn({
					owner: user,
					name,
					slugBase: slugifyBase(name),
					templateKey,
					prompt: body.prompt,
					files,
				});

				await dispatchTurn(
					deps,
					{
						conversationId: created.conversation.id,
						turnId: created.result.turnId,
						projectId: created.project.id,
						notifications: created.notifications,
					},
					(error, message) => request.log.error({ err: error }, message),
				);
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "project.create",
					resourceType: "project",
					resourceId: created.project.id,
					payload: { name, templateKey, turnId: created.result.turnId },
				});
				// Superset of ProjectDto: messageId/turnId per the ratified WS4 contract
				// (SendMessageResponseDto fields; turnId powers the cancel-button hint).
				return reply.code(201).send({
					...projectDto(created.project, created.conversation.id, user.displayName ?? user.username, null),
					messageId: created.result.messageId,
					turnId: created.result.turnId,
				});
			},
		);

		/** F5 fork body：可选自定义项目名；源码、模板与来源记录都由服务端解析。 */
		const forkProjectRequest = z.object({ name: z.string().trim().min(1).max(64).optional() });

		/**
		 * F5 二次开发：把一个可见的应用 Fork 成自己的项目。授权与应用市场一致——
		 * owner 本来就能继续开发；其他用户必须 public 且存在已上架的发布。源码取上架版本冻结的
		 * 快照（无冻结快照时退回该项目最新一份），首个生成轮在 worker 的工作区锁内把它恢复进
		 * 空工作区（projects.seed_snapshot_id 驱动），因此 fork 本身不产生 turn。
		 */
		app.post(
			"/projects/:id/fork",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				const user = requireUser(request);
				const { id } = request.params as { id: string };
				const source = await deps.repos.projects.findById(parseUuidParam(id, "project id"));
				if (source === undefined || source.status === "archived" || source.purgedAt !== null) {
					throw ApiError.notFound("project not found");
				}
				if (source.ownerId !== user.id && source.visibility !== "public") {
					// 与 /gallery 同口径：private 项目不泄露存在性。
					throw ApiError.notFound("project not found");
				}
				if (source.ownerId !== user.id) {
					const published = await deps.repos.releases.findActiveByProjectId(source.id);
					if (published === undefined) throw ApiError.notFound("project not found");
				}
				const activeRelease = await deps.repos.releases.findActiveByProjectId(source.id);
				let snapshot =
					activeRelease?.sourceSnapshotId != null
						? await deps.repos.codeSnapshots.findById(activeRelease.sourceSnapshotId)
						: undefined;
				if (snapshot === undefined) [snapshot] = await deps.repos.codeSnapshots.listByProject(source.id);
				if (snapshot === undefined) {
					throw ApiError.conflict("该应用没有可用的源码快照，无法复刻");
				}

				const body = parseWith(forkProjectRequest, request.body ?? {});
				const name = body.name ?? `${source.name}（复刻）`;
				const created = await deps.flows.createProjectShell({
					owner: user,
					name,
					slugBase: slugifyBase(name),
					templateKey: source.templateKey ?? (await deps.settingsStore.get()).default_template_key,
					seedSnapshotId: snapshot.id,
				});
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "project.fork",
					resourceType: "project",
					resourceId: created.project.id,
					payload: { sourceProjectId: source.id, sourceSlug: source.slug, snapshotId: snapshot.id },
				});
				// 立即异步播种：工作区马上有源码，用户进代码区就能看到（不必等首个生成轮）。
				// 仅填充空工作区：用户首轮先跑完时本任务自动跳过；入队失败也不影响 fork——
				// turn 侧的 seedSnapshotId 兜底会在首个生成轮把同一份快照载入。
				try {
					await deps.queues.addSnapshotRestore({
						snapshotId: snapshot.id,
						projectId: created.project.id,
						requestId: uuidv7(),
						crossProjectSeed: true,
					});
				} catch (error) {
					request.log.warn({ err: error }, "failed to enqueue fork seed restore; turn-side fallback will seed");
				}
				return reply
					.code(201)
					.send(projectDto(created.project, created.conversation.id, user.displayName ?? user.username, null));
			},
		);

		app.get("/projects/:id", async (request) => {
			const project = await loadOwnedProject(deps, request);
			const [conversation, detail] = await Promise.all([
				deps.repos.conversations.findByProjectId(project.id),
				deps.repos.projects.findByIdWithOwner(project.id),
			]);
			return projectDto(
				detail?.project ?? project,
				conversation?.id ?? null,
				detail?.ownerName ?? null,
				detail?.activeReleasePublishedAt ?? null,
			);
		});

		// 发布可视化图标：返回项目 logo_data(dataURL) 解码后的图片二进制（桌面端物化技能卡片用）。
		app.get("/projects/:id/logo", async (request, reply) => {
			const user = requireUser(request);
			const project = await deps.repos.projects.findById(
				parseUuidParam((request.params as { id: string }).id, "project id"),
			);
			if (project === undefined) throw ApiError.notFound("project not found");
			if (project.ownerId !== user.id && user.role !== "admin") {
				throw ApiError.notFound("project not found");
			}
			const data = project.logoData ?? "";
			if (data === "") {
				return reply.code(404).send({ error: { code: "NOT_FOUND", message: "no logo" } });
			}
			const m = /^data:(image\/[a-z+.-]+);base64,(.*)$/.exec(data);
			if (m === null) {
				return reply.code(404).send({ error: { code: "NOT_FOUND", message: "invalid logo" } });
			}
			void reply.header("content-type", m[1]);
			void reply.header("cache-control", "private, max-age=300");
			return reply.send(Buffer.from(m[2], "base64"));
		});

		app.patch(
			"/projects/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const user = requireUser(request);
				const project = await loadOwnedProject(deps, request);
				const body = parseWith(patchProjectRequest, request.body);
				if (
					body.name === undefined &&
					body.description === undefined &&
					body.visibility === undefined &&
					body.logoData === undefined
				) {
					throw ApiError.validation("nothing to update");
				}
				const visibilityChanged = body.visibility !== undefined && body.visibility !== project.visibility;
				const updated = await deps.repos.projects.update(project.id, {
					...(body.name !== undefined ? { name: body.name.trim() } : {}),
					...(body.description !== undefined ? { description: body.description } : {}),

					...(body.logoData !== undefined ? { logoData: body.logoData } : {}),
					...(body.visibility !== undefined ? { visibility: body.visibility } : {}),
				});
				if (updated === undefined) throw ApiError.internal("failed to update project");
				// visibility decides whether /apps/{slug} serves anonymously, so this replica must not
				// keep answering from the slug cache after the change.
				invalidateAppSlugCache(deps, project.slug);
				const conversation = await deps.repos.conversations.findByProjectId(project.id);
				if (body.name !== undefined && conversation !== undefined) {
					await deps.repos.conversations.update(conversation.id, { title: body.name.trim() });
					await appendEvents(deps, conversation.id, [
						{ type: "conversation.renamed", payload: { title: body.name.trim() } },
					]);
				}
				// F4: visibility flips are timeline events so open clients re-render the badge.
				if (visibilityChanged && conversation !== undefined) {
					await appendEvents(deps, conversation.id, [
						{
							type: "project.visibility.changed",
							payload: { projectId: project.id, visibility: body.visibility as "private" | "public" },
						},
					]);
				}
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "project.update",
					resourceType: "project",
					resourceId: project.id,
					payload: {
						name: body.name,
						descriptionChanged: body.description !== undefined,
						...(body.visibility !== undefined ? { visibility: body.visibility, visibilityChanged } : {}),
					},
				});
				return projectDto(updated, conversation?.id ?? null, user.displayName ?? user.username, null);
			},
		);

		app.delete(
			"/projects/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const user = requireUser(request);
				const project = await loadOwnedProject(deps, request);
				if (project.status === "archived") {
					return reply.code(204).send();
				}
				const conversation = await deps.repos.conversations.findByProjectId(project.id);
				if (conversation !== undefined) {
					const busy = await deps.repos.turns.findActiveByConversation(conversation.id);
					if (busy !== undefined) {
						throw ApiError.conflict(
							`project has an active generation turn (${busy.state}); cancel it before archiving`,
						);
					}
				}
				await deps.repos.projects.update(project.id, { status: "archived" });
				// archived projects 404 on /apps; drop the cached row so this replica stops serving it.
				invalidateAppSlugCache(deps, project.slug);
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "project.archive",
					resourceType: "project",
					resourceId: project.id,
					payload: { name: project.name },
				});
				return reply.code(204).send();
			},
		);

		// 物理删除（不可恢复）：级联删除 DB 行 + 工作区/发布产物目录。
		// 强制语义：不再要求先手动取消/下线——进行中的生成轮自动取消（queued 直接终态化，
		// running/waiting_user 设取消标志由 worker 在安全点中止；随后 purge 删行，worker 后续
		// finalize 落在已删行上的写入是 best-effort）；有线上版本时自动下线，并先让 deployer
		// 移除容器再删行（其 job 需要读 deployment 行，行先删会导致 job 失败、容器残留）。
		app.post(
			"/projects/:id/purge",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				const user = requireUser(request);
				const project = await loadOwnedProject(deps, request);
				const conversation = await deps.repos.conversations.findByProjectId(project.id);
				if (conversation !== undefined) {
					const busy = await deps.repos.turns.findActiveByConversation(conversation.id);
					if (busy !== undefined) {
						if (busy.state === "queued") {
							await deps.flows.cancelQueuedTurn(busy.id, "project force-deleted");
						} else {
							await deps.redis.set(cancelKey(busy.id), "1", { exSeconds: CANCEL_FLAG_TTL_SECONDS });
						}
					}
				}
				const activeRelease = await deps.repos.releases.findActiveByProjectId(project.id);
				const deployment = await deps.repos.deployments.findByProjectId(project.id);
				// 有线上运行时：删除项目但保留已发布应用（容器与 /apps 继续服务），不下线、不删发布产物。
				const retainRuntime =
					deployment !== undefined &&
					(deployment.deployment.desiredState === "online" || deployment.deployment.observedState === "running");
				if (!retainRuntime && (activeRelease !== undefined || deployment !== undefined)) {
					if (activeRelease !== undefined) await deps.repos.releases.takeOffline(activeRelease.id);
					if (deployment !== undefined) {
						await deps.repos.deployments.setDesiredState(deployment.deployment.id, {
							desiredState: "deleted",
						});
						try {
							await deps.queues.addDeployment({
								deploymentId: deployment.deployment.id,
								projectId: project.id,
								releaseId: deployment.deployment.activeReleaseId,
								action: "remove",
								operationId: null,
							});
						} catch (error) {
							request.log.warn({ err: error }, "failed to enqueue deployment removal during force purge");
						}
						// Wait (bounded) for the removal to land before the purge deletes the row the
						// deployer's job reads. observedState flips off "running" once the container is
						// gone; a timeout leaves the container to manual cleanup rather than blocking.
						const deadline = Date.now() + DEPLOYMENT_REMOVAL_WAIT_MS;
						while (Date.now() < deadline) {
							const view = await deps.repos.deployments.findByProjectId(project.id);
							const observed = view?.deployment.observedState;
							if (
								view === undefined ||
								observed === "unknown" ||
								observed === "stopped" ||
								observed === "missing" ||
								observed === "failed"
							) {
								break;
							}
							await new Promise((resolve) => setTimeout(resolve, DEPLOYMENT_REMOVAL_POLL_MS));
						}
					}
				}
				if (retainRuntime) {
					await deps.repos.projects.purgeKeepRuntime(project.id);
				} else {
					await deps.repos.projects.purge(project.id);
				}
				// 磁盘清理 best-effort：工作区总清；发布产物仅在不保留运行时才清（保留时容器仍读它）。
				const dirs = [workspaceDirFor(deps.config.workspacesDir, project.id)];
				if (!retainRuntime) dirs.push(join(deps.config.releasesDir, project.id));
				for (const dir of dirs) {
					await rm(dir, { recursive: true, force: true }).catch((error: unknown) => {
						request.log.warn({ err: error, dir }, "failed to remove project directory during purge");
					});
				}
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "project.purge",
					resourceType: "project",
					resourceId: project.id,
					payload: { name: project.name, retainRuntime },
				});
				return reply.code(204).send();
			},
		);

		app.get("/projects/:id/files", async (request, reply) => {
			const project = await loadOwnedProject(deps, request);
			// The workspace is a directory on one node's disk. A replica that does not have it forwards
			// the request verbatim (see lib/nodes.ts); access was already checked above, so an
			// unauthorized caller never reaches the node.
			if (await forwardWorkspaceRead(deps, request, reply, project.nodeId)) return reply;
			const query = queryString(request);
			const root = workspaceDirFor(deps.config.workspacesDir, project.id);
			if (query.path !== undefined && query.path.length > 0) {
				return readWorkspaceFileContent(root, query.path);
			}
			return listWorkspaceFiles(root);
		});

		// Optional convenience endpoint (WS4 refresh recovery): the project's active preview.
		app.get("/projects/:id/preview", async (request) => {
			const project = await loadOwnedProject(deps, request);
			const preview = await deps.repos.previews.findActiveByProjectId(project.id);
			if (preview === undefined) throw ApiError.notFound("no active preview for this project");
			return previewDto(preview);
		});
	};
}
