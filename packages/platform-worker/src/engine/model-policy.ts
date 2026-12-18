// 模型参数与路由策略（RSI 制品 model_params_policy）：JSON 策略解析、失败码 → 参数调整规则、
// 上游瞬时失败重试/fallback 判定、基于 outcome 统计的 UCB 路由排序。纯函数，运行时由
// turn-runner 读取 active 制品并执行；缺失/非法时使用 DEFAULT_MODEL_POLICY。

export interface ModelParamRule {
	/** 匹配失败码（NO_OUTPUT/EMPTY_RUN/...）或失败签名（如 build:ts2339）或签名前缀。 */
	onFailure: string[];
	params: { thinking?: "on" | "off"; maxTokens?: number; thinkingLevel?: string };
}

export interface UpstreamRetryPolicy {
	enabled: boolean;
	maxRetries: number;
	backoffMs: number;
	fallbackModel: boolean;
}

export interface RoutingPolicy {
	enabled: boolean;
	/** 每个候选模型至少需要多少历史样本才参与评分（未达标仍会被探索）。 */
	minSamples: number;
	/** UCB 探索系数（越大越愿意尝试少样本模型，默认 0.1）。 */
	explorationBonus: number;
}

export interface ModelPolicy {
	paramRules: ModelParamRule[];
	upstreamRetry: UpstreamRetryPolicy;
	routing: RoutingPolicy;
}

export const DEFAULT_MODEL_POLICY: ModelPolicy = {
	paramRules: [{ onFailure: ["NO_OUTPUT", "EMPTY_RUN"], params: { thinking: "off", maxTokens: 32768 } }],
	upstreamRetry: { enabled: true, maxRetries: 1, backoffMs: 2000, fallbackModel: true },
	routing: { enabled: false, minSamples: 4, explorationBonus: 0.1 },
};

const THINKING_LEVELS = new Set(["off", "minimal", "low", "medium", "high", "xhigh", "max"]);

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

function boolField(value: unknown, fallback: boolean): boolean {
	return typeof value === "boolean" ? value : fallback;
}

function intField(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, Math.trunc(value)));
}

function numberField(value: unknown, fallback: number, min: number, max: number): number {
	if (typeof value !== "number" || !Number.isFinite(value)) return fallback;
	return Math.max(min, Math.min(max, value));
}

function parseParamRule(raw: unknown): ModelParamRule | null {
	if (!isRecord(raw)) return null;
	const onFailure = Array.isArray(raw.onFailure)
		? raw.onFailure.filter((item): item is string => typeof item === "string" && item.trim() !== "")
		: [];
	if (onFailure.length === 0) return null;
	if (!isRecord(raw.params)) return null;
	const params: ModelParamRule["params"] = {};
	if (raw.params.thinking === "on" || raw.params.thinking === "off") params.thinking = raw.params.thinking;
	if (typeof raw.params.maxTokens === "number" && Number.isFinite(raw.params.maxTokens) && raw.params.maxTokens > 0) {
		params.maxTokens = Math.max(256, Math.min(200_000, Math.trunc(raw.params.maxTokens)));
	}
	if (typeof raw.params.thinkingLevel === "string" && THINKING_LEVELS.has(raw.params.thinkingLevel)) {
		params.thinkingLevel = raw.params.thinkingLevel;
	}
	if (params.thinking === undefined && params.maxTokens === undefined && params.thinkingLevel === undefined)
		return null;
	return { onFailure, params };
}

/** Parse a model_params_policy artifact JSON; malformed/missing fields fall back to defaults. */
export function parseModelPolicy(content: string | undefined | null): ModelPolicy {
	if (content === undefined || content === null || content.trim() === "") {
		return { ...DEFAULT_MODEL_POLICY, paramRules: DEFAULT_MODEL_POLICY.paramRules.map((rule) => ({ ...rule })) };
	}
	let raw: unknown;
	try {
		raw = JSON.parse(content);
	} catch {
		return { ...DEFAULT_MODEL_POLICY, paramRules: DEFAULT_MODEL_POLICY.paramRules.map((rule) => ({ ...rule })) };
	}
	if (!isRecord(raw)) {
		return { ...DEFAULT_MODEL_POLICY, paramRules: DEFAULT_MODEL_POLICY.paramRules.map((rule) => ({ ...rule })) };
	}
	const rawRules = Array.isArray(raw.paramRules)
		? raw.paramRules.map(parseParamRule).filter((rule): rule is ModelParamRule => rule !== null)
		: [];
	const rawRetry = isRecord(raw.upstreamRetry) ? raw.upstreamRetry : {};
	const rawRouting = isRecord(raw.routing) ? raw.routing : {};
	return {
		paramRules: rawRules.length > 0 ? rawRules : DEFAULT_MODEL_POLICY.paramRules.map((rule) => ({ ...rule })),
		upstreamRetry: {
			enabled: boolField(rawRetry.enabled, DEFAULT_MODEL_POLICY.upstreamRetry.enabled),
			maxRetries: intField(rawRetry.maxRetries, DEFAULT_MODEL_POLICY.upstreamRetry.maxRetries, 0, 3),
			backoffMs: intField(rawRetry.backoffMs, DEFAULT_MODEL_POLICY.upstreamRetry.backoffMs, 0, 30_000),
			fallbackModel: boolField(rawRetry.fallbackModel, DEFAULT_MODEL_POLICY.upstreamRetry.fallbackModel),
		},
		routing: {
			enabled: boolField(rawRouting.enabled, DEFAULT_MODEL_POLICY.routing.enabled),
			minSamples: intField(rawRouting.minSamples, DEFAULT_MODEL_POLICY.routing.minSamples, 1, 100),
			explorationBonus: numberField(
				rawRouting.explorationBonus,
				DEFAULT_MODEL_POLICY.routing.explorationBonus,
				0,
				1,
			),
		},
	};
}

