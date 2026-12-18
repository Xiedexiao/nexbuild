// Reconciler leader election (deploy/leader.ts) + the Reconciler gate that consumes it.
//
// The invariant under test is the one that used to need a hand-set NB_RECONCILE_ENABLED=0: of every
// set of deployer instances sharing one Docker daemon (i.e. one node id), at most one may run a
// reconcile pass — including when the leader stalls, when its lease expires, and when Redis itself
// misbehaves.
import { describe, expect, test, vi } from "vitest";
import {
	ReconcileLeader,
	reconcileLeaderKeepAliveMs,
	reconcileLeaderKey,
	reconcileLeaderTtlMs,
} from "../src/deploy/leader.ts";
import { KeyedLock } from "../src/deploy/locks.ts";
import { Reconciler, type ReconcilerDeps } from "../src/deploy/reconcile.ts";
import type { Logger } from "../src/lib/log.ts";
import { acquireLockPx, type RedisLockCommands, releaseLock, renewLockPx } from "../src/lib/redis.ts";

const NODE = "node-a";
const KEY = reconcileLeaderKey(NODE);
const TTL = 60_000;

/**
 * In-memory Redis for the lock primitives: SET NX PX, and EVAL of exactly the two value-checked
 * scripts renewLockPx/releaseLockPx send. Unlike the worker's fake this one models expiry, because
 * "the lease lapsed and a standby took over" is the behaviour being asserted. Time is manual, so a
 * test never waits for a real TTL.
 */
interface FakeRedis extends RedisLockCommands {
	/** fake clock in ms */
	now(): number;
	advance(ms: number): void;
	/** flip to true to make every command reject: a Redis outage */
	down: boolean;
	value(key: string): string | null;
	expiresAt(key: string): number | null;
}

function fakeRedis(): FakeRedis {
	let now = 0;
	let down = false;
	const store = new Map<string, { value: string; expiresAt: number }>();
	const guard = (): void => {
		if (down) throw new Error("redis connection lost");
	};
	const prune = (): void => {
		for (const [key, entry] of store) {
			if (entry.expiresAt <= now) store.delete(key);
		}
	};
	const fake: FakeRedis = {
		now: () => now,
		advance: (ms: number) => {
			now += ms;
		},
		get down(): boolean {
			return down;
		},
		set down(value: boolean) {
			down = value;
		},
		value: (key: string) => {
			prune();
			return store.get(key)?.value ?? null;
		},
		expiresAt: (key: string) => {
			prune();
			return store.get(key)?.expiresAt ?? null;
		},
		async set(key: string, value: string, _mode: "PX", ttlMs: number, flag: "NX"): Promise<unknown> {
			guard();
			prune();
			if (flag === "NX" && store.has(key)) return null;
			store.set(key, { value, expiresAt: now + ttlMs });
			return "OK";
		},
		async eval(script: string, _numKeys: number, ...args: string[]): Promise<unknown> {
			guard();
			prune();
			const key = args[0] ?? "";
			const expected = args[1] ?? "";
			// the value check is the whole point: a renew/release for somebody else's lease is a no-op
			if (store.get(key)?.value !== expected) return 0;
			if (script.includes("pexpire")) {
				const entry = store.get(key);
				if (entry === undefined) return 0;
				entry.expiresAt = now + Number.parseInt(args[2] ?? "0", 10);
				return 1;
			}
			if (script.includes("del")) {
				store.delete(key);
				return 1;
			}
			throw new Error(`fake redis: unsupported script: ${script}`);
		},
	};
	return fake;
}

interface RecordingLog extends Logger {
	lines: Array<{ level: string; message: string }>;
}

function recordingLog(): RecordingLog {
	const lines: Array<{ level: string; message: string }> = [];
	const record = (level: string, message: string): void => {
		lines.push({ level, message });
	};
	return {
		lines,
		info: (message) => record("info", message),
		warn: (message) => record("warn", message),
		error: (message) => record("error", message),
		debug: (message) => record("debug", message),
	};
}

function instance(redis: RedisLockCommands, instanceId: string, log: Logger, ttlMs = TTL): ReconcileLeader {
	return new ReconcileLeader({ redis, nodeId: NODE, instanceId, ttlMs, log });
}

describe("lease shape", () => {
	test("the key is scoped per node id", () => {
		expect(reconcileLeaderKey("node-a")).toBe("nb:reconcile:leader:node-a");
		expect(reconcileLeaderKey("node-b")).toBe("nb:reconcile:leader:node-b");
	});

	test("the ttl survives one missed tick but never drops below 30s", () => {
		expect(reconcileLeaderTtlMs(30_000)).toBe(60_000);
		expect(reconcileLeaderTtlMs(120_000)).toBe(240_000);
		expect(reconcileLeaderTtlMs(5_000)).toBe(30_000);
	});

	test("the keep-alive renews several times inside one ttl", () => {
		expect(reconcileLeaderKeepAliveMs(60_000)).toBe(20_000);
		expect(reconcileLeaderKeepAliveMs(30_000)).toBe(10_000);
	});
});

