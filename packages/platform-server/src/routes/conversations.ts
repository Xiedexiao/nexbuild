// /conversations routes: get (with active/pending model DTOs), POST messages (turn enqueue),
// POST select-model (active/pending semantics), GET events (SSE: replay + redis subscribe),
// F6 history: GET /projects/:id/conversations, POST /conversations/:id/copy, .../archive,
// .../unarchive (B5), plus the message-image binary lane GET /messages/:id/images/:imageId.
import {
	conversationChannel,
	copyConversationRequest,
	DESKTOP_PROVIDER_PREFIX,
	type EventNotification,
	type PlatformEvent,
	type SendMessageResponseDto,
	selectModelRequest,
	sendMessageRequest,
	steerKey,
} from "@nexbuild/platform-shared";
import type { EventRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync, FastifyRequest } from "fastify";
import type { AppDeps } from "../deps.ts";
import { writeAudit } from "../lib/audit.ts";
import { assertProjectAccess, parseWith, requireUser } from "../lib/auth.ts";
import { extractUploadFiles } from "../lib/docs.ts";
import {
	type ConversationSummaryView,
	conversationDto,
	conversationSummaryDto,
	modelOptionDto,
	platformEventDto,
} from "../lib/dto.ts";
import { ApiError } from "../lib/errors.ts";
import { appendEvents, publishEventNotifications } from "../lib/events.ts";
import { idempotencyPreHandler } from "../lib/idempotency.ts";
import { effectiveModelOption, isModelRowAllowed, modelPriorityFromEnv } from "../lib/model-source.ts";
import { parseUuidParam, queryString } from "../lib/query.ts";
import type { RedisSubscriberHandle } from "../lib/redis.ts";
import { formatSseFrame, formatStreamErrorFrame, SSE_HEARTBEAT_FRAME } from "../lib/sse.ts";
import { assertTurnQuota, dispatchTurn } from "../lib/turns.ts";
import { loadOwnedProject } from "./projects.ts";

const SSE_HEARTBEAT_MS = 15_000;
const SSE_REPLAY_BATCH = 500;
/** Conversation states in which a model switch only takes effect from the next turn. */
const BUSY_CONVERSATION_STATES: ReadonlySet<string> = new Set(["queued", "running", "waiting_user"]);
/** Guidance steer queue TTL: worker drains it within the cancel-poll interval, 1h covers any drift. */
const STEER_QUEUE_TTL_SECONDS = 3_600;
/** Copy titles are bounded by copyConversationRequest.title(max 120). */
const COPY_TITLE_LIMIT = 120;

/** Default branch title: "<source title> (副本)" clipped to the request schema's limit. */
export function copyTitle(sourceTitle: string | null): string {
	const base = sourceTitle !== null && sourceTitle.trim().length > 0 ? sourceTitle.trim() : "会话";
	return `${base} (副本)`.slice(0, COPY_TITLE_LIMIT);
}

async function loadAccessibleConversation(deps: AppDeps, request: FastifyRequest) {
	const user = requireUser(request);
	const { id } = request.params as { id: string };
	const found = await deps.repos.conversations.findWithProject(parseUuidParam(id, "conversation id"));
	if (found === undefined) throw ApiError.notFound("conversation not found");
	assertProjectAccess(user, found.project);
	return found;
}

