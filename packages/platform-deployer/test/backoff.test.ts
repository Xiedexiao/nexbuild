import { describe, expect, test } from "vitest";
import { RepairBackoff, repairSignature } from "../src/deploy/backoff.ts";

function clock(start = 1_000): { now: () => number; advance: (ms: number) => void } {
	let current = start;
	return {
		now: () => current,
		advance: (ms: number) => {
			current += ms;
		},
	};
}

const base = {
	kind: "deploy",
	reason: "container-missing",
	desiredState: "online",
	activeReleaseId: "rel-1",
	rowVersion: 1,
};

describe("repairSignature", () => {
	test("changes when the control plane changes intent", () => {
		const signature = repairSignature(base);
		expect(repairSignature({ ...base })).toBe(signature);
		expect(repairSignature({ ...base, rowVersion: 2 })).not.toBe(signature);
		expect(repairSignature({ ...base, desiredState: "offline" })).not.toBe(signature);
		expect(repairSignature({ ...base, activeReleaseId: "rel-2" })).not.toBe(signature);
		expect(repairSignature({ ...base, reason: "container-stopped" })).not.toBe(signature);
		expect(repairSignature({ ...base, activeReleaseId: null })).toContain("none");
	});
});

describe("RepairBackoff", () => {
	test("allows every attempt until the failure threshold is reached", () => {
		const time = clock();
		const backoff = new RepairBackoff({ maxFailures: 5, backoffMs: 600_000, now: time.now });
		const signature = repairSignature(base);
		for (let attempt = 1; attempt <= 4; attempt++) {
			expect(backoff.shouldSkip("dep-1", signature)).toBe(false);
			const outcome = backoff.recordFailure("dep-1", signature);
			expect(outcome.failures).toBe(attempt);
			expect(outcome.throttledUntil).toBeNull();
		}
		// 5th failure crosses the threshold and opens a 10 minute window
		const fifth = backoff.recordFailure("dep-1", signature);
		expect(fifth.failures).toBe(5);
		expect(fifth.throttledUntil).toBe(time.now() + 600_000);
		expect(backoff.shouldSkip("dep-1", signature)).toBe(true);
	});

	test("retries after the backoff window and backs off again on the next failure", () => {
		const time = clock();
		const backoff = new RepairBackoff({ maxFailures: 2, backoffMs: 60_000, now: time.now });
		const signature = repairSignature(base);
		backoff.recordFailure("dep-1", signature);
		backoff.recordFailure("dep-1", signature);
		expect(backoff.shouldSkip("dep-1", signature)).toBe(true);
		time.advance(60_001);
		expect(backoff.shouldSkip("dep-1", signature)).toBe(false);
		const again = backoff.recordFailure("dep-1", signature);
		expect(again.failures).toBe(3);
		expect(again.throttledUntil).toBe(time.now() + 60_000);
	});

	test("a control-plane intent change resets the throttle immediately", () => {
		const time = clock();
		const backoff = new RepairBackoff({ maxFailures: 2, backoffMs: 600_000, now: time.now });
		const signature = repairSignature(base);
		backoff.recordFailure("dep-1", signature);
		backoff.recordFailure("dep-1", signature);
		expect(backoff.shouldSkip("dep-1", signature)).toBe(true);
		// e.g. an operator presses redeploy: row_version changes -> new signature, run at once
		const redeployed = repairSignature({ ...base, rowVersion: 2 });
		expect(backoff.shouldSkip("dep-1", redeployed)).toBe(false);
		expect(backoff.recordFailure("dep-1", redeployed).failures).toBe(1);
	});

	test("success and explicit reset clear the history", () => {
		const time = clock();
		const backoff = new RepairBackoff({ maxFailures: 2, backoffMs: 600_000, now: time.now });
		const signature = repairSignature(base);
		backoff.recordFailure("dep-1", signature);
		backoff.recordSuccess("dep-1");
		expect(backoff.failures("dep-1")).toBe(0);
		expect(backoff.size).toBe(0);
		backoff.recordFailure("dep-1", signature);
		backoff.reset("dep-1");
		expect(backoff.failures("dep-1")).toBe(0);
	});

	test("deployments are throttled independently", () => {
		const time = clock();
		const backoff = new RepairBackoff({ maxFailures: 1, backoffMs: 600_000, now: time.now });
		const signature = repairSignature(base);
		backoff.recordFailure("dep-1", signature);
		expect(backoff.shouldSkip("dep-1", signature)).toBe(true);
		expect(backoff.shouldSkip("dep-2", signature)).toBe(false);
	});

	test("an unknown deployment is never skipped (queue jobs are not affected either)", () => {
		const backoff = new RepairBackoff({ maxFailures: 1, backoffMs: 600_000 });
		expect(backoff.shouldSkip("never-seen", "any")).toBe(false);
	});
});
