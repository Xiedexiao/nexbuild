// Orphan recovery sweep (taskbook §2 + ws3 spec §1 + orchestrator durability ruling). Runs at
// startup and then periodically (index.ts, every 60s alongside the idle-preview reaper).
// Two scans:
// 1. turns stuck in running/waiting_user whose redis lease is gone (worker died): requeued with
//    attempt+1 up to a bounded number of recoveries (session resume in turn-runner), then failed
//    with a readable turn.failed event. The recovery counter lives in redis (TTL 48h) because the
//    attempt count only existed in the lost BullMQ job payload.
// 2. STALE QUEUED turns (state=queued, created before STALE_QUEUED_AFTER_MS) whose BullMQ job is
//    missing from the queue (ghost consumer on a shared redis completing jobs no-op against a
//    different DB, redis flush, job removal): same bounded recovery budget, then failed. Never
//    requeued blindly — the queue must be inspectable and the job provably absent.
// Multi-replica safety (documented per ruling):
// - per-turn sweep lock: SET nb:turnsweep:{turnId} <workerId> NX EX 45 (TTL < 60s sweep interval)
//   — only the winner increments the recovery budget and plans a requeue for that turn this cycle;
// - requeues carry jobId `recovery-{turnId}-{attempt}`: BullMQ ignores adds whose jobId already
//   exists (including completed jobs, retained 1h by QUEUE_JOB_OPTIONS.removeOnComplete), so even
//   a lost sweep lock cannot duplicate a recovery job;
// - downstream, turn-runner's lease SET NX + terminal-state skip make any residual duplicate
//   execution a no-op.
// The decision logic is a pure planner (planOrphanActions) so the state machine is unit-testable.