async function conversationDtoFor(deps: AppDeps, conversationId: string) {
	const found = await deps.repos.conversations.findWithProject(conversationId);
	if (found === undefined) throw ApiError.internal("conversation vanished");
	const settings = await deps.settingsStore.get();
	const [active, pending] = await Promise.all([
		found.conversation.activeModelId !== null
			? deps.repos.models.findWithProvider(found.conversation.activeModelId)
			: Promise.resolve(undefined),
		found.conversation.pendingModelId !== null
			? deps.repos.models.findWithProvider(found.conversation.pendingModelId)
			: Promise.resolve(undefined),
	]);
	// 显示口径与 worker resolveModel 对齐：显式选择优先（但必须落在 generation_model_source 允许的
	// 供应商上，否则按未选择处理）；其余按来源+NB_MODEL_PRIORITY（默认 user）选：
	// current=桌面按人目录/网关按优先级参与；admin=只用管理台配置的模型。再回退全局默认。
	const priority = modelPriorityFromEnv();
	const owner = await deps.repos.users.findById(found.project.ownerId);
	const desktopName = owner !== undefined ? `${DESKTOP_PROVIDER_PREFIX}${owner.username}` : null;
	const allowedActive = active !== undefined && isModelRowAllowed(settings, active.providerName) ? active : undefined;
	const allowedPending =
		pending !== undefined && isModelRowAllowed(settings, pending.providerName) ? pending : undefined;
	let effective = allowedActive !== undefined ? modelOptionDto(allowedActive.model, allowedActive.providerName) : null;
	if (effective === null) {
		const enabled = await deps.repos.models.listEnabledWithProvider();
		effective = effectiveModelOption(enabled, settings.generation_model_source, priority, desktopName);
	}
	return conversationDto(
		found.conversation,
		effective,
		allowedPending !== undefined ? modelOptionDto(allowedPending.model, allowedPending.providerName) : null,
	);
}

