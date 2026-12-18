// appendEvent: the single writer for server-side conversation events (§6 rules).
// Transaction: bump nb_conversations.latest_sequence -> insert nb_events row -> commit,
// then PUBLISH nb:conv:{id} {conversationId, sequence}. Composite flows use appendEventTx
// inside their own transaction and flush collected notifications with
// publishEventNotifications AFTER commit (publishing pre-commit would race SSE readers).
import {
	conversationChannel,
	type EventNotification,
	type EventPayloadMap,
	type PlatformEventType,
} from "@nexbuild/platform-shared";
import type { EventRow } from "@nexbuild/platform-shared/schema";
import { conversations, events as eventsTable } from "@nexbuild/platform-shared/schema";
import { eq, sql } from "drizzle-orm";
import type { Tx } from "../deps.ts";
import type { EventEntry, EventsRepo } from "../repos/types.ts";
import { ApiError } from "./errors.ts";
import type { ChannelPublisher } from "./redis.ts";

/**
 * Insert many events for one conversation with a SINGLE sequence bump and a SINGLE multi-row
 * insert. The per-event form cost two round trips each while holding the nb_conversations row lock
 * for the whole loop, so a 1500-event branch copy serialized every other writer of that
 * conversation behind ~3000 statements. Sequences are derived from the one `latest_sequence + n`
 * RETURNING value, which keeps them contiguous and monotonic exactly as §6 requires.
 */
export async function appendEventsTx(tx: Tx, conversationId: string, entries: EventEntry[]): Promise<EventRow[]> {
	if (entries.length === 0) return [];
	const [conversation] = await tx
		.update(conversations)
		.set({
			latestSequence: sql`${conversations.latestSequence} + ${entries.length}`,
			updatedAt: new Date(),
		})
		.where(eq(conversations.id, conversationId))
		.returning({ latestSequence: conversations.latestSequence });
	if (conversation === undefined) {
		throw ApiError.notFound(`conversation ${conversationId} not found`);
	}
	const firstSequence = conversation.latestSequence - entries.length + 1;
	const createdAt = new Date();
	const rows = await tx
		.insert(eventsTable)
		.values(
			entries.map((entry, index) => ({
				conversationId,
				sequence: firstSequence + index,
				turnId: entry.turnId ?? null,
				type: entry.type,
				payload: entry.payload as EventPayloadMap[PlatformEventType],
				createdAt,
			})),
		)
		.returning();
	// RETURNING does not guarantee row order for a multi-row insert; callers rely on sequence order.
	rows.sort((a, b) => a.sequence - b.sequence);
	return rows;
}

/** Insert one event inside an existing transaction; returns the stored row. No publish. */
export async function appendEventTx<T extends PlatformEventType>(
	tx: Tx,
	conversationId: string,
	type: T,
	payload: EventPayloadMap[T],
	turnId?: string | null,
): Promise<EventRow> {
	const [row] = await appendEventsTx(tx, conversationId, [{ type, payload, turnId }]);
	if (row === undefined) {
		throw ApiError.internal(`failed to insert ${type} event`);
	}
	return row;
}

export function eventNotification(conversationId: string, sequence: number): EventNotification {
	return { conversationId, sequence };
}

/** PUBLISH notifications after the writing transaction committed. Best-effort per message. */
export async function publishEventNotifications(
	publisher: ChannelPublisher,
	notifications: EventNotification[],
): Promise<void> {
	for (const notification of notifications) {
		await publisher.publish(conversationChannel(notification.conversationId), JSON.stringify(notification));
	}
}

/**
 * Standalone batch append through the injectable repository seam: the repository runs one
 * transaction (sequence allocation + inserts), then every notification is published post-commit.
 */
export async function appendEvents(
	deps: { repos: Pick<{ events: EventsRepo }, "events">; redis: ChannelPublisher },
	conversationId: string,
	entries: EventEntry[],
): Promise<EventRow[]> {
	const rows = await deps.repos.events.append(conversationId, entries);
	await publishEventNotifications(
		deps.redis,
		rows.map((row) => eventNotification(conversationId, row.sequence)),
	);
	return rows;
}
