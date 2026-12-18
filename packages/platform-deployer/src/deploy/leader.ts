// Reconciler leader election: exactly one deployer per node id runs the drift sweep.
//
// Why this exists. The reconcile pass inventories ONE Docker daemon but plans against the whole
// database, and its orphan cleanup removes every managed container no nb_deployments row claims.
// Run a second deployer against the same daemon and each instance sees the other's containers as
// orphans and deletes them — the failure mode that used to force operators to hand-set
// NB_RECONCILE_ENABLED=0 on the second instance. KeyedLock (deploy/locks.ts) cannot arbitrate: it is
// in-process. Two distinct NB_NODE_IDs cannot arbitrate either, because both instances legitimately
// share one daemon, one app-data directory and therefore one node id.
//
// So the sweep is gated on a Redis lease instead: SET NX PX to win it, a value-checked PEXPIRE to
// hold it, a value-checked DEL to give it back.
//
// Queue consumption is deliberately NOT gated. It is already safe across processes: BullMQ delivers a
// job once, claimDeploymentNode (deploy/state.ts) awards an unplaced deployment to exactly one node
// with a single `UPDATE … WHERE node_id IS NULL`, and per-deployment work is serialized by KeyedLock.
// A standby instance therefore stays a fully useful queue consumer.
//
// Failure policy is conservative: if Redis cannot be reached we cannot prove we are the only sweeper,
// so we do not sweep. Missing one pass only delays drift repair; two instances repairing the same
// daemon concurrently can delete live containers.
import type { Logger } from "../lib/log.ts";
import { acquireLockPx, type RedisLockCommands, releaseLock, renewLockPx } from "../lib/redis.ts";

/** Redis key holding the reconcile lease of one node id. Value = the holder's instanceId. */
export function reconcileLeaderKey(nodeId: string): string {
	return `nb:reconcile:leader:${nodeId}`;
}

/**
 * Lease length: 2 x the reconcile interval so one slow or missed tick cannot hand leadership to a
 * standby, floored at 30s so a burst of Redis latency has the same effect. A crashed leader is
 * therefore replaced within at most one TTL.
 */
export function reconcileLeaderTtlMs(reconcileIntervalMs: number): number {
	return Math.max(30_000, reconcileIntervalMs * 2);
}

/**
 * Renewal period while the lease is held: a third of the TTL, so two consecutive failed renewals
 * still fit inside it. Needed because a single pass can outlive the TTL on its own — a reconciler
 * driven image build may take 15 min — and a lease that lapses mid-pass is exactly the two-leaders
 * situation this module exists to prevent.
 */
export function reconcileLeaderKeepAliveMs(ttlMs: number): number {
	return Math.max(5_000, Math.floor(ttlMs / 3));
}

export interface ReconcileLeaderOptions {
	redis: RedisLockCommands;
	/** node id the lease is scoped to; instances sharing it share one election */
	nodeId: string;
	/** generated once per process start, so a restarted instance never confuses itself with its corpse */
	instanceId: string;
	ttlMs: number;
	log: Logger;
}

export class ReconcileLeader {
	private readonly redis: RedisLockCommands;
	private readonly key: string;
	private readonly instanceId: string;
	private readonly ttlMs: number;
	private readonly log: Logger;
	private leader = false;
	private timer: NodeJS.Timeout | null = null;

	constructor(options: ReconcileLeaderOptions) {
		this.redis = options.redis;
		this.key = reconcileLeaderKey(options.nodeId);
		this.instanceId = options.instanceId;
		this.ttlMs = options.ttlMs;
		this.log = options.log;
	}

	/** Whether this instance currently believes it holds the lease. */
	get isLeader(): boolean {
		return this.leader;
	}

	/**
	 * Renew our lease, or compete for it when we do not hold one. Returns true only when THIS instance
	 * may run the sweep now. Called before every pass (boot and periodic).
	 *
	 * The value-checked renew doubles as the reclaim path: it only succeeds while the stored value is
	 * still this process' instanceId, so it can never resurrect a lease somebody else took over. Trying
	 * it first means a transient Redis error — which makes us stand down — costs one pass instead of a
	 * whole TTL in which NO instance sweeps (the abandoned lease would also block every NX acquire).
	 *
	 * Never throws: a Redis error is reported as "not the leader" (see the failure policy above).
	 */
	async refresh(): Promise<boolean> {
		try {
			if (await renewLockPx(this.redis, this.key, this.instanceId, this.ttlMs)) {
				if (!this.leader) {
					this.log.info("reconcile leadership reclaimed", { key: this.key, instanceId: this.instanceId });
				}
				this.leader = true;
				return true;
			}
			if (this.leader) {
				this.leader = false;
				this.log.warn("reconcile lease lost; standing down until it can be re-acquired", {
					key: this.key,
					instanceId: this.instanceId,
					ttlMs: this.ttlMs,
				});
			}
			if (await acquireLockPx(this.redis, this.key, this.instanceId, this.ttlMs)) {
				this.leader = true;
				this.log.info("reconcile leader elected", {
					key: this.key,
					instanceId: this.instanceId,
					ttlMs: this.ttlMs,
				});
				return true;
			}
			return false;
		} catch (error) {
			// Conservative on Redis trouble: an unelectable instance must not sweep.
			this.leader = false;
			this.log.warn("reconcile leader election failed; skipping this sweep", {
				key: this.key,
				instanceId: this.instanceId,
				error: String(error),
			});
			return false;
		}
	}

	/**
	 * Start the background renewal that keeps the lease alive across a long pass. Only renews — it
	 * never competes — so a standby stays a standby between sweeps.
	 */
	startKeepAlive(): void {
		if (this.timer !== null) return;
		const everyMs = reconcileLeaderKeepAliveMs(this.ttlMs);
		this.timer = setInterval(() => {
			void this.keepAlive();
		}, everyMs);
		this.timer.unref?.();
	}

	private async keepAlive(): Promise<void> {
		if (!this.leader) return;
		try {
			if (await renewLockPx(this.redis, this.key, this.instanceId, this.ttlMs)) return;
			this.log.warn("reconcile lease no longer ours; standing down", {
				key: this.key,
				instanceId: this.instanceId,
			});
		} catch (error) {
			this.log.warn("reconcile lease renewal failed; standing down until Redis recovers", {
				key: this.key,
				instanceId: this.instanceId,
				error: String(error),
			});
		}
		this.leader = false;
	}

	/** Stop renewing and give the lease back, so a replacement can take over without waiting out the TTL. */
	async release(): Promise<void> {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
		if (!this.leader) return;
		this.leader = false;
		try {
			await releaseLock(this.redis, this.key, this.instanceId);
		} catch (error) {
			// shutdown best effort: the TTL retires the lease on its own
			this.log.warn("reconcile lease release failed", { key: this.key, error: String(error) });
		}
	}
}
