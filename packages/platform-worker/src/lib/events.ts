// Platform event persistence. Rules (shared with platform-server, architecture §6):
// inside one transaction take conversation.latest_sequence + 1, insert the nb_events row, bump the
// conversation counter; after commit PUBLISH {conversationId, sequence} on nb:conv:{id} so SSE
// subscribers replay from Postgres. Payloads must be plain JSON without secrets.

import { conversationChannel, type EventPayloadMap, type PlatformEventType } from "@nexbuild/platform-shared";
import { conversations, events } from "@nexbuild/platform-shared/schema";
import { desc, eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Db } from "./db.ts";
import type { Logger } from "./log.ts";

export interface EventInput<T extends PlatformEventType = PlatformEventType> {
	conversationId: string;
	turnId?: string | null;
	type: T;
	payload: EventPayloadMap[T];
}

export interface AppendedEvent {
	sequence: number;
}

/**
 * Conversation that receives release/preview lifecycle events for a project. Ordering mirrors the
 * server's active-conversation resolution (repos.findByProjectId): newest non-archived branch wins,
 * createdAt then id (uuid v7, time-ordered) as tiebreakers — so release.runtime.* events land in the
 * same stream the API serves as ProjectDto.conversationId. Null when the project has no
 * conversation yet — events are then skipped, never invented.
 */
export async function findLatestConversationId(db: Db, projectId: string): Promise<string | null> {
	const rows = await db
		.select({ id: conversations.id })
		.from(conversations)
		.where(eq(conversations.projectId, projectId))
		.orderBy(desc(sql`(${conversations.archivedAt} IS NULL)`), desc(conversations.createdAt), desc(conversations.id))
		.limit(1);
	return rows[0]?.id ?? null;
}

export interface EventSink {
	appendEvent<T extends PlatformEventType>(input: EventInput<T>): Promise<AppendedEvent | undefined>;
}

export class DbEventSink implements EventSink {
	private db: Db;
	private publisher: Redis;
	private log: Logger | undefined;

	constructor(db: Db, publisher: Redis, log?: Logger) {
		this.db = db;
		this.publisher = publisher;
		this.log = log;
	}

	async appendEvent<T extends PlatformEventType>(input: EventInput<T>): Promise<AppendedEvent | undefined> {
		let sequence: number;
		try {
			sequence = await this.db.transaction(async (tx) => {
				const rows = await tx
					.select({ latestSequence: conversations.latestSequence })
					.from(conversations)
					.where(eq(conversations.id, input.conversationId))
					.for("update");
				const next = (rows[0]?.latestSequence ?? 0) + 1;
				await tx.insert(events).values({
					conversationId: input.conversationId,
					sequence: next,
					turnId: input.turnId ?? null,
					type: input.type,
					payload: input.payload,
				});
				await tx
					.update(conversations)
					.set({ latestSequence: next })
					.where(eq(conversations.id, input.conversationId));
				return next;
			});
		} catch (error) {
			this.log?.error(`appendEvent ${input.type} persist failed`, { error: String(error) });
			return undefined;
		}
		try {
			await this.publisher.publish(
				conversationChannel(input.conversationId),
				JSON.stringify({ conversationId: input.conversationId, sequence }),
			);
		} catch (error) {
			// row is committed; SSE clients still pick it up via replay on the next notification
			this.log?.warn(`appendEvent ${input.type} publish failed`, { error: String(error) });
		}
		return { sequence };
	}
}
