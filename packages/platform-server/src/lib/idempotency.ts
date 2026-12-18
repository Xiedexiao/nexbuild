// Idempotency-Key support for state-changing commands (§5).
// Redis: SETNX nb:idem:{key} = sha256(method+path+body) TTL 24h; cached response under
// nb:idem:resp:{key}. Same key + same hash replays the cached response; same key + different
// hash is a 409 CONFLICT. 5xx responses release the claim so clients can retry.
import { createHash } from "node:crypto";
import { IDEMPOTENCY_PREFIX, IDEMPOTENCY_TTL_SECONDS } from "@nexbuild/platform-shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import type { Redis } from "ioredis";
import { ApiError } from "./errors.ts";

/** Minimal redis surface used by the idempotency logic (mockable in unit tests). */
export interface IdempotencyRedis {
	setNxEx(key: string, value: string, ttlSeconds: number): Promise<boolean>;
	setEx(key: string, value: string, ttlSeconds: number): Promise<void>;
	get(key: string): Promise<string | null>;
	del(keys: string[]): Promise<void>;
}

export interface IdempotencyKeys {
	claimKey: string;
	responseKey: string;
}

export function idempotencyKeys(key: string): IdempotencyKeys {
	return {
		claimKey: `${IDEMPOTENCY_PREFIX}${key}`,
		responseKey: `${IDEMPOTENCY_PREFIX}resp:${key}`,
	};
}

/** Deterministic JSON serialization with sorted object keys (stable across key orderings). */
export function canonicalJson(value: unknown): string {
	if (value === null || typeof value !== "object") return JSON.stringify(value) ?? "null";
	if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
	const entries = Object.entries(value as Record<string, unknown>)
		.filter(([, item]) => item !== undefined)
		.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0));
	return `{${entries.map(([k, v]) => `${JSON.stringify(k)}:${canonicalJson(v)}`).join(",")}}`;
}

export function idempotencyHash(method: string, path: string, body: unknown): string {
	return createHash("sha256")
		.update(`${method}\n${path}\n${canonicalJson(body ?? null)}`)
		.digest("hex");
}

export interface CachedResponse {
	statusCode: number;
	contentType: string | null;
	body: string;
}

export interface IdempotencyClaim {
	key: string;
	claimKey: string;
	responseKey: string;
}

export type IdempotencyDecision =
	| { action: "proceed"; claim: IdempotencyClaim }
	| { action: "replay"; response: CachedResponse }
	| { action: "conflict"; message: string; retryable: boolean };

/** Pure decision step against the redis store. */
export async function beginIdempotency(
	store: IdempotencyRedis,
	key: string,
	hash: string,
): Promise<IdempotencyDecision> {
	const { claimKey, responseKey } = idempotencyKeys(key);
	const claimed = await store.setNxEx(claimKey, hash, IDEMPOTENCY_TTL_SECONDS);
	if (claimed) {
		return { action: "proceed", claim: { key, claimKey, responseKey } };
	}
	const storedHash = await store.get(claimKey);
	if (storedHash !== hash) {
		return {
			action: "conflict",
			message: "Idempotency-Key was already used for a different request",
			retryable: false,
		};
	}
	const cached = await store.get(responseKey);
	if (cached === null) {
		return {
			action: "conflict",
			message: "a request with this Idempotency-Key is still being processed",
			retryable: true,
		};
	}
	try {
		const parsed = JSON.parse(cached) as CachedResponse;
		if (typeof parsed.statusCode === "number" && typeof parsed.body === "string") {
			return { action: "replay", response: parsed };
		}
	} catch {
		// corrupt cache entry — fall through and treat as in-flight conflict
	}
	return {
		action: "conflict",
		message: "a request with this Idempotency-Key is still being processed",
		retryable: true,
	};
}

/** Called from onSend: cache completed responses, release the claim on 5xx. */
export async function endIdempotency(
	store: IdempotencyRedis,
	claim: IdempotencyClaim,
	statusCode: number,
	contentType: string | null,
	body: string,
): Promise<void> {
	if (statusCode >= 500) {
		await store.del([claim.claimKey, claim.responseKey]);
		return;
	}
	const cached: CachedResponse = { statusCode, contentType, body };
	await store.setEx(claim.responseKey, JSON.stringify(cached), IDEMPOTENCY_TTL_SECONDS);
}

/** Adapter from a live ioredis client to the mockable store interface. */
export function createRedisIdempotencyStore(redis: Redis): IdempotencyRedis {
	return {
		async setNxEx(key, value, ttlSeconds) {
			const result = await redis.set(key, value, "EX", ttlSeconds, "NX");
			return result === "OK";
		},
		async setEx(key, value, ttlSeconds) {
			await redis.set(key, value, "EX", ttlSeconds);
		},
		async get(key) {
			return redis.get(key);
		},
		async del(keys) {
			if (keys.length > 0) await redis.del(...keys);
		},
	};
}

const MAX_KEY_LENGTH = 200;

export interface IdempotencyRequestState {
	claim: IdempotencyClaim;
	replay: boolean;
}

/**
 * preHandler factory. `required`: missing header is a 400. Optional mode honors the header
 * when present. Sends the cached response (and skips the handler) on replay.
 */
export function idempotencyPreHandler(
	store: IdempotencyRedis,
	options: { required: boolean },
): (request: FastifyRequest, reply: FastifyReply) => Promise<void> {
	return async (request, reply) => {
		const header = request.headers["idempotency-key"];
		const key = typeof header === "string" ? header.trim() : "";
		if (key.length === 0) {
			if (options.required) {
				throw ApiError.validation("Idempotency-Key header is required for this request");
			}
			return;
		}
		if (key.length > MAX_KEY_LENGTH) {
			throw ApiError.validation("Idempotency-Key header is too long");
		}
		const path = request.url.split("?")[0] ?? request.url;
		const hash = idempotencyHash(request.method, path, request.body ?? null);
		const decision = await beginIdempotency(store, key, hash);
		if (decision.action === "proceed") {
			request.idempotency = { claim: decision.claim, replay: false };
			return;
		}
		if (decision.action === "replay") {
			request.idempotency = { claim: { key, ...idempotencyKeys(key) }, replay: true };
			reply.header("content-type", decision.response.contentType ?? "application/json; charset=utf-8");
			reply.header("idempotent-replayed", "true");
			await reply.code(decision.response.statusCode).send(decision.response.body);
			return;
		}
		throw new ApiError(409, "CONFLICT", decision.message, undefined, decision.retryable);
	};
}

/** onSend hook: persist the response for later replays; release claims on server errors. */
export function idempotencyOnSend(
	store: IdempotencyRedis,
): (request: FastifyRequest, reply: FastifyReply, payload: string) => Promise<string> {
	return async (request, reply, payload) => {
		const state = request.idempotency;
		if (state !== undefined && !state.replay) {
			const contentType = reply.getHeader("content-type");
			await endIdempotency(
				store,
				state.claim,
				reply.statusCode,
				typeof contentType === "string" ? contentType : null,
				payload,
			);
		}
		return payload;
	};
}
