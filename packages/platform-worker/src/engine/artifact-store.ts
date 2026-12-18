// 策略制品仓储（worker 侧）：从 nb_artifact_pointers / nb_artifact_versions 解析本轮生效的
// systemPrompt / scaffoldPrompt / 平台规则 / 前端工作流与 skills，DB 缺失记录时回退内置常量。
// 每轮记录实际命中的制品版本号与内容哈希，写入 outcome 供按版本归因。
import { createHash } from "node:crypto";
import {
	type ArtifactPointerRow,
	type ArtifactVersionRow,
	artifactPointers,
	artifactVersions,
} from "@nexbuild/platform-shared/schema";
import { inArray } from "drizzle-orm";
import type { Db } from "../lib/db.ts";

export const KIND_PLATFORM_RULES = "platform_rules";
export const KIND_FRONTEND_WORKFLOW = "frontend_workflow";
export const KIND_FRONTEND_SKILL_PREFIX = "frontend_skill:";
export const KIND_TEMPLATE_SYSTEM_PREFIX = "template_system_prompt:";
export const KIND_TEMPLATE_SCAFFOLD_PREFIX = "template_scaffold_prompt:";
export const KIND_SKELETON_PREFIX = "skeleton:";
export const KIND_MODEL_PARAMS_POLICY = "model_params_policy";
export const KIND_RSI_META_PREFIX = "rsi_meta_prompt:";
/** 恢复/修复策略制品（RSI）：提示内容支持 {{detail}} 占位符。 */
export const KIND_REPAIR_PROMPT_BUILD = "repair_prompt:build";
export const KIND_REPAIR_PROMPT_VALIDATION = "repair_prompt:validation";
export const KIND_NUDGE_PROMPT_FIRST = "nudge_prompt:skeleton_first";
export const KIND_NUDGE_PROMPT_FINAL = "nudge_prompt:skeleton_final";
export const KIND_RECOVERY_PROMPT = "recovery_prompt";
/** 已验证的修复要点（按签名沉淀的 playbook；注入修复提示前部，限长）。 */
export const KIND_FIX_PLAYBOOK = "fix_playbook";
/** 逃逸缺陷验证规则（启发式静态检查）：verifier_rule:<id> -> JSON 规则。 */
export const KIND_VERIFIER_RULE_PREFIX = "verifier_rule:";
/** 阶段化生成策略制品：开工前计划 / 交付前自查 / 多轮修改约束（文本提示，默认空 = 未启用）。 */
export const KIND_PLANNING_PROMPT = "planning_prompt";
export const KIND_SELF_REVIEW_PROMPT = "self_review_prompt";
export const KIND_MODIFY_PROMPT = "modify_prompt";
/** 视觉/UX 评审规则（VLM judge 使用的版本化 rubric；有变异体覆盖时才触发截图+评审）。 */
export const KIND_UI_JUDGE_RUBRIC = "ui_judge_rubric";
/** 轮末视觉验收发现问题时的自动 polish 提示模板（可用 {{detail}} 占位具体问题清单）。 */
export const KIND_VISUAL_POLISH_PROMPT = "visual_polish_prompt";

/** 前端领域 skills（与 frontend-skills.ts 的 DOMAIN_SKILLS 保持一致）。 */
export const FRONTEND_SKILL_NAMES = [
	"better-accessibility",
	"better-layout",
	"better-writing",
	"better-typography",
	"better-colors",
	"better-ui",
] as const;

export interface ArtifactRef {
	kind: string;
	version: number;
	hash: string;
}

export interface SelectedArtifact {
	pointer: ArtifactPointerRow;
	active: ArtifactVersionRow;
	/** 该 projectId 命中灰度候选时的候选行。 */
	canary: ArtifactVersionRow | null;
}

export function sha256Hex(content: string): string {
	return createHash("sha256").update(content).digest("hex");
}

/** Stable 0-99 bucket from sha256(kind:projectId); deterministic across worker replicas/restarts. */
export function canaryBucket(projectId: string, kind: string): number {
	const digest = createHash("sha256").update(`${kind}:${projectId}`).digest();
	return digest.readUInt32BE(0) % 100;
}

/**
 * Pick the effective artifact row for one kind from a pointer + rows: when a canary candidate is
 * set and this project falls into the canary bucket, return the candidate; otherwise the active row.
 */
export function selectArtifactForProject(
	pointer: ArtifactPointerRow,
	rowsById: ReadonlyMap<string, ArtifactVersionRow>,
	projectId: string,
): { chosen: ArtifactVersionRow; isCanary: boolean } | undefined {
	const active = rowsById.get(pointer.artifactId);
	if (active === undefined) return undefined;
	const candidateId = pointer.candidateArtifactId ?? null;
	if (candidateId !== null && pointer.canaryPercent > 0) {
		const candidate = rowsById.get(candidateId);
		if (candidate !== undefined && canaryBucket(projectId, pointer.kind) < pointer.canaryPercent) {
			return { chosen: candidate, isCanary: true };
		}
	}
	return { chosen: active, isCanary: false };
}

