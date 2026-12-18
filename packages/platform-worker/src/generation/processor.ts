// BullMQ processor for QUEUE_GENERATION. Thin adapter over runGenerationTurn: the runner handles
// every terminal state itself, so unexpected throws here are logged and rethrown for job bookkeeping.
// Payload tolerance: the frozen queue contract (queue.ts) carries {conversationId,turnId,projectId,
// attempt}; the taskbook wire minimum is {conversationId,turnId} — a missing projectId is backfilled
// from the conversation row so both producer styles work.

import type { GenerationJob } from "@nexbuild/platform-shared";
import { conversations } from "@nexbuild/platform-shared/schema";
import type { Job } from "bullmq";
import { eq } from "drizzle-orm";
import { runGenerationTurn, type TurnRunDeps } from "../engine/turn-runner.ts";

export function createGenerationProcessor(deps: TurnRunDeps): (job: Job<GenerationJob>) => Promise<void> {
	return async (job: Job<GenerationJob>) => {
		const data = job.data as Partial<GenerationJob> | undefined;
		if (typeof data?.conversationId !== "string" || typeof data?.turnId !== "string") {
			deps.log.warn("malformed generation job payload; dropping", { jobId: job.id, data });
			return;
		}
		let projectId = typeof data.projectId === "string" && data.projectId !== "" ? data.projectId : undefined;
		if (projectId === undefined) {
			const rows = await deps.db
				.select({ projectId: conversations.projectId })
				.from(conversations)
				.where(eq(conversations.id, data.conversationId))
				.limit(1);
			projectId = rows[0]?.projectId;
		}
		if (projectId === undefined) {
			deps.log.warn("conversation missing for generation job; dropping", {
				jobId: job.id,
				conversationId: data.conversationId,
			});
			return;
		}
		const full: GenerationJob = {
			conversationId: data.conversationId,
			turnId: data.turnId,
			projectId,
			attempt:
				typeof data.attempt === "number" && Number.isInteger(data.attempt) && data.attempt >= 1 ? data.attempt : 1,
		};
		deps.log.info("generation job start", { turnId: full.turnId, attempt: full.attempt, jobId: job.id });
		try {
			await runGenerationTurn(deps, full);
		} catch (error) {
			deps.log.error("generation job crashed outside runner safeguards", {
				turnId: full.turnId,
				error: String(error),
			});
			throw error;
		}
	};
}