function matchesFailure(entry: string, failureCode: string | null, signature: string | null): boolean {
	const needle = entry.trim().toLowerCase();
	if (needle === "") return false;
	if (failureCode !== null && needle === failureCode.toLowerCase()) return true;
	if (signature === null) return false;
	const hay = signature.toLowerCase();
	return hay === needle || hay.startsWith(needle) || hay.includes(needle);
}

/** First param rule matching this failure code/signature, or undefined when no rule matches. */
export function selectParamRule(
	policy: ModelPolicy,
	failureCode: string | null,
	signature: string | null,
): ModelParamRule | undefined {
	return policy.paramRules.find((rule) =>
		rule.onFailure.some((entry) => matchesFailure(entry, failureCode, signature)),
	);
}

/** Merge a rule's param patch onto current nb_models.params; returns null when nothing would change. */
export function applyParamRule(current: Record<string, unknown>, rule: ModelParamRule): Record<string, unknown> | null {
	const next: Record<string, unknown> = { ...current };
	let changed = false;
	if (rule.params.thinking !== undefined && next.thinking !== rule.params.thinking) {
		next.thinking = rule.params.thinking;
		changed = true;
	}
	if (rule.params.maxTokens !== undefined && next.maxTokens !== rule.params.maxTokens) {
		next.maxTokens = rule.params.maxTokens;
		changed = true;
	}
	if (rule.params.thinkingLevel !== undefined && next.thinkingLevel !== rule.params.thinkingLevel) {
		next.thinkingLevel = rule.params.thinkingLevel;
		changed = true;
	}
	return changed ? next : null;
}

/** True for transient upstream/gateway failures worth an automatic retry (with or without fallback). */
export function isUpstreamRetryable(errorText: string | undefined): boolean {
	if (errorText === undefined || errorText.trim() === "") return false;
	return /(?:^|\s)(?:502|503|504|429)\b|<!doctype html|<html|模型网关\/上游服务暂时不可用|ETIMEDOUT|ECONNRESET|socket hang up/i.test(
		errorText,
	);
}

export interface ModelOutcomeStat {
	key: string;
	attempts: number;
	successes: number;
}

/** UCB1 score; unseen candidates get an optimistic score so they are explored first. */
export function ucbScore(stat: ModelOutcomeStat | undefined, totalAttempts: number, explorationBonus: number): number {
	const attempts = stat?.attempts ?? 0;
	const successes = stat?.successes ?? 0;
	if (attempts === 0) return 1 + explorationBonus * Math.sqrt(Math.log(totalAttempts + 2));
	const mean = successes / attempts;
	return mean + explorationBonus * Math.sqrt(Math.log(totalAttempts + 2) / attempts);
}

export interface CandidateRef {
	key: string;
}

/**
 * Order candidate models by policy: when routing is disabled the input order is preserved;
 * otherwise candidates are sorted by UCB score (deterministic tie-break by original index).
 */
export function orderCandidatesByPolicy<T extends CandidateRef>(
	candidates: readonly T[],
	stats: ReadonlyMap<string, ModelOutcomeStat>,
	policy: RoutingPolicy,
): T[] {
	if (!policy.enabled || candidates.length <= 1) return [...candidates];
	const totalAttempts = [...stats.values()].reduce((sum, stat) => sum + stat.attempts, 0);
	const scored = candidates.map((candidate, index) => ({
		candidate,
		index,
		score: ucbScore(stats.get(candidate.key), totalAttempts, policy.explorationBonus),
	}));
	scored.sort((a, b) => b.score - a.score || a.index - b.index);
	return scored.map((item) => item.candidate);
}
