// Redis access layer: endpoint parsing plus a minimal injectable RedisLike surface
// (general commands + dedicated pub/sub subscribers) so routes never touch ioredis directly.
//
// Pub/sub connections are MULTIPLEXED. ioredis requires one dedicated connection per subscribe-mode
// client, so opening one per SSE stream caps concurrency at the Redis `maxclients` limit and then
// multiplies that cap by the number of api replicas (10k streams over 4 replicas = 40k connections).
// Instead the first `subscriber()` call opens a single shared connection and every handle returned
// afterwards is a refcounted view over it: SUBSCRIBE is issued once per distinct channel, and
// incoming messages are dispatched in-process to the handles watching that channel.
import type { Redis } from "ioredis";
import type { RedisEndpoint } from "../deps.ts";

export function parseRedisUrl(url: string): RedisEndpoint {
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		throw new Error(`invalid REDIS_URL: ${url}`);
	}
	if (parsed.protocol !== "redis:" && parsed.protocol !== "rediss:") {
		throw new Error(`invalid REDIS_URL protocol: ${parsed.protocol} (expected redis:// or rediss://)`);
	}
	const endpoint: RedisEndpoint = {
		host: parsed.hostname.length > 0 ? parsed.hostname : "127.0.0.1",
		port: parsed.port.length > 0 ? Number.parseInt(parsed.port, 10) : 6379,
	};
	if (parsed.username.length > 0) endpoint.username = decodeURIComponent(parsed.username);
	if (parsed.password.length > 0) endpoint.password = decodeURIComponent(parsed.password);
	const dbPath = parsed.pathname.replace(/^\//, "");
	if (dbPath.length > 0) {
		const db = Number.parseInt(dbPath, 10);
		if (Number.isInteger(db) && db >= 0) endpoint.db = db;
	}
	if (parsed.protocol === "rediss:") endpoint.tls = {};
	return endpoint;
}

export interface RedisSetOptions {
	/** Fail (return false) when the key already exists (SET NX). */
	nx?: boolean;
	/** Time-to-live in whole seconds (SET EX). */
	exSeconds?: number;
}

/** Minimal publish surface (satisfied by RedisLike; faked in tests). */
export interface ChannelPublisher {
	publish(channel: string, message: string): Promise<unknown>;
}

/**
 * A pub/sub view over the shared subscribe connection. Handlers only receive messages for channels
 * this handle subscribed to; `close()` releases exactly this handle's channels and handlers.
 */
export interface RedisSubscriberHandle {
	subscribe(channel: string): Promise<void>;
	unsubscribe(channel: string): Promise<void>;
	/** Register a message handler; returns the disposer. */
	onMessage(handler: (channel: string, message: string) => void): () => void;
	close(): Promise<void>;
}

type MessageHandler = (channel: string, message: string) => void;

interface SubscriberState {
	channels: Set<string>;
	handlers: Set<MessageHandler>;
}

interface SharedSubscriber {
	acquire(): RedisSubscriberHandle;
	close(): Promise<void>;
}

/**
 * One lazily-opened subscribe connection shared by every handle, with per-channel refcounts so the
 * real SUBSCRIBE/UNSUBSCRIBE is issued only on the 0->1 and 1->0 transitions.
 */