describe("two instances on one daemon", () => {
	test("exactly one wins the election and the other skips the sweep", async () => {
		const redis = fakeRedis();
		const a = instance(redis, "inst-a", recordingLog());
		const b = instance(redis, "inst-b", recordingLog());

		const results = await Promise.all([a.refresh(), b.refresh()]);
		expect(results.filter((allowed) => allowed)).toHaveLength(1);
		const winner = results[0] === true ? "inst-a" : "inst-b";
		expect(redis.value(KEY)).toBe(winner);
		expect(a.isLeader).toBe(results[0] === true);
		expect(b.isLeader).toBe(results[1] === true);
	});

	test("the standby keeps losing while the leader holds the lease", async () => {
		const redis = fakeRedis();
		const a = instance(redis, "inst-a", recordingLog());
		const b = instance(redis, "inst-b", recordingLog());
		expect(await a.refresh()).toBe(true);

		for (let pass = 0; pass < 3; pass++) {
			redis.advance(TTL / 2);
			expect(await b.refresh()).toBe(false);
			expect(await a.refresh()).toBe(true);
			expect(redis.value(KEY)).toBe("inst-a");
		}
		expect(b.isLeader).toBe(false);
	});
});

describe("takeover", () => {
	test("a stalled leader's lease expires and the standby takes over", async () => {
		const redis = fakeRedis();
		const a = instance(redis, "inst-a", recordingLog());
		const b = instance(redis, "inst-b", recordingLog());
		expect(await a.refresh()).toBe(true);

		// a stalled (or partitioned) leader never renewed: the lease is gone
		redis.advance(TTL + 1);
		expect(await b.refresh()).toBe(true);
		expect(redis.value(KEY)).toBe("inst-b");
		expect(b.isLeader).toBe(true);

		// the old leader must notice on its next attempt and stay out
		expect(await a.refresh()).toBe(false);
		expect(a.isLeader).toBe(false);
		expect(redis.value(KEY)).toBe("inst-b");
	});

	test("a clean shutdown hands the lease over without waiting out the ttl", async () => {
		const redis = fakeRedis();
		const a = instance(redis, "inst-a", recordingLog());
		const b = instance(redis, "inst-b", recordingLog());
		expect(await a.refresh()).toBe(true);

		await a.release();
		expect(redis.value(KEY)).toBeNull();
		expect(a.isLeader).toBe(false);
		expect(await b.refresh()).toBe(true);
	});

	test("the keep-alive renews during a pass that outlives the ttl", async () => {
		vi.useFakeTimers();
		try {
			const redis = fakeRedis();
			const a = instance(redis, "inst-a", recordingLog());
			expect(await a.refresh()).toBe(true);
			a.startKeepAlive();
			const b = instance(redis, "inst-b", recordingLog());

			// a 15 min reconciler-driven image build: the sweep is still open, only the lease ticks
			for (let elapsed = 0; elapsed < 4 * TTL; elapsed += TTL / 2) {
				await vi.advanceTimersByTimeAsync(reconcileLeaderKeepAliveMs(TTL));
				redis.advance(TTL / 2);
				expect(await b.refresh()).toBe(false);
			}
			expect(redis.value(KEY)).toBe("inst-a");
			await a.release();
		} finally {
			vi.useRealTimers();
		}
	});
});

describe("renewal is value-checked, never blind", () => {
	test("a lost lease is not renewed back and the new holder's expiry is untouched", async () => {
		const redis = fakeRedis();
		const log = recordingLog();
		const a = instance(redis, "inst-a", log);
		expect(await a.refresh()).toBe(true);

		redis.advance(TTL + 1);
		const b = instance(redis, "inst-b", recordingLog());
		expect(await b.refresh()).toBe(true);
		const expiry = redis.expiresAt(KEY);

		// a blind PEXPIRE here would extend (and effectively keep) a lease that is no longer ours
		expect(await a.refresh()).toBe(false);
		expect(a.isLeader).toBe(false);
		expect(redis.value(KEY)).toBe("inst-b");
		expect(redis.expiresAt(KEY)).toBe(expiry);
		expect(log.lines.some((line) => line.level === "warn")).toBe(true);
	});

	test("renewLockPx refuses a lease held by another instance", async () => {
		const redis = fakeRedis();
		expect(await acquireLockPx(redis, KEY, "inst-b", TTL)).toBe(true);
		redis.advance(10_000);
		// a different holder cannot extend the lease: the expiry must not move at all
		expect(await renewLockPx(redis, KEY, "inst-a", TTL)).toBe(false);
		expect(redis.value(KEY)).toBe("inst-b");
		expect(redis.expiresAt(KEY)).toBe(TTL);
		// the real holder can
		expect(await renewLockPx(redis, KEY, "inst-b", TTL)).toBe(true);
		expect(redis.expiresAt(KEY)).toBe(10_000 + TTL);
	});

	test("releaseLock only deletes our own lease", async () => {
		const redis = fakeRedis();
		expect(await acquireLockPx(redis, KEY, "inst-b", TTL)).toBe(true);
		expect(await releaseLock(redis, KEY, "inst-a")).toBe(false);
		expect(redis.value(KEY)).toBe("inst-b");
		expect(await releaseLock(redis, KEY, "inst-b")).toBe(true);
		expect(redis.value(KEY)).toBeNull();
	});

	test("acquireLockPx never overwrites a live lease", async () => {
		const redis = fakeRedis();
		expect(await acquireLockPx(redis, KEY, "inst-a", TTL)).toBe(true);
		expect(await acquireLockPx(redis, KEY, "inst-b", TTL)).toBe(false);
		expect(redis.value(KEY)).toBe("inst-a");
	});
});