/** Load all pointers + referenced artifact rows from the DB (two queries, no join builder). */
export async function loadArtifactSelection(db: Db): Promise<SelectedArtifact[]> {
	const pointers = await db.select().from(artifactPointers);
	if (pointers.length === 0) return [];
	const ids = new Set<string>();
	for (const pointer of pointers) {
		ids.add(pointer.artifactId);
		if (pointer.candidateArtifactId !== null) ids.add(pointer.candidateArtifactId);
	}
	const rows = await db
		.select()
		.from(artifactVersions)
		.where(inArray(artifactVersions.id, [...ids]));
	const rowsById = new Map(rows.map((row) => [row.id, row]));
	return pointers
		.map((pointer) => ({
			pointer,
			active: rowsById.get(pointer.artifactId),
			canary: pointer.candidateArtifactId === null ? null : (rowsById.get(pointer.candidateArtifactId) ?? null),
		}))
		.filter((entry): entry is SelectedArtifact => entry.active !== undefined);
}

export interface EffectiveArtifact {
	kind: string;
	content: string;
	ref: ArtifactRef;
}

export interface ResolvedTurnArtifacts {
	/** 模板 systemPrompt（制品覆盖优先，缺失回退模板行）。 */
	systemPrompt: string;
	/** 模板 scaffoldPrompt（制品覆盖优先，缺失回退模板行）。 */
	scaffoldPrompt: string;
	/** 覆盖内置 PLATFORM_RULES_MARKDOWN 的正文；undefined = 用内置常量。 */
	platformRules?: string;
	/** 覆盖内置 FRONTEND_WORKFLOW_MARKDOWN 的正文；undefined = 用内置常量。 */
	frontendWorkflow?: string;
	/** 按 skill 名覆盖内置正文；缺失的 skill 用内置文件。 */
	frontendSkills: Record<string, string>;
	/** 本轮命中的全部生效制品（含恢复提示/策略/验证规则/骨架增量等，供运行时按 kind 取用）。 */
	artifacts: EffectiveArtifact[];
	/** 本轮实际命中的制品引用（写入 outcome 归因）。 */
	refs: ArtifactRef[];
}

export interface ResolveTurnArtifactsInput {
	db: Db;
	projectId: string;
	templateKey: string;
	template?: { systemPrompt: string; scaffoldPrompt: string } | undefined;
	/** 已预加载的生效制品表（避免同一轮重复查询；turn-runner 在选模型前先加载）。 */
	preloaded?: ReadonlyMap<string, EffectiveArtifact>;
}

/** Load the effective artifact map for one project (pointer + active/canary per kind). */
export async function loadEffectiveArtifacts(db: Db, projectId: string): Promise<Map<string, EffectiveArtifact>> {
	const selection = await loadArtifactSelection(db);
	const rowsById = new Map<string, ArtifactVersionRow>();
	for (const entry of selection) {
		rowsById.set(entry.active.id, entry.active);
		if (entry.canary !== null) rowsById.set(entry.canary.id, entry.canary);
	}
	const picked = new Map<string, EffectiveArtifact>();
	for (const entry of selection) {
		const selected = selectArtifactForProject(entry.pointer, rowsById, projectId);
		if (selected === undefined) continue;
		const row = selected.chosen;
		picked.set(entry.pointer.kind, {
			kind: entry.pointer.kind,
			content: row.content,
			ref: { kind: entry.pointer.kind, version: row.version, hash: row.contentHash },
		});
	}
	return picked;
}

/**
 * Resolve the effective per-turn artifact bundle for one project. Candidate selection is
 * project-hash based so a canary rollout partitions projects deterministically.
 */
export async function resolveTurnArtifacts(input: ResolveTurnArtifactsInput): Promise<ResolvedTurnArtifacts> {
	const picked = input.preloaded ?? (await loadEffectiveArtifacts(input.db, input.projectId));
	const systemKind = `${KIND_TEMPLATE_SYSTEM_PREFIX}${input.templateKey}`;
	const scaffoldKind = `${KIND_TEMPLATE_SCAFFOLD_PREFIX}${input.templateKey}`;
	const systemArtifact = picked.get(systemKind);
	const scaffoldArtifact = picked.get(scaffoldKind);
	const platformRules = picked.get(KIND_PLATFORM_RULES);
	const frontendWorkflow = picked.get(KIND_FRONTEND_WORKFLOW);
	const frontendSkills: Record<string, string> = {};
	for (const name of FRONTEND_SKILL_NAMES) {
		const artifact = picked.get(`${KIND_FRONTEND_SKILL_PREFIX}${name}`);
		if (artifact !== undefined && artifact.content.trim() !== "") frontendSkills[name] = artifact.content;
	}
	const artifacts = [...picked.values()].sort((a, b) => a.kind.localeCompare(b.kind));
	const refs = artifacts.map((artifact) => artifact.ref);
	return {
		systemPrompt: systemArtifact !== undefined ? systemArtifact.content : (input.template?.systemPrompt ?? ""),
		scaffoldPrompt:
			scaffoldArtifact !== undefined ? scaffoldArtifact.content : (input.template?.scaffoldPrompt ?? ""),
		...(platformRules !== undefined ? { platformRules: platformRules.content } : {}),
		...(frontendWorkflow !== undefined ? { frontendWorkflow: frontendWorkflow.content } : {}),
		frontendSkills,
		artifacts,
		refs,
	};
}
