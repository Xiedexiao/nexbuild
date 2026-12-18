// Tiny keyed async mutex: one deployment is mutated by at most one actor at a time (queue job vs.
// 30s reconciler vs. internal API call), so container operations never interleave for a project.
export class KeyedLock {
	private chains = new Map<string, Promise<unknown>>();

	async run<T>(key: string, fn: () => Promise<T>): Promise<T> {
		const previous = this.chains.get(key) ?? Promise.resolve();
		const next = previous.then(fn, fn);
		// keep the chain alive but never let a rejection poison the next waiter
		this.chains.set(
			key,
			next.then(
				() => undefined,
				() => undefined,
			),
		);
		try {
			return await next;
		} finally {
			const current = this.chains.get(key);
			if (current !== undefined) {
				// drop the entry once nothing else queued behind us
				const settled = await Promise.race([current.then(() => true), Promise.resolve(false)]);
				if (settled) this.chains.delete(key);
			}
		}
	}

	get pending(): number {
		return this.chains.size;
	}
}

/**
 * Counting semaphore for the memory-bound section of a deployment.
 *
 * Queue concurrency (NB_DEPLOY_CONCURRENCY) is deliberately higher than 1 so one 15-minute image
 * build does not block every restart/stop/remove behind it. But a build is not memory-cheap:
 * buildReleaseContext peaks at roughly 3x the packed context (the per-file buffers, the tar padding
 * copies, and the final Buffer.concat that then stays alive for the whole POST /build), so several
 * simultaneous 128MB contexts OOM a 1GiB container. This gate lets lifecycle commands run at full
 * concurrency while only NB_BUILD_CONCURRENCY builds are in flight.
 */
export class Semaphore {
	private readonly permits: number;
	private inUse = 0;
	private readonly waiters: (() => void)[] = [];

	constructor(permits: number) {
		this.permits = Math.max(1, permits);
	}

	async run<T>(fn: () => Promise<T>): Promise<T> {
		if (this.inUse >= this.permits) {
			// Wait for a hand-off. The releaser transfers its permit directly instead of freeing and
			// re-taking it, so the count can never be over-subscribed by a caller that slips in between
			// the decrement and this continuation resuming.
			await new Promise<void>((resolve) => this.waiters.push(resolve));
		} else {
			this.inUse += 1;
		}
		try {
			return await fn();
		} finally {
			const next = this.waiters.shift();
			if (next !== undefined) next();
			else this.inUse -= 1;
		}
	}

	get capacity(): number {
		return this.permits;
	}

	get waiting(): number {
		return this.waiters.length;
	}
}