function createSharedSubscriber(client: Redis): SharedSubscriber {
	let connection: Redis | null = null;
	const watchersByChannel = new Map<string, Set<SubscriberState>>();

	function sharedConnection(): Redis {
		if (connection !== null) return connection;
		const sub = client.duplicate();
		sub.on("error", (error: Error) => {
			console.error("[redis subscriber] error:", error.message);
		});
		sub.on("message", (channel: string, message: string) => {
			const watchers = watchersByChannel.get(channel);
			if (watchers === undefined) return;
			// Snapshot both sets: a handler may unsubscribe or close during dispatch.
			for (const state of [...watchers]) {
				for (const handler of [...state.handlers]) handler(channel, message);
			}
		});
		connection = sub;
		return sub;
	}

	/** Drop `state` from one channel's watcher set; UNSUBSCRIBE when it was the last one. */
	async function release(state: SubscriberState, sub: Redis, channel: string): Promise<void> {
		state.channels.delete(channel);
		const watchers = watchersByChannel.get(channel);
		if (watchers === undefined) return;
		watchers.delete(state);
		if (watchers.size > 0) return;
		watchersByChannel.delete(channel);
		await sub.unsubscribe(channel);
	}

	return {
		acquire(): RedisSubscriberHandle {
			const sub = sharedConnection();
			const state: SubscriberState = { channels: new Set(), handlers: new Set() };
			return {
				async subscribe(channel) {
					let watchers = watchersByChannel.get(channel);
					if (watchers === undefined) {
						watchers = new Set();
						watchersByChannel.set(channel, watchers);
					}
					const first = watchers.size === 0;
					watchers.add(state);
					state.channels.add(channel);
					if (first) await sub.subscribe(channel);
				},
				async unsubscribe(channel) {
					await release(state, sub, channel);
				},
				onMessage(handler) {
					state.handlers.add(handler);
					return () => {
						state.handlers.delete(handler);
					};
				},
				async close() {
					for (const channel of [...state.channels]) await release(state, sub, channel);
					state.handlers.clear();
				},
			};
		},
		async close() {
			watchersByChannel.clear();
			const sub = connection;
			connection = null;
			if (sub === null) return;
			try {
				await sub.quit();
			} catch {
				sub.disconnect();
			}
		},
	};
}

/** The redis surface the platform-server needs; mockable in tests. */
export interface RedisLike {
	get(key: string): Promise<string | null>;
	/** Returns true when the value was stored (false on an NX miss). */
	set(key: string, value: string, options?: RedisSetOptions): Promise<boolean>;
	setEx(key: string, value: string, seconds: number): Promise<void>;
	del(key: string): Promise<void>;
	incr(key: string): Promise<number>;
	expire(key: string, seconds: number): Promise<unknown>;
	/** Push onto a Redis list (guidance queue for a running turn); creates the key when missing. */
	lpush(key: string, value: string): Promise<number>;
	/** Remaining TTL in seconds; -2 when the key is gone, -1 when it has no expiry. */
	ttl(key: string): Promise<number>;
	publish(channel: string, message: string): Promise<number>;
	ping(): Promise<string>;
	subscriber(): Promise<RedisSubscriberHandle>;
	/** Quit the shared subscribe connection (process shutdown). Fakes may omit it. */
	closeSubscriber?(): Promise<void>;
}

/** Wrap a live ioredis client into the injectable RedisLike surface. */
export function wrapRedis(client: Redis): RedisLike {
	const shared = createSharedSubscriber(client);
	return {
		get(key) {
			return client.get(key);
		},
		async set(key, value, options) {
			const nx = options?.nx === true;
			const ex = options?.exSeconds;
			let result: "OK" | null;
			if (nx && ex !== undefined) result = await client.set(key, value, "EX", ex, "NX");
			else if (nx) result = await client.set(key, value, "NX");
			else if (ex !== undefined) result = await client.set(key, value, "EX", ex);
			else result = await client.set(key, value);
			return result === "OK";
		},
		async setEx(key, value, seconds) {
			await client.set(key, value, "EX", seconds);
		},
		async del(key) {
			await client.del(key);
		},
		incr(key) {
			return client.incr(key);
		},
		expire(key, seconds) {
			return client.expire(key, seconds);
		},
		lpush(key, value) {
			return client.lpush(key, value);
		},
		ttl(key) {
			return client.ttl(key);
		},
		publish(channel, message) {
			return client.publish(channel, message);
		},
		ping() {
			return client.ping();
		},
		async subscriber() {
			return shared.acquire();
		},
		closeSubscriber() {
			return shared.close();
		},
	};
}
