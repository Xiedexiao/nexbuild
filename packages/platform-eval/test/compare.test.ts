import { describe, expect, it } from "vitest";
import { compareVariantResults, summarizeVariant } from "../src/compare.ts";
import type { EvalCaseRunResult } from "../src/types.ts";

function result(overrides: Partial<EvalCaseRunResult> & { caseId: string }): EvalCaseRunResult {
	return {
		variant: "baseline",
		repetition: 1,
		passed: true,
		checks: { validate: true, build: true, smoke: "not-run" },
		repairRounds: 0,
		inputTokens: 100,
		outputTokens: 50,
		durationMs: 1000,
		...overrides,
	};
}

describe("summarizeVariant", () => {
	it("aggregates pass rate and token totals", () => {
		const metrics = summarizeVariant([
			result({ caseId: "a", passed: true }),
			result({ caseId: "a", repetition: 2, passed: false }),
			result({ caseId: "b", passed: true }),
		]);
		expect(metrics.cases).toBe(2);
		expect(metrics.total).toBe(3);
		expect(metrics.passed).toBe(2);
		expect(metrics.passRate).toBeCloseTo(2 / 3);
		expect(metrics.totalTokens).toBe(450);
	});
});

describe("compareVariantResults", () => {
	it("promotes when candidate fixes a failing case with no regressions and no cost blowup", () => {
		const baseline = [
			result({ caseId: "a", passed: false, failureSignature: "build:ts2339" }),
			result({ caseId: "b", passed: true }),
		];
		const candidate = [
			result({ caseId: "a", variant: "candidate", passed: true }),
			result({ caseId: "b", variant: "candidate" }),
		];
		const report = compareVariantResults(baseline, candidate);
		expect(report.decision).toBe("promote");
		expect(report.wins).toEqual(["a"]);
		expect(report.losses).toEqual([]);
		expect(report.cases.find((row) => row.caseId === "a")?.signature).toBe("build:ts2339");
	});

	it("rejects on any regression against baseline-passing cases", () => {
		const baseline = [result({ caseId: "a" }), result({ caseId: "b", passed: false })];
		const candidate = [
			result({ caseId: "a", variant: "candidate", passed: false, failureSignature: "build:transform-error" }),
			result({ caseId: "b", variant: "candidate", passed: true }),
		];
		const report = compareVariantResults(baseline, candidate);
		expect(report.decision).toBe("reject");
		expect(report.losses).toEqual(["a"]);
		expect(report.reasons.some((reason) => reason.includes("regressions"))).toBe(true);
	});

	it("rejects when wins are below the minimum", () => {
		const baseline = [result({ caseId: "a", passed: true })];
		const candidate = [result({ caseId: "a", variant: "candidate", passed: true })];
		const report = compareVariantResults(baseline, candidate, { minWins: 1 });
		expect(report.decision).toBe("reject");
		expect(report.reasons.some((reason) => reason.includes("wins 0"))).toBe(true);
	});

	it("rejects when candidate token cost exceeds the ratio", () => {
		const baseline = [result({ caseId: "a", passed: false })];
		const candidate = [
			result({ caseId: "a", variant: "candidate", passed: true, inputTokens: 1000, outputTokens: 500 }),
		];
		const report = compareVariantResults(baseline, candidate, { maxCostRatio: 1.25 });
		expect(report.decision).toBe("reject");
		expect(report.reasons.some((reason) => reason.includes("token cost"))).toBe(true);
	});

	it("rejects when evaluated case count is under the configured minimum", () => {
		const baseline = [result({ caseId: "a", passed: false })];
		const candidate = [result({ caseId: "a", variant: "candidate", passed: true })];
		const report = compareVariantResults(baseline, candidate, { minCases: 3 });
		expect(report.decision).toBe("reject");
		expect(report.reasons.some((reason) => reason.includes("minimum 3"))).toBe(true);
	});

	it("tracks UI score averages and rejects a significant UI score drop", () => {
		const baseline = [
			result({ caseId: "a", passed: false, uiScore: 4.5 }),
			result({ caseId: "b", passed: false, uiScore: 4.0 }),
		];
		const candidate = [
			result({ caseId: "a", variant: "candidate", passed: true, uiScore: 3.6 }),
			result({ caseId: "b", variant: "candidate", passed: true, uiScore: 3.8 }),
		];
		const summary = summarizeVariant(baseline);
		expect(summary.uiScoreAvg).toBe(4.25);
		const report = compareVariantResults(baseline, candidate, { minWins: 1 });
		expect(report.decision).toBe("reject");
		expect(report.reasons.some((reason) => reason.includes("UI score"))).toBe(true);

		const ok = compareVariantResults(
			baseline,
			[
				result({ caseId: "a", variant: "candidate", passed: true, uiScore: 4.4 }),
				result({ caseId: "b", variant: "candidate", passed: true, uiScore: 4.1 }),
			],
			{ minWins: 1 },
		);
		expect(ok.decision).toBe("promote");
	});
});
