// Per-deployment backoff for reconcile-driven repairs.
//
// A reconcile action can fail permanently (e.g. an invalid image reference): without a memo the
// reconciler retries it every 30s forever, logging an error each time and never converging (live
// case: a slug with "_" next to "-" produced an unparseable image ref and the same failure repeated
// for 8+ minutes). After `maxFailures` consecutive failures of the SAME attempt signature the
// deployment drops to one attempt per `backoffMs`; the counter resets on success, and whenever the
// signature changes (control-plane intent: desired_state / active_release_id / row_version).
//
// Deliberately NOT used for queue jobs: `NB_RECONCILE_*` throttling only affects repair attempts the
// reconciler initiates, so a user action always runs immediately.
export interface AttemptMemo {
	signature: string;
	failures: number;
	/** epoch ms; no attempt before this time when the signature is unchanged */
	nextAttemptAt: number;
}

export interface RepairBackoffOptions {
	/** consecutive failures before throttling starts */
	maxFailures: number;
	/** how long to wait between attempts once throttled */
	backoffMs: number;
	now?: () => number;
}

export interface FailureOutcome {
	failures: number;
	/** set when this failure crossed the threshold (epoch ms until the next allowed attempt) */
	throttledUntil: number | null;
}

export class RepairBackoff {
	private readonly options: Required<RepairBackoffOptions>;
	private readonly memos = new Map<string, AttemptMemo>();

	constructor(options: RepairBackoffOptions) {
		this.options = {
			maxFailures: Math.max(1, options.maxFailures),
			backoffMs: Math.max(1_000, options.backoffMs),
			now: options.now ?? Date.now,
		};
	}

	/** true when this attempt must be skipped (same signature still inside its backoff window). */
	shouldSkip(key: string, signature: string): boolean {
		const memo = this.memos.get(key);
		if (memo === undefined) return false;
		if (memo.signature !== signature) return false; // intent changed: try again immediately
		return memo.nextAttemptAt > this.options.now();
	}

	/** Record a failed attempt; returns the running count and, once throttled, the retry time. */
	recordFailure(key: string, signature: string): FailureOutcome {
		const now = this.options.now();
		const previous = this.memos.get(key);
		const failures = previous !== undefined && previous.signature === signature ? previous.failures + 1 : 1;
		const throttled = failures >= this.options.maxFailures;
		const nextAttemptAt = throttled ? now + this.options.backoffMs : 0;
		this.memos.set(key, { signature, failures, nextAttemptAt });
		return { failures, throttledUntil: throttled ? nextAttemptAt : null };
	}

	/** A successful attempt clears the memo (the deployment is healthy again). */
	recordSuccess(key: string): void {
		this.memos.delete(key);
	}

	/** Forget a deployment that needs no repair at all (e.g. a queue job already fixed it). */
	reset(key: string): void {
		this.memos.delete(key);
	}

	failures(key: string): number {
		return this.memos.get(key)?.failures ?? 0;
	}

	/** configured failure threshold (used to log exactly once when throttling kicks in). */
	get threshold(): number {
		return this.options.maxFailures;
	}

	get size(): number {
		return this.memos.size;
	}
}

/** Attempt signature: changes whenever the control plane changes what should happen. */
export function repairSignature(input: {
	kind: string;
	reason: string;
	desiredState: string;
	activeReleaseId: string | null;
	rowVersion: number;
}): string {
	return `${input.kind}|${input.reason}|${input.desiredState}|${input.activeReleaseId ?? "none"}|${input.rowVersion}`;
}
