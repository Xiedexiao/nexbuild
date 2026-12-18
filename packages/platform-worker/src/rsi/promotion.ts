// 晋升与灰度判定（纯函数）：评估结论 → 直接晋升/灰度 或拒绝；灰度健康度 → 是否自动回滚。

export function decidePromotionMode(canaryPercent: number): "canary" | "direct" {
	return canaryPercent > 0 ? "canary" : "direct";
}

export interface CanaryHealthInput {
	activeSamples: number;
	activeFailures: number;
	candidateSamples: number;
	candidateFailures: number;
	/** 每个变体最少需要的样本数，不足不判定（默认 4）。 */
	minSamples?: number;
	/** 候选失败率允许高出基线的最大幅度（0-1，默认 0.15）。 */
	maxRegression?: number;
}

export interface CanaryHealthDecision {
	rollback: boolean;
	reason: string;
}

/** Auto-rollback when the canary variant's production failure rate regresses beyond tolerance. */
export function canaryHealthDecision(input: CanaryHealthInput): CanaryHealthDecision {
	const minSamples = input.minSamples ?? 4;
	const maxRegression = input.maxRegression ?? 0.15;
	if (input.candidateSamples < minSamples) {
		return { rollback: false, reason: `candidate samples ${input.candidateSamples} < ${minSamples}` };
	}
	if (input.activeSamples < minSamples) {
		return { rollback: false, reason: `active samples ${input.activeSamples} < ${minSamples}` };
	}
	const activeRate = input.activeFailures / input.activeSamples;
	const candidateRate = input.candidateFailures / input.candidateSamples;
	if (candidateRate > activeRate + maxRegression) {
		return {
			rollback: true,
			reason: `candidate failure rate ${(candidateRate * 100).toFixed(1)}% exceeds active ${(activeRate * 100).toFixed(1)}% + ${(maxRegression * 100).toFixed(0)}%`,
		};
	}
	return {
		rollback: false,
		reason: `within tolerance (candidate ${candidateRate.toFixed(2)}, active ${activeRate.toFixed(2)})`,
	};
}
