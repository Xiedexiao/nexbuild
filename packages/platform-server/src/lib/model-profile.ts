// 模型能力默认档案（按 modelId）：解决"桌面按人同步/新增模型每次都要重新配置能力"的问题。
// 档案存于 nb_settings（key = model_profile:<modelId>，value = 能力字段 JSON），无需新表/迁移。
// 管理台 apply-profile 既刷现有副本、也落档案；此后任何新建的同 modelId 行（桌面同步/管理台新增）
// 自动继承档案，新用户无需再配置。显式行级 params 仍可在管理台单独覆盖。
import type { AppDeps } from "../deps.ts";

export const MODEL_PROFILE_PREFIX = "model_profile:";

export interface ModelProfile {
	contextWindow?: number;
	maxTokens?: number | null;
	thinking?: string;
	thinkingLevel?: string;
	thinkingBudget?: number | null;
	supportsVision?: boolean;
}

/** 读取全部模型档案（modelId → profile）。 */
export async function readModelProfiles(deps: AppDeps): Promise<Map<string, ModelProfile>> {
	const rows = await deps.repos.settings.readAll();
	const out = new Map<string, ModelProfile>();
	for (const row of rows) {
		if (!row.key.startsWith(MODEL_PROFILE_PREFIX)) continue;
		const value = row.value;
		if (typeof value === "object" && value !== null && !Array.isArray(value)) {
			out.set(row.key.slice(MODEL_PROFILE_PREFIX.length), value as ModelProfile);
		}
	}
	return out;
}

/** 落档案（与现有档案合并，未提供的字段保留）。 */
export async function saveModelProfile(
	deps: AppDeps,
	modelId: string,
	profile: ModelProfile,
	actorId: string | null,
): Promise<void> {
	const existing = (await readModelProfiles(deps)).get(modelId) ?? {};
	const merged: ModelProfile = { ...existing, ...profile };
	await deps.repos.settings.upsertMany([{ key: MODEL_PROFILE_PREFIX + modelId, value: merged, updatedBy: actorId }]);
}

/** 把档案的能力字段合并进一份 params（档案优先于传入的默认值）。 */
export function applyProfileToParams(params: Record<string, unknown>, profile: ModelProfile): Record<string, unknown> {
	const out: Record<string, unknown> = { ...params };
	if (profile.maxTokens !== undefined) {
		if (profile.maxTokens === null) delete out.maxTokens;
		else out.maxTokens = Math.floor(profile.maxTokens);
	}
	if (profile.thinking !== undefined || profile.thinkingLevel !== undefined) {
		delete out.thinking;
		delete out.thinkingLevel;
		if (profile.thinking === "on" || profile.thinking === "off") out.thinking = profile.thinking;
		else if (profile.thinkingLevel !== undefined && profile.thinkingLevel !== "default") {
			out.thinkingLevel = profile.thinkingLevel;
		}
	}
	if (profile.thinkingBudget !== undefined) {
		if (profile.thinkingBudget === null) delete out.thinkingBudget;
		else out.thinkingBudget = Math.floor(profile.thinkingBudget);
	}
	if (profile.supportsVision !== undefined) out.supportsVision = profile.supportsVision;
	return out;
}
