// Published-app usage recording: the /apps/{slug}/* serving path must not pay a DB round trip per
// request, so hits land in an in-memory buffer and a periodic flush upserts the sums into
// nb_app_usage_daily (one write per app per window). A replica crash loses at most one window of
// counters — acceptable for usage stats, and multi-replica safe because each replica flushes its
// own buffer into the aggregate.
import type { Repositories } from "../repos/types.ts";

/** One served hit: a successful request carries its latency; a 5xx response counts as an error. */
export interface UsageHit {
	/** true = the app (or its upstream runtime) answered 5xx. */
	error?: boolean;
	/** Response time in ms (successful requests only). */
	latencyMs?: number;
}

export interface UsageRecorder {
	/** Hot path: count one served request for the app's project. Sync, never throws. */
	record(projectId: string, hit?: UsageHit): void;
	/** Upsert the current buffer immediately (also the shape used by tests). */
	flush(): Promise<void>;
	/** Flush and stop the background timer. */
	close(): Promise<void>;
}

const FLUSH_INTERVAL_MS = 30_000;

export function createUsageRecorder(repos: Repositories, intervalMs: number = FLUSH_INTERVAL_MS): UsageRecorder {
	// project -> (buffered hits, newest hit time); swapped wholesale on flush.
	let buffered = new Map<string, { count: number; errors: number; latencySumMs: number; lastRequestAt: Date }>();

	const flush = async (): Promise<void> => {
		if (buffered.size === 0) return;
		const batch = buffered;
		buffered = new Map();
		const day = new Date().toISOString().slice(0, 10); // UTC calendar day
		const inputs = [...batch.entries()].map(([projectId, hit]) => ({
			projectId,
			day,
			count: hit.count,
			errors: hit.errors,
			latencySumMs: hit.latencySumMs,
			lastRequestAt: hit.lastRequestAt,
		}));
		try {
			await repos.appUsage.record(inputs);
		} catch {
			// Put the counters back so a transient DB outage does not silently drop usage; the next
			// window retries with the merged buffer. Worst case (process death) loses one window.
			for (const [projectId, hit] of batch.entries()) {
				const current = buffered.get(projectId);
				if (current === undefined) {
					buffered.set(projectId, hit);
				} else {
					current.count += hit.count;
					current.errors += hit.errors;
					current.latencySumMs += hit.latencySumMs;
					if (current.lastRequestAt < hit.lastRequestAt) current.lastRequestAt = hit.lastRequestAt;
				}
			}
		}
	};

	let timer: NodeJS.Timeout | null = null;
	if (intervalMs > 0 && Number.isFinite(intervalMs)) {
		timer = setInterval(() => {
			void flush();
		}, intervalMs);
		timer.unref();
	}

	return {
		record(projectId, hit = {}) {
			const now = new Date();
			let entry = buffered.get(projectId);
			if (entry === undefined) {
				entry = { count: 0, errors: 0, latencySumMs: 0, lastRequestAt: now };
				buffered.set(projectId, entry);
			}
			entry.count += 1;
			if (hit.error === true) entry.errors += 1;
			if (typeof hit.latencyMs === "number" && Number.isFinite(hit.latencyMs)) {
				entry.latencySumMs += Math.max(0, Math.round(hit.latencyMs));
			}
			entry.lastRequestAt = now;
		},
		flush,
		async close() {
			if (timer !== null) clearInterval(timer);
			timer = null;
			await flush();
		},
	};
}

/** UTC "YYYY-MM-DD" for the usage "today" bucket (must match the recorder's day). */
export function usageDay(date: Date = new Date()): string {
	return date.toISOString().slice(0, 10);
}
