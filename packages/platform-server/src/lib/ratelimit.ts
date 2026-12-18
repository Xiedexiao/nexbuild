// Rate limiting: fixed-window counters in Redis, shared by every replica.
//
// The counter is armed with `SET key 1 EX window NX` and only incremented when the key already
// existed. The previous INCR-then-EXPIRE pair was two round trips and not atomic: a replica killed
// between them left a counter with NO expiry, which then grew forever and banned that IP
// permanently — an availability incident triggered by an unlucky restart. With this order there is
// no instant where the key exists without a TTL, and no Lua script or new redis verb is needed.
//
// Counters live in Redis (not process memory) so the budget is per-platform, not per-replica:
// adding replicas must not multiply an attacker's allowance.
import { LOGIN_RATE_PREFIX } from "@nexbuild/platform-shared";
import { ApiError } from "./errors.ts";

export const LOGIN_RATE_MAX_ATTEMPTS = 5;
export const LOGIN_RATE_WINDOW_SECONDS = 60;

/**
 * Prefix for the general /api/v1 budget. Server-local on purpose: unlike LOGIN_RATE_PREFIX no other
 * package reads these keys, so they are not part of the frozen cross-service contract.
 */
export const API_RATE_PREFIX = "nb:api:";
/** Per-IP requests per minute allowed across /api/v1. Sized for a busy SPA, not for a crawler. */
export const API_RATE_MAX_REQUESTS = 900;
export const API_RATE_WINDOW_SECONDS = 60;

/** Minimal redis surface (mockable in unit tests). */
export interface RateLimitRedis {
	set(key: string, value: string, options?: { nx?: boolean; exSeconds?: number }): Promise<boolean>;
	incr(key: string): Promise<number>;
	ttl(key: string): Promise<number>;
	expire(key: string, seconds: number): Promise<unknown>;
}

export function loginRateKey(ip: string): string {
	return `${LOGIN_RATE_PREFIX}${ip}`;
}

export function apiRateKey(ip: string): string {
	return `${API_RATE_PREFIX}${ip}`;
}

/**
 * Consume one token from a fixed-window counter. `SET NX EX` arms the window on first use, `INCR`
 * counts every later hit; both are single commands and neither can leave an immortal key behind.
 * The hot path is therefore ONE round trip (a fresh window) or two (an existing one).
 */
export async function consumeRateToken(redis: RateLimitRedis, key: string, windowSeconds: number): Promise<number> {
	const created = await redis.set(key, "1", { nx: true, exSeconds: windowSeconds });
	return created ? 1 : redis.incr(key);
}

async function assertWithinBudget(
	redis: RateLimitRedis,
	key: string,
	maxAttempts: number,
	windowSeconds: number,
	message: string,
): Promise<void> {
	const count = await consumeRateToken(redis, key, windowSeconds);
	if (count <= maxAttempts) return;
	// TTL is only read on the rejected path, so an allowed request never pays the third round trip.
	const ttl = await redis.ttl(key);
	// A key left without TTL (e.g. created by an older counter implementation) would lock its IP
	// forever once exceeded; re-arm the window so the lockout always expires.
	if (ttl === -1) await redis.expire(key, windowSeconds).catch(() => false);
	throw ApiError.rateLimited(message, ttl >= 0 ? ttl : windowSeconds);
}

export async function assertLoginRateAllowed(
	redis: RateLimitRedis,
	ip: string,
	maxAttempts: number = LOGIN_RATE_MAX_ATTEMPTS,
	windowSeconds: number = LOGIN_RATE_WINDOW_SECONDS,
): Promise<void> {
	await assertWithinBudget(
		redis,
		loginRateKey(ip),
		maxAttempts,
		windowSeconds,
		"too many login attempts, try again later",
	);
}

/**
 * General /api/v1 budget. Exempt: liveness/readiness probes (they come from the orchestrator, often
 * without a meaningful client IP, and throttling them gets healthy replicas killed).
 */
export async function assertApiRateAllowed(
	redis: RateLimitRedis,
	ip: string,
	maxRequests: number = API_RATE_MAX_REQUESTS,
	windowSeconds: number = API_RATE_WINDOW_SECONDS,
): Promise<void> {
	if (maxRequests <= 0) return;
	await assertWithinBudget(redis, apiRateKey(ip), maxRequests, windowSeconds, "too many requests, slow down");
}