describe("Redis outage: fail closed, never throw into the loop", () => {
	test("a failing renew drops leadership instead of sweeping", async () => {
		const redis = fakeRedis();
		const a = instance(redis, "inst-a", recordingLog());
		expect(await a.refresh()).toBe(true);

		redis.down = true;
		await expect(a.refresh()).resolves.toBe(false);
		expect(a.isLeader).toBe(false);
	});

	test("a failing acquire never claims leadership", async () => {
		const redis = fakeRedis();
		redis.down = true;
		const a = instance(redis, "inst-a", recordingLog());
		await expect(a.refresh()).resolves.toBe(false);
		expect(a.isLeader).toBe(false);
	});

	test("the failing keep-alive stands down, and Redis recovery re-elects", async () => {
		vi.useFakeTimers();
		try {
			const redis = fakeRedis();
			const a = instance(redis, "inst-a", recordingLog());
			expect(await a.refresh()).toBe(true);
			a.startKeepAlive();

			redis.down = true;
			await vi.advanceTimersByTimeAsync(reconcileLeaderKeepAliveMs(TTL));
			expect(a.isLeader).toBe(false);

			redis.down = false;
			expect(await a.refresh()).toBe(true);
			await a.release();
		} finally {
			vi.useRealTimers();
		}
	});

	test("release swallows a Redis failure during shutdown", async () => {
		const redis = fakeRedis();
		const a = instance(redis, "inst-a", recordingLog());
		expect(await a.refresh()).toBe(true);
		redis.down = true;
		await expect(a.release()).resolves.toBeUndefined();
		expect(a.isLeader).toBe(false);
	});
});

/**
 * Deps that record every touch: a skipped pass must not read the database or the daemon at all. Each
 * stub throws as well, so a wrongly executed pass fails loudly instead of returning canned rows.
 */
function recordingDeps(): { deps: ReconcilerDeps; calls: string[]; log: RecordingLog } {
	const calls: string[] = [];
	const log = recordingLog();
	const touch = (name: string): never => {
		calls.push(name);
		throw new Error(`${name} must not run on a skipped reconcile pass`);
	};
	const deps = {
		env: { nodeId: NODE, appDataHostDir: "/host/deploy/data/apps" },
		db: { select: () => touch("db.select") },
		engine: { listContainers: () => touch("engine.listContainers") },
		events: { appendEvent: () => touch("events.appendEvent") },
		log,
		locks: new KeyedLock(),
	} as unknown as ReconcilerDeps;
	return { deps, calls, log };
}

describe("Reconciler leader gate", () => {
	test("a standby skips the whole pass, quietly", async () => {
		const { deps, calls, log } = recordingDeps();
		const reconciler = new Reconciler(deps, { intervalMs: 30_000, leaderGate: async () => false });

		await reconciler.tick();
		await expect(reconciler.runIfLeader("boot")).resolves.toBeNull();

		expect(calls).toEqual([]);
		// a standby ticks every interval: this must be debug, never a warn flood
		expect(log.lines.filter((line) => line.level === "warn")).toEqual([]);
		expect(log.lines.filter((line) => line.level === "debug").length).toBe(2);
	});

	test("an election error is contained and the pass is skipped", async () => {
		const { deps, calls, log } = recordingDeps();
		const reconciler = new Reconciler(deps, {
			intervalMs: 30_000,
			leaderGate: async () => {
				throw new Error("redis connection lost");
			},
		});

		// runIfLeader has no catch of its own: this is the "never reaches the interval callback" proof
		await expect(reconciler.runIfLeader("periodic")).resolves.toBeNull();
		await reconciler.tick();
		expect(calls).toEqual([]);
		expect(log.lines.filter((line) => line.level === "warn").length).toBe(2);
	});

	test("the leader sweeps (the gate is consulted, not cached)", async () => {
		const { deps, calls } = recordingDeps();
		let asked = 0;
		const reconciler = new Reconciler(deps, {
			intervalMs: 30_000,
			leaderGate: async () => {
				asked += 1;
				return true;
			},
		});

		await reconciler.tick();
		expect(asked).toBe(1);
		// the pass ran and hit the first stub: proof the gate did not silently skip it
		expect(calls).toContain("db.select");
	});

	test("without a gate the reconciler sweeps, as before", async () => {
		const { deps, calls } = recordingDeps();
		const reconciler = new Reconciler(deps, { intervalMs: 30_000 });
		await reconciler.tick();
		expect(calls).toContain("db.select");
	});
});