import { type GenerationJob, QUEUE_JOB_OPTIONS, turnLeaseKey } from "@nexbuild/platform-shared";
import { conversations, interactions, turns } from "@nexbuild/platform-shared/schema";
import type { Queue } from "bullmq";
import { and, eq, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import type { Db } from "../lib/db.ts";
import type { EventSink } from "../lib/events.ts";
import type { Logger } from "../lib/log.ts";
import { turnRecoveryKey } from "../lib/redis.ts";

export const MAX_TURN_RECOVERIES = 2;
const RECOVERY_COUNTER_TTL_SECONDS = 48 * 3600;

/** A queued turn younger than this is assumed to have a live job (api writes the row before the add). */
export const STALE_QUEUED_AFTER_MS = 90_000;
/** Per-turn winner lock for the sweep; TTL must stay below the 60s sweep interval. */
export const SWEEP_LOCK_TTL_SECONDS = 45;

export function turnSweepKey(turnId: string): string {
	return `nb:turnsweep:${turnId}`;
}

/** Idempotent BullMQ jobId for recovery requeues (see header: dedupes across replicas/cycles). */
export function recoveryJobId(turnId: string, attempt: number): string {
	return `recovery-${turnId}-${attempt}`;
}

export interface OrphanRecoveryDeps {
	db: Db;
	redis: Redis;
	events: EventSink;
	generationQueue: Queue<GenerationJob>;
	log: Logger;
	/** identity used as the sweep-lock value; defaults to a per-call random id */
	workerId?: string;
}

export interface OrphanRecoveryResult {
	scanned: number;
	requeued: number;
	failed: number;
}

// ---------- pure planner ----------

export interface OrphanCandidate {
	turnId: string;
	conversationId: string;
	/** undefined when the conversation row is missing */
	projectId?: string;
}

export interface OrphanPlanInput {
	/** turns in running/waiting_user */
	stuckTurns: OrphanCandidate[];
	/** turns whose redis turn lease still exists (a live worker owns them) */
	leasedTurnIds: ReadonlySet<string>;
	/** post-increment recovery counters per candidate (stuck and stale-queued alike) */
	recoveryCounts: ReadonlyMap<string, number>;
	/** stale turns in state=queued (already filtered by STALE_QUEUED_AFTER_MS) */
	queuedTurns: OrphanCandidate[];
	/** turnIds present in the BullMQ queue; null when the queue could not be inspected */
	queueTurnIds: ReadonlySet<string> | null;
	/** turns whose sweep lock was held by another replica this cycle */
	sweepLostTurnIds?: ReadonlySet<string>;
}

export type OrphanAction =
	| { type: "requeue"; turnId: string; conversationId: string; projectId: string; attempt: number }
	| { type: "fail"; turnId: string; conversationId: string }
	| {
			type: "skip";
			turnId: string;
			reason: "leased" | "conversation-missing" | "queue-unavailable" | "job-present" | "sweep-lost";
	  };

export function planOrphanActions(input: OrphanPlanInput): OrphanAction[] {
	const actions: OrphanAction[] = [];
	for (const turn of input.stuckTurns) {
		if (input.leasedTurnIds.has(turn.turnId)) {
			actions.push({ type: "skip", turnId: turn.turnId, reason: "leased" });
			continue;
		}
		if (input.sweepLostTurnIds?.has(turn.turnId)) {
			actions.push({ type: "skip", turnId: turn.turnId, reason: "sweep-lost" });
			continue;
		}
		const recoveries = input.recoveryCounts.get(turn.turnId) ?? MAX_TURN_RECOVERIES + 1;
		if (turn.projectId === undefined) {
			actions.push({ type: "fail", turnId: turn.turnId, conversationId: turn.conversationId });
			continue;
		}
		if (recoveries <= MAX_TURN_RECOVERIES) {
			actions.push({
				type: "requeue",
				turnId: turn.turnId,
				conversationId: turn.conversationId,
				projectId: turn.projectId,
				attempt: recoveries + 1,
			});
		} else {
			actions.push({ type: "fail", turnId: turn.turnId, conversationId: turn.conversationId });
		}
	}
	for (const turn of input.queuedTurns) {
		if (input.queueTurnIds === null) {
			actions.push({ type: "skip", turnId: turn.turnId, reason: "queue-unavailable" });
			continue;
		}
		if (input.queueTurnIds.has(turn.turnId)) {
			actions.push({ type: "skip", turnId: turn.turnId, reason: "job-present" });
			continue;
		}
		if (input.leasedTurnIds.has(turn.turnId)) {
			// a worker picked the job up between the DB scan and the lease probe
			actions.push({ type: "skip", turnId: turn.turnId, reason: "leased" });
			continue;
		}
		if (input.sweepLostTurnIds?.has(turn.turnId)) {
			actions.push({ type: "skip", turnId: turn.turnId, reason: "sweep-lost" });
			continue;
		}
		if (turn.projectId === undefined) {
			actions.push({ type: "skip", turnId: turn.turnId, reason: "conversation-missing" });
			continue;
		}
		const recoveries = input.recoveryCounts.get(turn.turnId) ?? MAX_TURN_RECOVERIES + 1;
		if (recoveries <= MAX_TURN_RECOVERIES) {
			actions.push({
				type: "requeue",
				turnId: turn.turnId,
				conversationId: turn.conversationId,
				projectId: turn.projectId,
				attempt: recoveries + 1,
			});
		} else {
			actions.push({ type: "fail", turnId: turn.turnId, conversationId: turn.conversationId });
		}
	}
	return actions;
}

// ---------- IO shell ----------

const QUEUE_JOB_STATES = ["waiting", "delayed", "active", "prioritized"] as const;

async function collectQueueTurnIds(queue: Queue<GenerationJob>, log: Logger): Promise<Set<string> | null> {
	try {
		const jobs = await queue.getJobs([...QUEUE_JOB_STATES]);
		const ids = new Set<string>();
		for (const job of jobs) {
			const data = job.data as Partial<GenerationJob> | undefined;
			if (typeof data?.turnId === "string") ids.add(data.turnId);
		}
		return ids;
	} catch (error) {
		log.warn("queue inspection failed; skipping queued-turn requeue scan", { error: String(error) });
		return null;
	}
}

export async function recoverOrphanTurns(deps: OrphanRecoveryDeps): Promise<OrphanRecoveryResult> {
	const result: OrphanRecoveryResult = { scanned: 0, requeued: 0, failed: 0 };
	const workerId = deps.workerId ?? `sweep-${process.pid}-${Date.now()}`;

	const stuckRows = await deps.db
		.select()
		.from(turns)
		.where(inArray(turns.state, ["running", "waiting_user"]));
	const queuedCutoff = new Date(Date.now() - STALE_QUEUED_AFTER_MS);
	const queuedRows = await deps.db
		.select()
		.from(turns)
		.where(and(eq(turns.state, "queued"), sql`${turns.createdAt} < ${queuedCutoff}`));
	if (stuckRows.length === 0 && queuedRows.length === 0) return result;

	// resolve conversation → project for every candidate (single lookup per conversation)
	const conversationIds = new Set([...stuckRows, ...queuedRows].map((row) => row.conversationId));
	const projectByConversation = new Map<string, string>();
	for (const conversationId of conversationIds) {
		const rows = await deps.db
			.select({ projectId: conversations.projectId })
			.from(conversations)
			.where(eq(conversations.id, conversationId))
			.limit(1);
		const projectId = rows[0]?.projectId;
		if (projectId !== undefined) projectByConversation.set(conversationId, projectId);
	}

	const leasedTurnIds = new Set<string>();
	const recoveryCounts = new Map<string, number>();
	const sweepLostTurnIds = new Set<string>();

	/** True when this replica won the per-turn sweep lock (NX); false on loss or redis failure. */
	const winSweep = async (turnId: string): Promise<boolean> => {
		try {
			const won = await deps.redis.set(turnSweepKey(turnId), workerId, "EX", SWEEP_LOCK_TTL_SECONDS, "NX");
			return won === "OK";
		} catch (error) {
			deps.log.warn("sweep lock unavailable; skipping turn this cycle", { turnId, error: String(error) });
			return false;
		}
	};
	const countRecovery = async (turnId: string): Promise<number> => {
		try {
			const recoveries = await deps.redis.incr(turnRecoveryKey(turnId));
			if (recoveries === 1) await deps.redis.expire(turnRecoveryKey(turnId), RECOVERY_COUNTER_TTL_SECONDS);
			return recoveries;
		} catch (error) {
			deps.log.warn("recovery counter unavailable; failing orphan turn", { turnId, error: String(error) });
			return MAX_TURN_RECOVERIES + 1;
		}
	};

	for (const turn of stuckRows) {
		result.scanned += 1;
		let leased = false;
		try {
			leased = (await deps.redis.exists(turnLeaseKey(turn.id))) === 1;
		} catch (error) {
			deps.log.warn("lease probe failed; treating turn as leased (skip)", { turnId: turn.id, error: String(error) });
			leased = true; // fail-safe: never recover a turn we cannot prove is orphaned
		}
		if (leased) {
			leasedTurnIds.add(turn.id);
			continue;
		}
		if (!(await winSweep(turn.id))) {
			sweepLostTurnIds.add(turn.id);
			continue;
		}
		recoveryCounts.set(turn.id, await countRecovery(turn.id));
	}

	const queueTurnIds =
		queuedRows.length > 0 ? await collectQueueTurnIds(deps.generationQueue, deps.log) : new Set<string>();
	for (const turn of queuedRows) {
		result.scanned += 1;
		if (queueTurnIds?.has(turn.id)) continue; // job present: healthy
		let leased = false;
		try {
			leased = (await deps.redis.exists(turnLeaseKey(turn.id))) === 1;
		} catch (error) {
			deps.log.warn("lease probe failed; treating queued turn as leased (skip)", {
				turnId: turn.id,
				error: String(error),
			});
			leased = true;
		}
		if (leased) {
			leasedTurnIds.add(turn.id);
			continue;
		}
		if (queueTurnIds === null || !(await winSweep(turn.id))) {
			// queue-unavailable turns get no sweep attempt; sweep losers are marked
			if (queueTurnIds !== null) sweepLostTurnIds.add(turn.id);
			continue;
		}
		recoveryCounts.set(turn.id, await countRecovery(turn.id));
	}

	const toCandidate = (row: { id: string; conversationId: string }): OrphanCandidate => ({
		turnId: row.id,
		conversationId: row.conversationId,
		projectId: projectByConversation.get(row.conversationId),
	});
	const actions = planOrphanActions({
		stuckTurns: stuckRows.map(toCandidate),
		leasedTurnIds,
		recoveryCounts,
		queuedTurns: queuedRows.map(toCandidate),
		queueTurnIds,
		sweepLostTurnIds,
	});

	for (const action of actions) {
		if (action.type === "skip") continue;
		const wasStuck = stuckRows.some((row) => row.id === action.turnId);
		if (action.type === "requeue") {
			if (wasStuck) {
				// expire pending interactions of the interrupted run before resuming
				await deps.db
					.update(interactions)
					.set({ state: "expired", answer: "worker 重启，交互已过期", answeredAt: new Date() })
					.where(and(eq(interactions.turnId, action.turnId), eq(interactions.state, "pending")))
					.catch(() => {});
				// A rescued turn is consumed by the runner's conditional claim, which only accepts
				// state=queued — so the row must go back to queued BEFORE the job is enqueued (a
				// stale running row, or a finished_at left over from an interrupted finalize, would
				// make the claim skip the turn and strand it). Conditional: a turn that turned
				// terminal meanwhile (e.g. the user cancelled it) is left untouched and the requeued
				// job then exits through the same claim guard.
				await deps.db
					.update(turns)
					.set({ state: "queued", finishedAt: null })
					.where(and(eq(turns.id, action.turnId), inArray(turns.state, ["running", "waiting_user"])))
					.catch((error: unknown) => {
						deps.log.warn("orphan turn requeue state reset failed", {
							turnId: action.turnId,
							error: String(error),
						});
					});
			}
			await deps.generationQueue.add(
				"generation",
				{
					conversationId: action.conversationId,
					turnId: action.turnId,
					projectId: action.projectId,
					attempt: action.attempt,
				},
				{ ...QUEUE_JOB_OPTIONS, jobId: recoveryJobId(action.turnId, action.attempt) },
			);
			result.requeued += 1;
			deps.log.info("orphan turn requeued", { turnId: action.turnId, attempt: action.attempt, wasStuck });
			continue;
		}
		const errorText = wasStuck
			? "worker 多次重启后仍未完成该轮生成，已终止；请重新发送消息"
			: "该轮生成任务多次投递后均未被正常执行（消费者异常或队列丢失），已终止；请重新发送消息";
		await deps.db
			.update(turns)
			.set({ state: "failed", error: errorText, finishedAt: new Date() })
			.where(and(eq(turns.id, action.turnId), inArray(turns.state, ["running", "waiting_user", "queued"])));
		await deps.db
			.update(conversations)
			.set({ status: "idle", currentTurnId: null })
			.where(and(eq(conversations.id, action.conversationId), eq(conversations.currentTurnId, action.turnId)));
		await deps.events.appendEvent({
			conversationId: action.conversationId,
			turnId: action.turnId,
			type: "turn.failed",
			payload: { turnId: action.turnId, error: errorText, code: "ORPHAN_RECOVERY" },
		});
		await deps.events.appendEvent({
			conversationId: action.conversationId,
			turnId: action.turnId,
			type: "run.state.changed",
			payload: { turnId: action.turnId, state: "failed" },
		});
		result.failed += 1;
		deps.log.warn("orphan turn failed after max recoveries", { turnId: action.turnId, wasStuck });
	}
	return result;
}
