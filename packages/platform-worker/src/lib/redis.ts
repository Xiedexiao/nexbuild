// Redis helpers: client factory, interaction answer channel, and conditional lock primitives
// (turn lease + workspace lock) used by the generation processor and orphan recovery.
import { turnLeaseKey, WORKSPACE_LOCK_TTL_SECONDS, workspaceLockKey } from "@nexbuild/platform-shared";
import { Redis } from "ioredis";

/** Create an ioredis client tuned for BullMQ/pub-sub use (no per-request retry cap). */
export function createRedis(url: string): Redis {
	return new Redis(url, { maxRetriesPerRequest: null, enableOfflineQueue: true });
}

/**
 * Channel where platform-server publishes an interaction answer after POST /interactions/:id/respond.
 * FROZEN cross-WS name (nb:interaction:{id}) — re-exported from platform-shared so worker and server
 * never drift. Message body is JSON; the worker accepts { answer, answeredBy? } or a bare value.
 */
export { interactionChannel } from "@nexbuild/platform-shared";

/** Redis key counting orphan recoveries per turn so requeues stay bounded (TTL 48h). */
export function turnRecoveryKey(turnId: string): string {
	return `nb:turnrecover:${turnId}`;
}

const RENEW_SCRIPT =
	"if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('expire', KEYS[1], ARGV[2]) else return 0 end";
const RELEASE_SCRIPT =
	"if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/** SET key value NX EX ttl — true when the lock was acquired. */
export async function acquireLock(redis: Redis, key: string, value: string, ttlSeconds: number): Promise<boolean> {
	const result = await redis.set(key, value, "EX", ttlSeconds, "NX");
	return result === "OK";
}

/** Refresh TTL only when the lock still holds our value. */
export async function renewLock(redis: Redis, key: string, value: string, ttlSeconds: number): Promise<boolean> {
	const result = await redis.eval(RENEW_SCRIPT, 1, key, value, String(ttlSeconds));
	return result === 1;
}

/** Delete the lock only when it still holds our value. */
export async function releaseLock(redis: Redis, key: string, value: string): Promise<boolean> {
	const result = await redis.eval(RELEASE_SCRIPT, 1, key, value);
	return result === 1;
}

/** Minimal command surface for the stale-lock takeover probe (ioredis Redis satisfies it; tests fake it). */
export interface LockCommands {
	get(key: string): Promise<string | null>;
	exists(key: string): Promise<number>;
	set(key: string, value: string, mode: "EX", ttlSeconds: number): Promise<unknown>;
}

/** Unconditional SET with a fresh TTL (lock takeover); the value stays CAS-compatible with releaseLock. */
export async function forceLock(redis: LockCommands, key: string, value: string, ttlSeconds: number): Promise<boolean> {
	await redis.set(key, value, "EX", ttlSeconds);
	return true;
}

/**
 * Stale self-held workspace-lock takeover (crash recovery). When acquireLock fails but the lock is
 * held by THE SAME turnId and that turn's liveness lease (TTL 120s) is gone, the previous worker
 * incarnation died mid-turn: reclaim the lock (same value, fresh TTL) instead of requeueing every
 * 30s until the 900s wslock TTL burns out. A live lease means a real concurrent incarnation — no
 * takeover; the caller keeps the requeue path and the turnLease NX acquire remains the final
 * duplicate-job defense.
 */
export async function takeOverStaleWorkspaceLock(
	redis: LockCommands,
	projectId: string,
	turnId: string,
	ttlSeconds = WORKSPACE_LOCK_TTL_SECONDS,
): Promise<boolean> {
	const key = workspaceLockKey(projectId);
	const holder = await redis.get(key);
	if (holder !== turnId) return false;
	if ((await redis.exists(turnLeaseKey(turnId))) === 1) return false;
	return forceLock(redis, key, turnId, ttlSeconds);
}
