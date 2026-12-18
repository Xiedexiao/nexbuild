// Shared turn-enqueue pipeline used by POST /projects and POST /conversations/:id/messages:
// quota/busy gates (injectable repos) -> transaction (events + message + turn + conversation
// status; pg impl in repos/pg-flows.ts) -> publish notifications -> BullMQ generation job.
import type { EventNotification, messageImageInput, PlatformSettings } from "@nexbuild/platform-shared";
import type { ConversationRow, ProjectRow, UserRow } from "@nexbuild/platform-shared/schema";
import { conversations, messageFiles, messageImages, messages, turns } from "@nexbuild/platform-shared/schema";
import { eq, sql } from "drizzle-orm";
import type { z } from "zod";
import type { Tx } from "../deps.ts";
import type { Repositories } from "../repos/types.ts";
import { ApiError } from "./errors.ts";
import { appendEventTx, eventNotification, publishEventNotifications } from "./events.ts";
import { uuidv7 } from "./ids.ts";
import type { QueueHub } from "./queues.ts";
import type { ChannelPublisher } from "./redis.ts";

/** Turn states that occupy a user's generation quota / block a conversation (§5). */
export const ACTIVE_TURN_STATES = ["queued", "running", "waiting_user"] as const;

export interface EnqueueTurnResult {
	messageId: string;
	turnId: string;
	turnIndex: number;
}

export interface EnqueueContext {
	project: ProjectRow;
	conversation: ConversationRow;
	content: string;
	user: UserRow;
	/** Vision attachments (validated by sendMessageRequest); persisted into nb_message_images. */
	images?: z.infer<typeof messageImageInput>[];
	/** 文档附件：路由层已抽取纯文本（extractDocumentText），此处直接落 nb_message_files。 */
	files?: Array<{ fileName: string; text: string; bytes: number }>;
}

/** Quota gate: user's active turns (queued/running/waiting_user) vs max_active_turns_per_user. */
export async function assertTurnQuota(
	repos: Pick<Repositories, "turns">,
	userId: string,
	settings: PlatformSettings,
): Promise<void> {
	const activeCount = await repos.turns.countActiveByUser(userId);
	if (activeCount >= settings.max_active_turns_per_user) {
		throw ApiError.quotaExceeded(
			`you already have ${activeCount} active generation turn(s); the per-user limit is ` +
				`${settings.max_active_turns_per_user}`,
			{ activeTurns: activeCount, limit: settings.max_active_turns_per_user },
		);
	}
}

/** Conversation gate: one active turn per conversation at a time. */
export async function assertConversationIdle(
	repos: Pick<Repositories, "turns">,
	conversationId: string,
): Promise<void> {
	const busy = await repos.turns.findActiveByConversation(conversationId);
	if (busy !== undefined) {
		throw ApiError.conflict(`conversation already has an active turn (${busy.state}); wait for it or cancel it`, {
			turnId: busy.id,
			state: busy.state,
		});
	}
}

export interface GuidanceContext {
	project: ProjectRow;
	conversation: ConversationRow;
	/** The RUNNING turn the guidance rides on (message.turn_id points at it); no new turn is created. */
	turnId: string;
	content: string;
	user: UserRow;
}

export interface GuidanceOutcome {
	messageId: string;
	notifications: EventNotification[];
}

/**
 * In-transaction part of mid-run guidance: message.created event + nb_messages row attached to the
 * RUNNING turn (no new turn, no queue). The route pushes the text onto the turn's Redis steer list
 * after commit; the worker drains it and injects each entry into the live engine via pi's steer RPC.
 */
export async function appendGuidanceTx(tx: Tx, context: GuidanceContext): Promise<GuidanceOutcome> {
	const conversationId = context.conversation.id;
	const messageId = uuidv7();
	const messageEvent = await appendEventTx(tx, conversationId, "message.created", {
		messageId,
		role: "user",
		content: context.content,
	});
	await tx.insert(messages).values({
		id: messageId,
		conversationId,
		sequence: messageEvent.sequence,
		role: "user",
		content: context.content,
		turnId: context.turnId,
		createdBy: context.user.id,
		createdAt: new Date(),
	});
	return { messageId, notifications: [eventNotification(conversationId, messageEvent.sequence)] };
}

