// Drizzle/pg repositories: conversation events (sequence allocation per frozen §6) and
// interaction answers.
import type { EventRow, InteractionRow } from "@nexbuild/platform-shared/schema";
import { conversations, events as eventsTable, interactions, projects } from "@nexbuild/platform-shared/schema";
import { and, asc, eq, gt } from "drizzle-orm";
import type { Db } from "../deps.ts";
import { appendEventsTx } from "../lib/events.ts";
import type { EventEntry, EventsRepo, InteractionsRepo } from "./types.ts";

export function createPgEvents(db: Db): EventsRepo {
	return {
		async append(conversationId, entries: EventEntry[]): Promise<EventRow[]> {
			if (entries.length === 0) return [];
			return db.transaction(async (tx) => appendEventsTx(tx, conversationId, entries));
		},
		async listAfter(conversationId, after, limit) {
			return db
				.select()
				.from(eventsTable)
				.where(and(eq(eventsTable.conversationId, conversationId), gt(eventsTable.sequence, after)))
				.orderBy(asc(eventsTable.sequence))
				.limit(limit);
		},
	};
}

export function createPgInteractions(db: Db): InteractionsRepo {
	return {
		async findWithOwnership(interactionId) {
			const [row] = await db
				.select({ interaction: interactions, conversation: conversations, project: projects })
				.from(interactions)
				.innerJoin(conversations, eq(interactions.conversationId, conversations.id))
				.innerJoin(projects, eq(conversations.projectId, projects.id))
				.where(eq(interactions.id, interactionId))
				.limit(1);
			return row;
		},
		async markAnswered(id, input): Promise<InteractionRow | undefined> {
			const [row] = await db
				.update(interactions)
				.set({
					state: "answered",
					answer: input.answer ?? null,
					answeredBy: input.answeredBy,
					answeredAt: input.answeredAt,
				})
				.where(and(eq(interactions.id, id), eq(interactions.state, "pending")))
				.returning();
			return row;
		},
	};
}