export function conversationRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		/** Message count for one conversation (a single COUNT, not the project-wide summary scan). */
		const messageCountOf = (conversationId: string): Promise<number> =>
			deps.repos.conversations.countMessages(conversationId);

		app.get("/conversations/:id", async (request) => {
			const { conversation } = await loadAccessibleConversation(deps, request);
			return conversationDtoFor(deps, conversation.id);
		});

		// 消息附图二进制通道：时间线气泡经此拉取（Bearer 鉴权，<img src> 带不了 Authorization）。
		// 行落库后不可变 → 私有长缓存；imageId 不存在/不属于该消息时 404。
		app.get("/conversations/:id/messages/:messageId/images/:imageId", async (request, reply) => {
			requireUser(request);
			const { conversation } = await loadAccessibleConversation(deps, request);
			const params = request.params as { messageId: string; imageId: string };
			const image = await deps.repos.conversations.findMessageImage(
				conversation.id,
				parseUuidParam(params.messageId, "message id"),
				parseUuidParam(params.imageId, "image id"),
			);
			if (image === undefined) throw ApiError.notFound("message image not found");
			return reply
				.type(image.mimeType)
				.header("Cache-Control", "private, max-age=31536000, immutable")
				.send(Buffer.from(image.dataBase64, "base64"));
		});

		// F6 history/branches. Archived branches are hidden unless ?includeArchived=1.
		app.get("/projects/:id/conversations", async (request): Promise<ConversationSummaryView[]> => {
			const project = await loadOwnedProject(deps, request);
			const query = queryString(request);
			const includeArchived = query.includeArchived === "1" || query.includeArchived === "true";
			const rows = await deps.repos.conversations.listSummaries(project.id, includeArchived);
			return rows.map((row) => conversationSummaryDto(row.conversation, row.messageCount));
		});

		app.post(
			"/conversations/:id/messages",
			{
				preHandler: idempotencyPreHandler(deps.idempotency, { required: true }),
				// 消息可附带 ≤4 张图片（base64 内联，单张 ≤6MB 字符）：全局 bodyLimit 4MB 会拒绝带图请求，
				// 仅此路由放宽；前置 nginx 的 client_max_body_size 需同步（deploy/nginx/web.conf / lb.conf）。
				bodyLimit: 32 * 1024 * 1024,
			},
			async (request, reply): Promise<SendMessageResponseDto> => {
				const user = requireUser(request);
				const { conversation, project } = await loadAccessibleConversation(deps, request);
				const body = parseWith(sendMessageRequest, request.body);
				if (project.status === "archived") {
					throw ApiError.conflict("project is archived");
				}
				if (conversation.archivedAt !== null) {
					throw ApiError.conflict("conversation is archived; copy it or unarchive it to continue");
				}
				const settings = await deps.settingsStore.get();
				await assertTurnQuota(deps.repos, user.id, settings);
				// 生成中引导（mid-run steer）：running 轮直接把文本注入引擎；queued 轮仍允许排队新轮；
				// waiting_user 必须先回答交互卡。附件仅随新轮生效（steer 只投递文本）。
				const active = await deps.repos.turns.findActiveByConversation(conversation.id);
				if (active !== undefined && active.state === "waiting_user") {
					throw ApiError.conflict("AI 正在等待你回答上方的问题；请先点选交互卡，或停止本轮后再发送", {
						turnId: active.id,
						state: active.state,
					});
				}
				if (active !== undefined && active.state === "running") {
					const { messageId, notifications } = await deps.flows.appendGuidance({
						project,
						conversation,
						turnId: active.id,
						content: body.content,
						user,
					});
					await publishEventNotifications(deps.redis, notifications);
					try {
						await deps.redis.lpush(steerKey(active.id), body.content);
						await deps.redis.expire(steerKey(active.id), STEER_QUEUE_TTL_SECONDS);
					} catch (error) {
						request.log.error({ err: error }, "failed to push guidance onto the steer queue");
					}
					return reply.code(202).send({ messageId, turnId: active.id } satisfies SendMessageResponseDto);
				}
				// 文档附件：入队前抽取纯文本（txt/md 直读、docx 解包正文），解析失败转 4xx。
				const files =
					body.files !== undefined && body.files.length > 0 ? await extractUploadFiles(body.files) : undefined;

				const { result, notifications } = await deps.flows.appendUserTurn({
					project,
					conversation,
					content: body.content,
					images: body.images,
					files,
					user,
				});
				await dispatchTurn(
					deps,
					{
						conversationId: conversation.id,
						turnId: result.turnId,
						projectId: project.id,
						notifications,
					},
					(error, message) => request.log.error({ err: error }, message),
				);
				return reply
					.code(202)
					.send({ messageId: result.messageId, turnId: result.turnId } satisfies SendMessageResponseDto);
			},
		);

		app.post(
			"/conversations/:id/select-model",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request) => {
				requireUser(request);
				const { conversation } = await loadAccessibleConversation(deps, request);
				const settings = await deps.settingsStore.get();
				if (!settings.user_model_selection_enabled) {
					throw ApiError.forbidden("model selection is disabled by the platform administrator");
				}
				const body = parseWith(selectModelRequest, request.body);
				const found = await deps.repos.models.findWithProvider(parseUuidParam(body.modelId, "model id"));
				// 管理台来源模式下，桌面按人目录里的模型不属于可选项（GET /models 也不返回它们）。
				if (found === undefined || !found.model.enabled || !isModelRowAllowed(settings, found.providerName)) {
					throw ApiError.notFound("model not found or not enabled");
				}
				const modelRef = {
					provider: found.providerName,
					modelId: found.model.modelId,
					displayName: found.model.displayName,
				};
				const busy = BUSY_CONVERSATION_STATES.has(conversation.status);
				if (busy) {
					await deps.repos.conversations.update(conversation.id, { pendingModelId: found.model.id });
					await appendEvents(deps, conversation.id, [
						{ type: "model.change.requested", payload: { modelRef, effectiveFrom: "next_turn" } },
					]);
				} else {
					await deps.repos.conversations.update(conversation.id, {
						activeModelId: found.model.id,
						pendingModelId: null,
					});
					await appendEvents(deps, conversation.id, [{ type: "model.change.effective", payload: { modelRef } }]);
				}
				return conversationDtoFor(deps, conversation.id);
			},
		);

		app.post(
			"/conversations/:id/copy",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				const user = requireUser(request);
				const { conversation: source, project } = await loadAccessibleConversation(deps, request);
				const body = parseWith(copyConversationRequest, request.body ?? {});
				if (project.status === "archived") {
					throw ApiError.conflict("project is archived");
				}
				// A branch must be a consistent checkpoint: never copy a conversation mid-turn.
				const busy = await deps.repos.turns.findActiveByConversation(source.id);
				if (busy !== undefined) {
					throw ApiError.conflict(
						`cannot branch while a generation turn is active (${busy.state}); cancel it first`,
						{ turnId: busy.id },
					);
				}
				const fromSequence = body.fromSequence ?? source.latestSequence;
				if (fromSequence > source.latestSequence) {
					throw ApiError.validation(
						`fromSequence ${fromSequence} is beyond the conversation's latest sequence ` +
							`${source.latestSequence}`,
					);
				}
				const outcome = await deps.flows.copyConversation({
					source,
					projectId: project.id,
					fromSequence,
					title: body.title ?? copyTitle(source.title),
				});
				// Publish only after the copying transaction committed.
				await publishEventNotifications(deps.redis, outcome.notifications);
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "conversation.copy",
					resourceType: "conversation",
					resourceId: outcome.conversation.id,
					payload: {
						sourceConversationId: source.id,
						projectId: project.id,
						fromSequence,
						copiedMessages: outcome.copiedMessages,
						copiedEvents: outcome.copiedEvents,
					},
				});
				return reply.code(201).send(conversationSummaryDto(outcome.conversation, outcome.copiedMessages));
			},
		);

		app.post(
			"/conversations/:id/archive",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request): Promise<ConversationSummaryView> => {
				const user = requireUser(request);
				const { conversation, project } = await loadAccessibleConversation(deps, request);
				if (conversation.archivedAt !== null) {
					// Idempotent: archiving an archived branch is a no-op that still answers the view.
					return conversationSummaryDto(conversation, await messageCountOf(conversation.id));
				}
				const busy = await deps.repos.turns.findActiveByConversation(conversation.id);
				if (busy !== undefined) {
					throw ApiError.conflict(
						`cannot archive while a generation turn is active (${busy.state}); cancel it first`,
						{ turnId: busy.id },
					);
				}
				const archivedAt = new Date();
				const updated = await deps.repos.conversations.update(conversation.id, { archivedAt });
				if (updated === undefined) throw ApiError.internal("failed to archive conversation");
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "conversation.archive",
					resourceType: "conversation",
					resourceId: conversation.id,
					payload: { projectId: project.id, sourceConversationId: conversation.sourceConversationId },
				});
				return conversationSummaryDto(updated, await messageCountOf(updated.id));
			},
		);

		app.post(
			"/conversations/:id/unarchive",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request): Promise<ConversationSummaryView> => {
				const user = requireUser(request);
				const { conversation, project } = await loadAccessibleConversation(deps, request);
				// 409 (not an idempotent no-op): unarchiving a live branch is a caller mistake, and the
				// UI only offers the action on archived rows.
				if (conversation.archivedAt === null) {
					throw ApiError.conflict("conversation is not archived");
				}
				const previousArchivedAt = conversation.archivedAt;
				const updated = await deps.repos.conversations.update(conversation.id, { archivedAt: null });
				if (updated === undefined) throw ApiError.internal("failed to unarchive conversation");
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "conversation.unarchive",
					resourceType: "conversation",
					resourceId: conversation.id,
					payload: {
						projectId: project.id,
						archivedAt: previousArchivedAt.toISOString(),
						byAdmin: user.role === "admin",
					},
				});
				return conversationSummaryDto(updated, await messageCountOf(updated.id));
			},
		);

		app.get("/conversations/:id/events", async (request, reply) => {
			const { conversation } = await loadAccessibleConversation(deps, request);
			const conversationId = conversation.id;
			const query = queryString(request);
			// Last-Event-ID (reconnect) wins over ?after= per the frozen SSE contract.
			const lastEventIdHeader = request.headers["last-event-id"];
			const cursorSource =
				typeof lastEventIdHeader === "string" && lastEventIdHeader.length > 0
					? lastEventIdHeader
					: (query.after ?? "0");
			const parsedCursor = Number.parseInt(cursorSource, 10);
			let cursor = Number.isInteger(parsedCursor) && parsedCursor >= 0 ? parsedCursor : 0;
			const follow = !(query.follow === "0" || query.follow === "false");

			// Admission control before hijacking the response: every live stream holds a socket, a
			// heartbeat timer and a watcher on the shared pub/sub connection. Without a per-replica cap a
			// reconnect storm can exhaust file descriptors and take the whole replica down; 429 is
			// retryable, so the EventSource backs off (retry: 3000 below) and the load balancer can put
			// the next attempt on a less loaded replica.
			const sseCap = deps.config.maxSseConnections;
			if (sseCap > 0 && deps.sseRegistry.size >= sseCap) {
				throw ApiError.rateLimited(`event stream capacity reached (${sseCap} concurrent streams)`);
			}

			reply.hijack();
			const raw = reply.raw;
			raw.writeHead(200, {
				"content-type": "text/event-stream; charset=utf-8",
				"cache-control": "no-cache, no-transform",
				connection: "keep-alive",
				"x-accel-buffering": "no",
			});
			raw.write("retry: 3000\n\n");
			deps.sseRegistry.add(raw);

			const abort = new AbortController();
			let closed = false;

			const writeFrame = (row: EventRow): void => {
				if (closed || raw.writableEnded) return;
				const event: PlatformEvent = platformEventDto(row);
				raw.write(formatSseFrame(event));
			};
			const writeRows = (rows: EventRow[]): void => {
				for (const row of rows) {
					// Sequence-monotonic dedup: notifications may overlap the replay window.
					if (row.sequence <= cursor) continue;
					cursor = row.sequence;
					writeFrame(row);
				}
			};
			const fetchSince = (after: number): Promise<EventRow[]> =>
				deps.repos.events.listAfter(conversationId, after, SSE_REPLAY_BATCH);

			// Serialize replay + notification catch-up so frames never interleave or regress.
			let chain: Promise<void> = Promise.resolve();
			const enqueuePump = (): void => {
				chain = chain.then(async () => {
					while (!abort.signal.aborted) {
						const rows = await fetchSince(cursor);
						if (rows.length === 0) return;
						writeRows(rows);
						if (rows.length < SSE_REPLAY_BATCH) return;
					}
				});
				chain = chain.catch((error: unknown) => {
					request.log.error({ err: error, conversationId }, "sse pump failed");
					if (!closed && !raw.writableEnded) {
						raw.write(formatStreamErrorFrame("INTERNAL", "event stream error; reconnecting"));
					}
				});
			};

			let disposeMessage: (() => void) | null = null;
			let subscriber: RedisSubscriberHandle | null = null;

			const heartbeat = setInterval(() => {
				if (!closed && !raw.writableEnded) raw.write(SSE_HEARTBEAT_FRAME);
			}, SSE_HEARTBEAT_MS);

			function cleanup(): void {
				if (closed) return;
				closed = true;
				abort.abort();
				clearInterval(heartbeat);
				deps.sseRegistry.remove(raw);
				if (disposeMessage !== null) {
					disposeMessage();
					disposeMessage = null;
				}
				const sub = subscriber;
				subscriber = null;
				if (sub !== null) {
					sub.unsubscribe(conversationChannel(conversationId)).catch(() => {});
					sub.close().catch(() => {});
				}
			}

			try {
				if (follow) {
					// Subscribe BEFORE the initial replay: notifications arriving mid-replay are
					// harmless (the pump re-reads from the cursor) but none can be missed.
					subscriber = await deps.redis.subscriber();
					disposeMessage = subscriber.onMessage((_channel: string, message: string) => {
						let notification: EventNotification;
						try {
							notification = JSON.parse(message) as EventNotification;
						} catch {
							return;
						}
						if (notification.conversationId !== conversationId) return;
						if (typeof notification.sequence === "number" && notification.sequence <= cursor) return;
						enqueuePump();
					});
					await subscriber.subscribe(conversationChannel(conversationId));
				}
				// Initial replay from the cursor (paged), then live catch-up.
				enqueuePump();
				await chain;
				if (!follow) {
					cleanup();
					raw.end();
					return;
				}
			} catch (error) {
				request.log.error({ err: error, conversationId }, "failed to start sse stream");
				cleanup();
				raw.end();
				return;
			}

			raw.on("close", () => {
				cleanup();
			});
			request.raw.on("aborted", () => {
				cleanup();
			});
			request.raw.on("error", () => {
				cleanup();
			});
		});
	};
}
