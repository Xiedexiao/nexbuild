// Orphaned publish recovery — the explicit compensation QUEUE_JOB_OPTIONS.attempts:1 promises.
//
// A release row enters state='building' when the api enqueues QUEUE_PUBLISH, and only the worker's
// publish handler ever moves it out. If that job is lost — a BullMQ ghost consumer on shared redis, a
// flush, `removeOnFail` pruning, or the worker dying between the DB write and the enqueue — the row
// stays 'building' forever: the UI spins, nothing retries, and unlike turns (generation/orphan.ts)
// and previews (reapIdlePreviews) there was no sweep for it.
//
// Age alone is not proof of abandonment: `npm ci` + `vite build` inside a container legitimately runs
// for many minutes. A row is only reaped when it is stale AND the publish queue holds no
// waiting/active/delayed job for it (the jobId IS the releaseId, so the lookup is exact). Per-release
// NX locks with a TTL below the sweep interval make it safe under multiple worker replicas, and the
// UPDATE inside failRelease is conditional on state='building', so a release that finishes while the
// sweep is running is left alone.
import { conversations, releases } from "@nexbuild/platform-shared/schema";
import type { Queue } from "bullmq";
import { and, desc, eq, isNull, lt } from "drizzle-orm";
import { failRelease, type PublishDeps } from "./processor.ts";

/** Older than this AND with no live job = abandoned. Above the 15min npm-install + 20min build budget. */
export const STALE_RELEASE_AFTER_MS = 45 * 60_000;
/** Per-release winner lock; TTL must stay below the 60s sweep interval. */
export const RELEASE_SWEEP_LOCK_TTL_SECONDS = 45;
/** Job states that mean "some worker is still going to finish this". */
const LIVE_JOB_STATES: ReadonlySet<string> = new Set([
	"waiting",
	"active",
	"delayed",
	"waiting-children",
	"prioritized",
]);

/**
 * Whether a BullMQ job state means the release will still be handled. Getting this wrong in the
 * permissive direction fails a build that is legitimately running (npm ci can take 15 minutes); in
 * the restrictive direction it leaves abandoned rows stuck, which is merely the bug this sweep fixes.
 * So the set is deliberately every non-terminal state, and only completed/failed are treated as gone.
 */
export function isLivePublishJobState(state: string): boolean {
	return LIVE_JOB_STATES.has(state);
}

export function releaseSweepKey(releaseId: string): string {
	return `nb:publishsweep:${releaseId}`;
}

export interface PublishOrphanDeps extends PublishDeps {
	/** The QUEUE_PUBLISH handle, used only to check whether a job for a release still exists. */
	publishQueue: Queue;
}

export interface PublishOrphanSummary {
	scanned: number;
	failed: number;
	/** Stale by age but a job is still live, so left alone. */
	skippedLiveJob: number;
}

export interface PublishOrphanOptions {
	now?: () => Date;
	staleAfterMs?: number;
	/** Identity written into the sweep lock; defaults to pid+random so replicas never collide. */
	workerId?: string;
}

export async function recoverOrphanReleases(
	deps: PublishOrphanDeps,
	options: PublishOrphanOptions = {},
): Promise<PublishOrphanSummary> {
	const now = options.now ?? (() => new Date());
	const staleAfterMs = options.staleAfterMs ?? STALE_RELEASE_AFTER_MS;
	const workerId = options.workerId ?? `worker-${process.pid}-${Math.random().toString(36).slice(2, 10)}`;
	const summary: PublishOrphanSummary = { scanned: 0, failed: 0, skippedLiveJob: 0 };

	const cutoff = new Date(now().getTime() - staleAfterMs);
	const stale = await deps.db
		.select({
			id: releases.id,
			version: releases.version,
			projectId: releases.projectId,
		})
		.from(releases)
		.where(and(eq(releases.state, "building"), lt(releases.createdAt, cutoff)));
	summary.scanned = stale.length;
	if (stale.length === 0) return summary;

	for (const release of stale) {
		// Exactly one replica may reap a given release; a redis failure means "skip this cycle", never
		// "assume I won" — two workers failing the same release would emit two release.failed events.
		let won = false;
		try {
			won =
				(await deps.redis.set(
					releaseSweepKey(release.id),
					workerId,
					"EX",
					RELEASE_SWEEP_LOCK_TTL_SECONDS,
					"NX",
				)) === "OK";
		} catch (error) {
			deps.log.warn("release sweep lock unavailable; skipping this cycle", {
				releaseId: release.id,
				error: String(error),
			});
			continue;
		}
		if (!won) continue;

		let liveJob = false;
		try {
			const job = await deps.publishQueue.getJob(release.id);
			if (job !== undefined) {
				const state = await job.getState();
				liveJob = isLivePublishJobState(state);
			}
		} catch (error) {
			// Cannot prove the job is gone, so fail safe and leave the row for the next sweep.
			deps.log.warn("publish queue state unavailable; leaving release alone", {
				releaseId: release.id,
				error: String(error),
			});
			continue;
		}
		if (liveJob) {
			summary.skippedLiveJob += 1;
			continue;
		}

		const [conversation] = await deps.db
			.select({ id: conversations.id })
			.from(conversations)
			.where(and(eq(conversations.projectId, release.projectId), isNull(conversations.archivedAt)))
			.orderBy(desc(conversations.createdAt))
			.limit(1);
		await failRelease(
			deps,
			release.id,
			release.version,
			conversation?.id ?? null,
			`发布任务丢失：release 在 building 状态超过 ${Math.round(staleAfterMs / 60_000)} 分钟且队列中已无对应作业（ORPHAN_RECOVERY）`,
			undefined,
		);
		summary.failed += 1;
	}
	return summary;
}
