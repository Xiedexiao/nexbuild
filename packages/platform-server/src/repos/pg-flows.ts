// Drizzle/pg implementation of the transactional platform flows (see lib/flows.ts).
// createProjectWithFirstTurn owns the slug retry loop (frozen: slugify(name)+random suffix,
// unique-conflict retry); cancelQueuedTurn terminalizes a still-queued turn atomically;
// copyConversation deep-copies a branch (messages + event log up to a sequence) atomically.
import {
	conversations,
	events as eventsTable,
	messageFiles,
	messageImages,
	messages,
	projects,
	turns,
} from "@nexbuild/platform-shared/schema";
import { and, asc, eq, lte } from "drizzle-orm";
import type { Db, Tx } from "../deps.ts";
import { ApiError } from "../lib/errors.ts";
import { appendEventTx, eventNotification } from "../lib/events.ts";
import type {
	AppendTurnOutcome,
	CancelTurnOutcome,
	CopyConversationInput,
	CopyConversationOutcome,
	CreateProjectOutcome,
	CreateProjectShellOutcome,
	PlatformFlows,
} from "../lib/flows.ts";
import { remapMessageIds } from "../lib/flows.ts";
import { projectSlug, uuidv7 } from "../lib/ids.ts";
import { appendGuidanceTx, enqueueUserTurnTx, type GuidanceOutcome } from "../lib/turns.ts";

const SLUG_ATTEMPTS = 5;

function isSlugConflict(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const candidate = error as { code?: unknown; constraint?: unknown; detail?: unknown };
	if (candidate.code !== "23505") return false;
	const text = `${String(candidate.constraint ?? "")} ${String(candidate.detail ?? "")}`;
	return text.includes("nb_projects_slug_key") || text.includes("slug");
}

/** Source messages up to the branch point, in source order. */
function copyMessagesTx(tx: Tx, sourceId: string, fromSequence: number) {
	return tx
		.select()
		.from(messages)
		.where(and(eq(messages.conversationId, sourceId), lte(messages.sequence, fromSequence)))
		.orderBy(asc(messages.sequence));
}