/**
 * In-transaction part: message.created event + nb_messages row + queued turn + turn.queued +
 * run.state.changed(queued) events + conversation status update (frozen event order:
 * message.created / turn.queued / run.state.changed). Returns ids and the notifications to
 * publish after commit.
 */
export async function enqueueUserTurnTx(
	tx: Tx,
	context: EnqueueContext,
): Promise<{ result: EnqueueTurnResult; notifications: EventNotification[] }> {
	const conversationId = context.conversation.id;
	const messageId = uuidv7();
	const turnId = uuidv7();

	// Attachment ids are generated up-front so the message.created payload can carry them (the
	// timeline bubble and a later branch copy resolve the binaries by these ids), but the ROWS
	// persist AFTER the nb_messages insert: nb_message_images.message_id has an FK to messages.
	const imageRows = (context.images ?? []).map((image) => ({
		id: uuidv7(),
		messageId,
		conversationId,
		turnId,
		mimeType: image.mimeType,
		dataBase64: image.dataBase64,
		createdAt: new Date(),
	}));
	// 文档附件同约定：payload 携带 {id,name}（气泡文件 chip），行在 nb_messages 之后落库（FK）。
	const fileRows = (context.files ?? []).map((file) => ({
		id: uuidv7(),
		messageId,
		conversationId,
		turnId,
		fileName: file.fileName,
		textContent: file.text,
		bytes: file.bytes,
		createdAt: new Date(),
	}));

	const [indexRow] = await tx
		.select({ nextIndex: sql<number>`coalesce(max(${turns.turnIndex}), 0) + 1` })
		.from(turns)
		.where(eq(turns.conversationId, conversationId));
	const turnIndex = indexRow?.nextIndex ?? 1;

	const messageEvent = await appendEventTx(tx, conversationId, "message.created", {
		messageId,
		role: "user",
		content: context.content,
		...(imageRows.length > 0 ? { images: imageRows.map((image) => image.id) } : {}),
		...(fileRows.length > 0 ? { files: fileRows.map((file) => ({ id: file.id, name: file.fileName })) } : {}),
	});
	await tx.insert(messages).values({
		id: messageId,
		conversationId,
		sequence: messageEvent.sequence,
		role: "user",
		content: context.content,
		turnId,
		createdBy: context.user.id,
		createdAt: new Date(),
	});
	if (imageRows.length > 0) await tx.insert(messageImages).values(imageRows);
	if (fileRows.length > 0) await tx.insert(messageFiles).values(fileRows);
	await tx.insert(turns).values({
		id: turnId,
		conversationId,
		turnIndex,
		state: "queued",
		requestedBy: context.user.id,
		createdAt: new Date(),
	});
	const queuedEvent = await appendEventTx(tx, conversationId, "turn.queued", { turnId, turnIndex }, turnId);
	const stateEvent = await appendEventTx(tx, conversationId, "run.state.changed", { turnId, state: "queued" }, turnId);
	await tx
		.update(conversations)
		.set({ status: "queued", currentTurnId: turnId, updatedAt: new Date() })
		.where(eq(conversations.id, conversationId));

	return {
		result: { messageId, turnId, turnIndex },
		notifications: [
			eventNotification(conversationId, messageEvent.sequence),
			eventNotification(conversationId, queuedEvent.sequence),
			eventNotification(conversationId, stateEvent.sequence),
		],
	};
}

/**
 * Post-commit dispatch: PUBLISH the collected event notifications, then add the BullMQ
 * generation job (jobId=turnId per the frozen convention). Both steps are best-effort with
 * logging: the DB is the source of truth and the worker's orphan-recovery scanner requeues
 * committed queued turns whose job was lost (queue.ts contract).
 */
export async function dispatchTurn(
	deps: { redis: ChannelPublisher; queues: Pick<QueueHub, "addGeneration"> },
	input: { conversationId: string; turnId: string; projectId: string; notifications: EventNotification[] },
	logError: (error: unknown, message: string) => void,
): Promise<void> {
	try {
		await publishEventNotifications(deps.redis, input.notifications);
	} catch (error) {
		logError(error, "failed to publish event notifications");
	}
	try {
		await deps.queues.addGeneration({
			conversationId: input.conversationId,
			turnId: input.turnId,
			projectId: input.projectId,
			attempt: 1,
		});
	} catch (error) {
		logError(error, "failed to enqueue generation job (worker orphan recovery will pick it up)");
	}
}
