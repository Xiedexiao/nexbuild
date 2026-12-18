// 配对评估判定（纯函数）：baseline 与 candidate 在同一 case×重复次数上的通过率对比。
// 晋升门槛：零回归（baseline 通过的 case candidate 必须通过）+ 胜出量达到阈值 + 成本不劣化超阈值。
import type { EvalCaseRunResult } from "./types.ts";

export interface VariantMetrics {
	cases: number;
	repetitions: number;
	passed: number;
	total: number;
	passRate: number;
	totalTokens: number;
	totalDurationMs: number;
	/** 所有带 uiScore 的 case 平均值（0-5）；无评分样本时为 null。 */
	uiScoreAvg: number | null;
}

export interface CompareThresholds {
	/** 晋升所需的最小胜出 case 数（默认 1）。 */
	minWins?: number;
	/** 候选 token 成本相对基线允许的最大倍数（默认 1.25；基线为 0 时跳过该检查）。 */
	maxCostRatio?: number;
	/** 候选 uiScore 均值相对基线允许的最大下降（默认 0.5；双方均无评分时跳过）。 */
	maxUiScoreDrop?: number;
	/** 评估集要求的至少不同 case 数（默认 1）。 */
	minCases?: number;
}

export interface EvalCaseComparison {
	caseId: string;
	baselinePassed: boolean;
	candidatePassed: boolean;
	repairRounds?: number;
	signature?: string;
}

export interface EvalComparison {
	decision: "promote" | "reject";
	reasons: string[];
	baseline: VariantMetrics;
	candidate: VariantMetrics;
	wins: string[];
	losses: string[];
	cases: EvalCaseComparison[];
}

export function summarizeVariant(results: readonly EvalCaseRunResult[]): VariantMetrics {
	const distinctCases = new Set(results.map((r) => r.caseId));
	const repetitions = results.length > 0 ? results.length / Math.max(1, distinctCases.size) : 0;
	const passed = results.filter((r) => r.passed).length;
	const scored = results.filter((r) => typeof r.uiScore === "number");
	const uiScoreAvg = scored.length === 0 ? null : scored.reduce((sum, r) => sum + (r.uiScore ?? 0), 0) / scored.length;
	return {
		cases: distinctCases.size,
		repetitions,
		passed,
		total: results.length,
		passRate: results.length === 0 ? 0 : passed / results.length,
		totalTokens: results.reduce((sum, r) => sum + r.inputTokens + r.outputTokens, 0),
		totalDurationMs: results.reduce((sum, r) => sum + r.durationMs, 0),
		uiScoreAvg,
	};
}

/** A case passes for a variant only when every repetition passed (conservative gate). */
function casePassed(results: readonly EvalCaseRunResult[], caseId: string): boolean {
	const rows = results.filter((r) => r.caseId === caseId);
	return rows.length > 0 && rows.every((r) => r.passed);
}

function firstSignature(results: readonly EvalCaseRunResult[], caseId: string): string | undefined {
	return results.find((r) => r.caseId === caseId && !r.passed && r.failureSignature !== undefined)?.failureSignature;
}

export function compareVariantResults(
	baselineResults: readonly EvalCaseRunResult[],
	candidateResults: readonly EvalCaseRunResult[],
	thresholds: CompareThresholds = {},
): EvalComparison {
	const minWins = thresholds.minWins ?? 1;
	const maxCostRatio = thresholds.maxCostRatio ?? 1.25;
	const minCases = thresholds.minCases ?? 1;
	const maxUiScoreDrop = thresholds.maxUiScoreDrop ?? 0.5;
	const baseline = summarizeVariant(baselineResults);
	const candidate = summarizeVariant(candidateResults);
	const reasons: string[] = [];

	const caseIds = [
		...new Set([...baselineResults.map((r) => r.caseId), ...candidateResults.map((r) => r.caseId)]),
	].sort();
	const cases: EvalCaseComparison[] = [];
	const wins: string[] = [];
	const losses: string[] = [];
	for (const caseId of caseIds) {
		const basePassed = casePassed(baselineResults, caseId);
		const candPassed = casePassed(candidateResults, caseId);
		const repairRounds = candidateResults
			.filter((r) => r.caseId === caseId)
			.reduce((max, r) => Math.max(max, r.repairRounds), 0);
		const signature = firstSignature(candidateResults, caseId) ?? firstSignature(baselineResults, caseId);
		cases.push({
			caseId,
			baselinePassed: basePassed,
			candidatePassed: candPassed,
			...(repairRounds > 0 ? { repairRounds } : {}),
			...(signature !== undefined ? { signature } : {}),
		});
		if (basePassed && !candPassed) losses.push(caseId);
		else if (!basePassed && candPassed) wins.push(caseId);
	}

	if (caseIds.length < minCases) {
		reasons.push(`evaluated cases ${caseIds.length} < required minimum ${minCases}`);
	}
	if (losses.length > 0) {
		reasons.push(`regressions on baseline-passing cases: ${losses.join(", ")}`);
	}
	if (wins.length < minWins) {
		reasons.push(`wins ${wins.length} < required minimum ${minWins}`);
	}
	if (candidate.passRate <= baseline.passRate) {
		reasons.push(
			`candidate pass rate ${candidate.passRate.toFixed(2)} not better than baseline ${baseline.passRate.toFixed(2)}`,
		);
	}
	if (baseline.totalTokens > 0 && candidate.totalTokens > baseline.totalTokens * maxCostRatio) {
		reasons.push(
			`candidate token cost ${candidate.totalTokens} exceeds ${maxCostRatio}x baseline ${baseline.totalTokens}`,
		);
	}
	if (
		baseline.uiScoreAvg !== null &&
		candidate.uiScoreAvg !== null &&
		candidate.uiScoreAvg < baseline.uiScoreAvg - maxUiScoreDrop
	) {
		reasons.push(
			`candidate UI score ${candidate.uiScoreAvg.toFixed(2)} dropped more than ${maxUiScoreDrop} below baseline ${baseline.uiScoreAvg.toFixed(2)}`,
		);
	}
	const decision: "promote" | "reject" = reasons.length === 0 ? "promote" : "reject";
	if (decision === "promote") {
		reasons.push(
			`candidate pass rate ${candidate.passRate.toFixed(2)} improved over baseline ${baseline.passRate.toFixed(2)} (wins: ${wins.join(", ")})`,
		);
	}
	return { decision, reasons, baseline, candidate, wins, losses, cases };
}