export function createPgFlows(db: Db): PlatformFlows {
	return {
		async createProjectWithFirstTurn(input): Promise<CreateProjectOutcome> {
			let lastError: unknown = null;
			for (let attempt = 0; attempt < SLUG_ATTEMPTS; attempt++) {
				const projectId = uuidv7();
				const conversationId = uuidv7();
				try {
					return await db.transaction(async (tx) => {
						const now = new Date();
						const [project] = await tx
							.insert(projects)
							.values({
								id: projectId,
								ownerId: input.owner.id,
								name: input.name,
								slug: projectSlug(input.slugBase),
								description: null,
								templateKey: input.templateKey,
								status: "draft",
								activeReleaseId: null,
								createdAt: now,
								updatedAt: now,
							})
							.returning();
						if (project === undefined) throw ApiError.internal("failed to create project");
						const [conversation] = await tx
							.insert(conversations)
							.values({
								id: conversationId,
								projectId,
								title: input.name,
								status: "idle",
								latestSequence: 0,
								createdAt: now,
								updatedAt: now,
							})
							.returning();
						if (conversation === undefined) throw ApiError.internal("failed to create conversation");
						const createdEvent = await appendEventTx(tx, conversationId, "conversation.created", {
							projectId,
							title: input.name,
						});
						const { result, notifications } = await enqueueUserTurnTx(tx, {
							project,
							conversation,
							content: input.prompt,
							user: input.owner,
							...(input.files !== undefined && input.files.length > 0 ? { files: input.files } : {}),
						});
						return {
							project,
							conversation,
							result,
							notifications: [eventNotification(conversationId, createdEvent.sequence), ...notifications],
						};
					});
				} catch (error) {
					if (isSlugConflict(error) && attempt < SLUG_ATTEMPTS - 1) {
						lastError = error;
						continue;
					}
					throw error;
				}
			}
			throw ApiError.conflict("failed to allocate a unique project slug, retry", { reason: String(lastError) });
		},

		async createProjectShell(input): Promise<CreateProjectShellOutcome> {
			let lastError: unknown = null;
			for (let attempt = 0; attempt < SLUG_ATTEMPTS; attempt++) {
				const projectId = uuidv7();
				const conversationId = uuidv7();
				try {
					return await db.transaction(async (tx) => {
						const now = new Date();
						const [project] = await tx
							.insert(projects)
							.values({
								id: projectId,
								ownerId: input.owner.id,
								name: input.name,
								slug: projectSlug(input.slugBase),
								description: null,
								templateKey: input.templateKey,
								status: "draft",
								activeReleaseId: null,
								seedSnapshotId: input.seedSnapshotId,
								createdAt: now,
								updatedAt: now,
							})
							.returning();
						if (project === undefined) throw ApiError.internal("failed to create project");
						const [conversation] = await tx
							.insert(conversations)
							.values({
								id: conversationId,
								projectId,
								title: input.name,
								status: "idle",
								latestSequence: 0,
								createdAt: now,
								updatedAt: now,
							})
							.returning();
						if (conversation === undefined) throw ApiError.internal("failed to create conversation");
						const createdEvent = await appendEventTx(tx, conversationId, "conversation.created", {
							projectId,
							title: input.name,
						});
						return {
							project,
							conversation,
							notifications: [eventNotification(conversationId, createdEvent.sequence)],
						};
					});
				} catch (error) {
					if (isSlugConflict(error) && attempt < SLUG_ATTEMPTS - 1) {
						lastError = error;
						continue;
					}
					throw error;
				}
			}
			throw ApiError.conflict("failed to allocate a unique project slug, retry", { reason: String(lastError) });
		},

		async appendUserTurn(context): Promise<AppendTurnOutcome> {
			return db.transaction(async (tx) => enqueueUserTurnTx(tx, context));
		},

		async appendGuidance(context): Promise<GuidanceOutcome> {
			return db.transaction(async (tx) => appendGuidanceTx(tx, context));
		},

		async cancelQueuedTurn(turnId, reason): Promise<CancelTurnOutcome | null> {
			const outcome = await db.transaction(async (tx) => {
				// Atomic claim: only a still-queued turn flips to cancelled here; a turn the worker
				// already started keeps running and is aborted via the redis cancel flag instead.
				const [turn] = await tx
					.update(turns)
					.set({ state: "cancelled", finishedAt: new Date() })
					.where(and(eq(turns.id, turnId), eq(turns.state, "queued")))
					.returning();
				if (turn === undefined) return null;
				const [conversation] = await tx
					.select()
					.from(conversations)
					.where(eq(conversations.id, turn.conversationId))
					.limit(1);
				if (conversation !== undefined && conversation.currentTurnId === turnId) {
					await tx
						.update(conversations)
						.set({ status: "cancelled", currentTurnId: null, updatedAt: new Date() })
						.where(eq(conversations.id, conversation.id));
				}
				const cancelledEvent = await appendEventTx(
					tx,
					turn.conversationId,
					"turn.cancelled",
					{ turnId, reason },
					turnId,
				);
				const stateEvent = await appendEventTx(
					tx,
					turn.conversationId,
					"run.state.changed",
					{ turnId, state: "cancelled" },
					turnId,
				);
				return {
					turnId,
					state: "cancelled",
					notifications: [
						eventNotification(turn.conversationId, cancelledEvent.sequence),
						eventNotification(turn.conversationId, stateEvent.sequence),
					],
				};
			});
			return outcome;
		},

		async copyConversation(input: CopyConversationInput): Promise<CopyConversationOutcome> {
			return db.transaction(async (tx) => {
				const [source] = await tx
					.select()
					.from(conversations)
					.where(eq(conversations.id, input.source.id))
					.limit(1);
				if (source === undefined) throw ApiError.notFound("conversation not found");
				const now = new Date();
				const targetId = uuidv7();
				const [created] = await tx
					.insert(conversations)
					.values({
						id: targetId,
						projectId: input.projectId,
						title: input.title,
						status: "idle",
						activeModelId: source.activeModelId,
						pendingModelId: null,
						latestSequence: 0,
						// A branch is a NEW engine session: never inherit the source's session file.
						engineSessionRef: null,
						currentTurnId: null,
						sourceConversationId: source.id,
						copiedFromSequence: input.fromSequence,
						archivedAt: null,
						createdAt: now,
						updatedAt: now,
					})
					.returning();
				if (created === undefined) throw ApiError.internal("failed to create conversation branch");

				const sourceMessages = await copyMessagesTx(tx, source.id, input.fromSequence);
				const idMap = new Map<string, string>();
				const messageRows: (typeof messages.$inferInsert)[] = [];
				for (const message of sourceMessages) {
					// Only the conversational record is branched; system rows are regenerated per turn.
					if (message.role !== "user" && message.role !== "assistant") continue;
					const newMessageId = uuidv7();
					idMap.set(message.id, newMessageId);
					messageRows.push({
						id: newMessageId,
						conversationId: targetId,
						sequence: messageRows.length + 1,
						role: message.role,
						content: message.content,
						turnId: message.turnId,
						createdBy: message.createdBy,
						createdAt: message.createdAt,
					});
				}

				// Attachments ride along: image ids also appear verbatim inside message.created payloads,
				// so the branch gets fresh image rows and the remap map covers them (message/image uuids
				// are disjoint, one map serves both).
				const sourceImages =
					idMap.size > 0
						? await tx.select().from(messageImages).where(eq(messageImages.conversationId, source.id))
						: [];
				const imageRows = sourceImages.flatMap((image) => {
					const newMessageId = idMap.get(image.messageId);
					if (newMessageId === undefined) return [];
					const newImageId = uuidv7();
					idMap.set(image.id, newImageId);
					return [
						{
							id: newImageId,
							messageId: newMessageId,
							conversationId: targetId,
							turnId: image.turnId,
							mimeType: image.mimeType,
							dataBase64: image.dataBase64,
							createdAt: image.createdAt,
						},
					];
				});

				// 文档附件同约定：files[] ids 出现在 message.created payload 里，remap map 覆盖。
				const sourceFiles =
					idMap.size > 0
						? await tx.select().from(messageFiles).where(eq(messageFiles.conversationId, source.id))
						: [];
				const fileRows = sourceFiles.flatMap((file) => {
					const newMessageId = idMap.get(file.messageId);
					if (newMessageId === undefined) return [];
					const newFileId = uuidv7();
					idMap.set(file.id, newFileId);
					return [
						{
							id: newFileId,
							messageId: newMessageId,
							conversationId: targetId,
							turnId: file.turnId,
							fileName: file.fileName,
							textContent: file.textContent,
							bytes: file.bytes,
							createdAt: file.createdAt,
						},
					];
				});

				const sourceEvents = await tx
					.select()
					.from(eventsTable)
					.where(and(eq(eventsTable.conversationId, source.id), lte(eventsTable.sequence, input.fromSequence)))
					.orderBy(asc(eventsTable.sequence));
				const eventRows = sourceEvents.map((event, index) => ({
					conversationId: targetId,
					sequence: index + 1,
					turnId: event.turnId,
					type: event.type,
					payload: remapMessageIds(event.payload, idMap),
					createdAt: event.createdAt,
				}));

				// One multi-row insert per table instead of one round trip per row. A 500-message /
				// 1500-event branch used to issue 2000 sequential statements inside this transaction,
				// holding the new conversation's row lock the whole time; every other writer of the
				// branch queued behind it and the pool slot stayed busy for the duration.
				if (messageRows.length > 0) await tx.insert(messages).values(messageRows);
				if (imageRows.length > 0) await tx.insert(messageImages).values(imageRows);
				if (fileRows.length > 0) await tx.insert(messageFiles).values(fileRows);
				if (eventRows.length > 0) await tx.insert(eventsTable).values(eventRows);
				const messageSequence = messageRows.length;
				const eventSequence = eventRows.length;
				// latest_sequence must equal the copied count before appendEventTx bumps it, so the
				// conversation.copied row lands at eventSequence+1 with no gap.
				await tx
					.update(conversations)
					.set({ latestSequence: eventSequence, updatedAt: now })
					.where(eq(conversations.id, targetId));
				const copiedEvent = await appendEventTx(tx, targetId, "conversation.copied", {
					sourceConversationId: source.id,
					conversationId: targetId,
					fromSequence: input.fromSequence,
				});
				const [branch] = await tx.select().from(conversations).where(eq(conversations.id, targetId)).limit(1);
				return {
					conversation: branch ?? created,
					copiedMessages: messageSequence,
					copiedEvents: eventSequence,
					notifications: [eventNotification(targetId, copiedEvent.sequence)],
				};
			});
		},
	};
}
