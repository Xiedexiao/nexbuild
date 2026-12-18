// Redis client factory (BullMQ + pub/sub) and the conditional lock primitives behind the
// reconciler's leader election. Same tuning and same lock shape as platform-worker's lib/redis.ts:
// acquire with SET NX, and renew/release through a Lua script that first checks the stored value, so
// a lease can never be extended or deleted on behalf of another holder.
import { Redis } from "ioredis";

export function createRedis(url: string): Redis {
	return new Redis(url, { maxRetriesPerRequest: null, enableOfflineQueue: true });
}

/**
 * Minimal command surface of the lock primitives (ioredis' Redis satisfies it; tests fake it).
 * Millisecond TTLs (PX) rather than the worker's whole seconds: the reconcile lease is derived from
 * NB_RECONCILE_INTERVAL_MS, whose minimum is 5s, and a 2x TTL must stay exact at that scale.
 */
export interface RedisLockCommands {
	set(key: string, value: string, mode: "PX", ttlMs: number, flag: "NX"): Promise<unknown>;
	eval(script: string, numKeys: number, ...args: string[]): Promise<unknown>;
}

/** PEXPIRE only while the value is still ours: a blind renew would resurrect a lease we already lost. */
const RENEW_PX_SCRIPT =
	"if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('pexpire', KEYS[1], ARGV[2]) else return 0 end";
/** DEL only while the value is still ours: never delete the next leader's lease while shutting down. */
const RELEASE_SCRIPT =
	"if redis.call('get', KEYS[1]) == ARGV[1] then return redis.call('del', KEYS[1]) else return 0 end";

/** SET key value PX ttlMs NX — true when the lock was acquired by this call. */
export async function acquireLockPx(
	redis: RedisLockCommands,
	key: string,
	value: string,
	ttlMs: number,
): Promise<boolean> {
	const result = await redis.set(key, value, "PX", ttlMs, "NX");
	return result === "OK";
}

/** Refresh the TTL only when the lock still holds our value; false means the lease is not ours. */
export async function renewLockPx(
	redis: RedisLockCommands,
	key: string,
	value: string,
	ttlMs: number,
): Promise<boolean> {
	const result = await redis.eval(RENEW_PX_SCRIPT, 1, key, value, String(ttlMs));
	return result === 1;
}

/** Delete the lock only when it still holds our value. */
export async function releaseLock(redis: RedisLockCommands, key: string, value: string): Promise<boolean> {
	const result = await redis.eval(RELEASE_SCRIPT, 1, key, value);
	return result === 1;
}
