// RSI 飞轮 worker 处理器（BullMQ QUEUE_RSI）：
//   mine   -> 聚类近 N 天 outcome 失败 + 检查灰度健康度 + 调 LLM 产出候选策略补丁 + 创建候选制品版本
//   evaluate -> 基线与候选在同一评测集上配对评估（静态校验/构建门/修复轮），产出晋升/拒绝结论
//   promote -> 评估通过后把候选制品晋升为 active（或按 canary 百分比灰度）
//   rollback -> 手动清掉某个 kind 的灰度候选指针
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import {
	asProviderApi,
	type ProviderApi,
	QUEUE_JOB_OPTIONS,
	type RsiJob,
	SKELETON_REACT_NODE_SQLITE,
} from "@nexbuild/platform-shared";
import {
	type ArtifactVersionRow,
	appUsageDaily,
	artifactPointers,
	artifactVersions,
	audits,
	events,
	type GenerationOutcomeRow,
	generationOutcomes,
	messages,
	type RsiRunRow,
	releases,
	rsiRuns,
} from "@nexbuild/platform-shared/schema";
import type { Queue } from "bullmq";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import {
	FRONTEND_SKILL_NAMES,
	KIND_FIX_PLAYBOOK,
	KIND_FRONTEND_SKILL_PREFIX,
	KIND_FRONTEND_WORKFLOW,
	KIND_MODEL_PARAMS_POLICY,
	KIND_MODIFY_PROMPT,
	KIND_NUDGE_PROMPT_FINAL,
	KIND_NUDGE_PROMPT_FIRST,
	KIND_PLANNING_PROMPT,
	KIND_PLATFORM_RULES,
	KIND_RECOVERY_PROMPT,
	KIND_REPAIR_PROMPT_BUILD,
	KIND_REPAIR_PROMPT_VALIDATION,
	KIND_SELF_REVIEW_PROMPT,
	KIND_SKELETON_PREFIX,
	KIND_TEMPLATE_SCAFFOLD_PREFIX,
	KIND_TEMPLATE_SYSTEM_PREFIX,
	KIND_UI_JUDGE_RUBRIC,
	KIND_VERIFIER_RULE_PREFIX,
	KIND_VISUAL_POLISH_PROMPT,
	loadArtifactSelection,
	sha256Hex,
} from "../engine/artifact-store.ts";
import { FRONTEND_WORKFLOW_MARKDOWN } from "../engine/frontend-skills.ts";
import { PLATFORM_RULES_MARKDOWN } from "../engine/materialize.ts";
import { DEFAULT_MODEL_POLICY } from "../engine/model-policy.ts";
import {
	DEFAULT_BUILD_REPAIR_TEMPLATE,
	DEFAULT_RECOVERY_PROMPT,
	DEFAULT_SKELETON_NUDGE_FINAL,
	DEFAULT_SKELETON_NUDGE_FIRST,
	DEFAULT_VALIDATION_REPAIR_TEMPLATE,
} from "../engine/recovery.ts";
import { loadTemplateForKey, packageRootDir } from "../engine/scaffold.ts";
import { DEFAULT_UI_JUDGE_RUBRIC, DEFAULT_VISUAL_POLISH_PROMPT } from "../engine/ui-judge.ts";
import { parseVerifierRule } from "../engine/verifier.ts";
import { compareVariantResults } from "../eval/compare.ts";
import { runEvalVariant } from "../eval/runner.ts";
import { SEED_EVAL_CASES } from "../eval/seed-cases.ts";
import type { EvalCase } from "../eval/types.ts";
import type { Db } from "../lib/db.ts";
import type { WorkerEnv } from "../lib/env.ts";
import type { Logger } from "../lib/log.ts";
import { loadSettings } from "../lib/settings.ts";
import { clusterOutcomes, type FailureCluster, isOutcomeHealthy, type OutcomeLike } from "./cluster.ts";
import { collectReusableCodeCandidates } from "./code-assets.ts";
import { createEvalEngineDeps, resolveRsiModel } from "./engine-adapter.ts";
import { callChatModel } from "./llm.ts";
import { canaryHealthDecision, decidePromotionMode } from "./promotion.ts";
import { buildProposalPrompt, parseProposalResponse } from "./proposal.ts";

export interface RsiDeps {
	env: WorkerEnv;
	db: Db;
	log: Logger;
	/** 可选：auto_promote 时由 mine 自动投递 evaluate 任务。 */
	rsiQueue?: Queue<RsiJob>;
}

/** One stored candidate patch (proposal jsonb). */
export interface StoredProposalPatch {
	kind: string;
	artifactId: string;
	version: number;
	baseArtifactId: string | null;
	baseVersion: number | null;
	baseContent: string;
	content: string;
	rationale: string;
	expectedMetric?: string;
}

export interface StoredProposal {
	summary: string;
	patches: StoredProposalPatch[];
	evalCases: EvalCase[];
}

interface ArtifactSource {
	kind: string;
	artifactId: string | null;
	version: number | null;
	content: string;
}

interface EmptyMetrics {
	cases: number;
	repetitions: number;
	passed: number;
	total: number;
	passRate: number;
	totalTokens: number;
	totalDurationMs: number;
}

const EMPTY_METRICS: EmptyMetrics = {
	cases: 0,
	repetitions: 0,
	passed: 0,
	total: 0,
	passRate: 0,
	totalTokens: 0,
	totalDurationMs: 0,
};

function errorMessage(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function asStoredProposal(value: unknown): StoredProposal | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Partial<StoredProposal>;
	if (!Array.isArray(record.patches)) return null;
	return {
		summary: typeof record.summary === "string" ? record.summary : "",
		patches: record.patches.filter(
			(patch): patch is StoredProposalPatch =>
				typeof patch === "object" &&
				patch !== null &&
				typeof patch.kind === "string" &&
				typeof patch.content === "string" &&
				typeof patch.artifactId === "string" &&
				typeof patch.version === "number",
		),
		evalCases: Array.isArray(record.evalCases) ? record.evalCases : [],
	};
}

function normalizeProposedCases(cases: readonly unknown[]): EvalCase[] {
	const out: EvalCase[] = [];
	for (const item of cases) {
		if (typeof item !== "object" || item === null) continue;
		const record = item as Partial<EvalCase>;
		if (typeof record.id !== "string" || typeof record.prompt !== "string" || record.prompt.trim() === "") continue;
		out.push({
			id: record.id,
			source: "mined",
			prompt: record.prompt.trim().slice(0, 4000),
			templateKey: typeof record.templateKey === "string" ? record.templateKey : "react-fullstack",
			skeletonKey: typeof record.skeletonKey === "string" ? record.skeletonKey : SKELETON_REACT_NODE_SQLITE,
			checks: { validate: true, build: true, smoke: "optional" },
			maxRepairRounds: 1,
		});
	}
	return out;
}

async function updateRsiRun(
	db: Db,
	runId: string,
	patch: Partial<
		Pick<
			RsiRunRow,
			| "status"
			| "clusterCount"
			| "summary"
			| "clusters"
			| "proposal"
			| "evalReport"
			| "error"
			| "finishedAt"
			| "days"
		>
	>,
): Promise<void> {
	await db
		.update(rsiRuns)
		.set({ ...patch, updatedAt: new Date() })
		.where(eq(rsiRuns.id, runId));
}

async function writeRsiAudit(
	db: Db,
	action: string,
	resourceId: string,
	payload: Record<string, unknown>,
	actorId: string | null,
): Promise<void> {
	try {
		await db.insert(audits).values({
			actorId,
			action,
			resourceType: "rsi_run",
			resourceId,
			payload,
		});
	} catch {
		// audit is best-effort; never rewrite the outcome of the RSI step
	}
}

async function createCandidateArtifact(
	db: Db,
	input: { kind: string; content: string; note: string; createdBy: string | null },
): Promise<ArtifactVersionRow> {
	return db.transaction(async (tx) => {
		const [maxRow] = await tx
			.select({ maxVersion: sql<number>`coalesce(max(${artifactVersions.version}), 0)` })
			.from(artifactVersions)
			.where(eq(artifactVersions.kind, input.kind));
		const version = Number(maxRow?.maxVersion ?? 0) + 1;
		const [row] = await tx
			.insert(artifactVersions)
			.values({
				kind: input.kind,
				version,
				contentHash: sha256Hex(input.content),
				content: input.content,
				status: "candidate",
				source: "rsi",
				note: input.note,
				createdBy: input.createdBy,
			})
			.returning();
		if (row === undefined) throw new Error("failed to insert candidate artifact version");
		return row;
	});
}

function stripFrontmatter(raw: string): string {
	return raw.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, "").trim();
}

async function readBundledSkillBody(name: string): Promise<string> {
	try {
		const path = join(packageRootDir(), "skills", "frontend", "skills", name, "SKILL.md");
		return stripFrontmatter(await readFile(path, "utf8"));
	} catch {
		return "";
	}
}

/** Current effective content (active artifact or built-in/template fallback) for candidate kinds. */
async function collectArtifactSources(db: Db, templateKey: string): Promise<ArtifactSource[]> {
	const selection = await loadArtifactSelection(db);
	const activeByKind = new Map(selection.map((entry) => [entry.pointer.kind, entry.active]));
	const template = await loadTemplateForKey(db, templateKey);
	const push = (kind: string, fallback: string): void => {
		const row = activeByKind.get(kind);
		if (row !== undefined) {
			// 跳过空覆盖：与运行时回退逻辑保持一致
			if (row.content.trim() !== "") {
				sources.push({ kind, artifactId: row.id, version: row.version, content: row.content });
				return;
			}
		}
		sources.push({ kind, artifactId: null, version: null, content: fallback });
	};
	const sources: ArtifactSource[] = [];
	push(KIND_PLATFORM_RULES, PLATFORM_RULES_MARKDOWN);
	push(KIND_FRONTEND_WORKFLOW, FRONTEND_WORKFLOW_MARKDOWN);
	push(`${KIND_TEMPLATE_SYSTEM_PREFIX}${templateKey}`, template?.systemPrompt ?? "");
	push(`${KIND_TEMPLATE_SCAFFOLD_PREFIX}${templateKey}`, template?.scaffoldPrompt ?? "");
	for (const name of FRONTEND_SKILL_NAMES) {
		push(`${KIND_FRONTEND_SKILL_PREFIX}${name}`, await readBundledSkillBody(name));
	}
	// 恢复/修复策略提示与修复手册、模型策略、骨架增量
	push(KIND_REPAIR_PROMPT_BUILD, DEFAULT_BUILD_REPAIR_TEMPLATE);
	push(KIND_REPAIR_PROMPT_VALIDATION, DEFAULT_VALIDATION_REPAIR_TEMPLATE);
	push(KIND_NUDGE_PROMPT_FIRST, DEFAULT_SKELETON_NUDGE_FIRST);
	push(KIND_NUDGE_PROMPT_FINAL, DEFAULT_SKELETON_NUDGE_FINAL);
	push(KIND_RECOVERY_PROMPT, DEFAULT_RECOVERY_PROMPT);
	push(KIND_PLANNING_PROMPT, "");
	push(KIND_SELF_REVIEW_PROMPT, "");
	push(KIND_MODIFY_PROMPT, "");
	push(KIND_UI_JUDGE_RUBRIC, DEFAULT_UI_JUDGE_RUBRIC);
	push(KIND_VISUAL_POLISH_PROMPT, DEFAULT_VISUAL_POLISH_PROMPT);
	push(KIND_FIX_PLAYBOOK, "");
	push(KIND_MODEL_PARAMS_POLICY, JSON.stringify(DEFAULT_MODEL_POLICY, null, 2));
	const skeletonKey = template?.skeletonKey ?? null;
	if (skeletonKey !== null) push(`${KIND_SKELETON_PREFIX}${skeletonKey}`, JSON.stringify({ files: {} }, null, 2));
	// 已存在的验证规则：作为可修改候选提供（也供 LLM 参考避免重复）
	for (const entry of selection) {
		if (!entry.pointer.kind.startsWith(KIND_VERIFIER_RULE_PREFIX)) continue;
		if (entry.active.content.trim() === "") continue;
		if (sources.some((source) => source.kind === entry.pointer.kind)) continue;
		sources.push({
			kind: entry.pointer.kind,
			artifactId: entry.active.id,
			version: entry.active.version,
			content: entry.active.content,
		});
	}
	return sources;
}

function allowedKindsFor(templateKey: string, sources: readonly ArtifactSource[]): string[] {
	const extra = sources
		.filter(
			(source) => source.kind.startsWith(KIND_VERIFIER_RULE_PREFIX) || source.kind.startsWith(KIND_SKELETON_PREFIX),
		)
		.map((source) => source.kind);
	return [
		KIND_PLATFORM_RULES,
		KIND_FRONTEND_WORKFLOW,
		...FRONTEND_SKILL_NAMES.map((name) => `${KIND_FRONTEND_SKILL_PREFIX}${name}`),
		`${KIND_TEMPLATE_SYSTEM_PREFIX}${templateKey}`,
		`${KIND_TEMPLATE_SCAFFOLD_PREFIX}${templateKey}`,
		KIND_REPAIR_PROMPT_BUILD,
		KIND_REPAIR_PROMPT_VALIDATION,
		KIND_NUDGE_PROMPT_FIRST,
		KIND_NUDGE_PROMPT_FINAL,
		KIND_RECOVERY_PROMPT,
		KIND_PLANNING_PROMPT,
		KIND_SELF_REVIEW_PROMPT,
		KIND_MODIFY_PROMPT,
		KIND_UI_JUDGE_RUBRIC,
		KIND_VISUAL_POLISH_PROMPT,
		KIND_FIX_PLAYBOOK,
		KIND_MODEL_PARAMS_POLICY,
		...extra,
		`${KIND_VERIFIER_RULE_PREFIX}new-rule`,
	];
}

function artifactRefsOf(outcome: GenerationOutcomeRow): Array<{ kind: string; version: number }> {
	const refs = outcome.artifactRefs;
	if (!Array.isArray(refs)) return [];
	return refs.filter(
		(ref): ref is { kind: string; version: number } =>
			typeof ref === "object" &&
			ref !== null &&
			typeof (ref as { kind?: unknown }).kind === "string" &&
			typeof (ref as { version?: unknown }).version === "number",
	);
}

/**
 * Check every kind with a canary candidate against recent production outcomes; auto-rollback when
 * the candidate's failure rate regresses beyond tolerance. Returns human-readable summary lines.
 */
async function checkCanaryHealth(deps: RsiDeps, rows: readonly GenerationOutcomeRow[]): Promise<string[]> {
	const pointers = (await deps.db.select().from(artifactPointers)).filter(
		(pointer) => pointer.candidateArtifactId !== null,
	);
	if (pointers.length === 0) return [];
	const ids = new Set<string>();
	for (const pointer of pointers) {
		ids.add(pointer.artifactId);
		if (pointer.candidateArtifactId !== null) ids.add(pointer.candidateArtifactId);
	}
	const versions = await deps.db
		.select()
		.from(artifactVersions)
		.where(inArray(artifactVersions.id, [...ids]));
	const byId = new Map(versions.map((row) => [row.id, row]));
	const lines: string[] = [];
	for (const pointer of pointers) {
		const active = byId.get(pointer.artifactId);
		const candidate = pointer.candidateArtifactId === null ? undefined : byId.get(pointer.candidateArtifactId);
		if (active === undefined || candidate === undefined) continue;
		let activeSamples = 0;
		let activeFailures = 0;
		let candidateSamples = 0;
		let candidateFailures = 0;
		for (const row of rows) {
			const ref = artifactRefsOf(row).find((item) => item.kind === pointer.kind);
			if (ref === undefined) continue;
			const healthy = isOutcomeHealthy(row);
			if (ref.version === candidate.version) {
				candidateSamples += 1;
				if (!healthy) candidateFailures += 1;
			} else if (ref.version === active.version) {
				activeSamples += 1;
				if (!healthy) activeFailures += 1;
			}
		}
		const decision = canaryHealthDecision({ activeSamples, activeFailures, candidateSamples, candidateFailures });
		lines.push(`canary ${pointer.kind}: ${decision.reason}`);
		if (decision.rollback) {
			await deps.db.transaction(async (tx) => {
				await tx
					.update(artifactPointers)
					.set({ candidateArtifactId: null, canaryPercent: 0, updatedAt: new Date() })
					.where(eq(artifactPointers.kind, pointer.kind));
				await tx.update(artifactVersions).set({ status: "retired" }).where(eq(artifactVersions.id, candidate.id));
			});
			await writeRsiAudit(
				deps.db,
				"admin.rsi.auto_rollback",
				pointer.kind,
				{ kind: pointer.kind, reason: decision.reason },
				null,
			);
			deps.log.warn("rsi canary auto-rollback", { kind: pointer.kind, reason: decision.reason });
		}
	}
	return lines;
}

/**
 * Enrich clusters with raw failure evidence from nb_events (build_gate errorTail, preview.smoke
 * errors, turn.failed error) so repair-prompt / fix_playbook proposals are grounded in real errors
 * rather than bare signatures.
 */
async function enrichClustersWithEventEvidence(db: Db, clusters: FailureCluster[]): Promise<void> {
	const turnIds = [...new Set(clusters.flatMap((cluster) => cluster.sampleTurnIds.slice(0, 3)))];
	if (turnIds.length === 0) return;
	try {
		const rows = await db
			.select({ turnId: events.turnId, type: events.type, payload: events.payload })
			.from(events)
			.where(
				and(inArray(events.turnId, turnIds), inArray(events.type, ["build_gate", "preview.smoke", "turn.failed"])),
			);
		const byTurn = new Map<string, typeof rows>();
		for (const row of rows) {
			if (row.turnId === null) continue;
			const list = byTurn.get(row.turnId) ?? [];
			list.push(row);
			byTurn.set(row.turnId, list);
		}
		for (const cluster of clusters) {
			const evidence: string[] = [];
			for (const turnId of cluster.sampleTurnIds.slice(0, 2)) {
				for (const row of byTurn.get(turnId) ?? []) {
					const payload =
						typeof row.payload === "object" && row.payload !== null
							? (row.payload as Record<string, unknown>)
							: null;
					if (
						row.type === "build_gate" &&
						typeof payload?.errorTail === "string" &&
						payload.errorTail.trim() !== ""
					) {
						evidence.push(`build_gate错误原文: ${payload.errorTail.trim().slice(0, 300)}`);
					} else if (
						row.type === "preview.smoke" &&
						payload?.status === "failed" &&
						Array.isArray(payload.errors)
					) {
						const first = payload.errors.find((item): item is string => typeof item === "string");
						if (first !== undefined) evidence.push(`smoke错误原文: ${first.slice(0, 200)}`);
					} else if (
						row.type === "turn.failed" &&
						typeof payload?.error === "string" &&
						payload.error.trim() !== ""
					) {
						evidence.push(`turn失败原因: ${payload.error.trim().slice(0, 260)}`);
					}
					if (evidence.length >= 3) break;
				}
				if (evidence.length >= 3) break;
			}
			if (evidence.length > 0) cluster.sampleErrors = [...cluster.sampleErrors.slice(0, 2), ...evidence];
		}
	} catch {
		// evidence is advisory; mining continues without it
	}
}

/** Escaped-defect pseudo clusters from runtime/release tables (not represented in outcomes). */
async function collectEscapedClusters(db: Db, since: Date, days: number): Promise<FailureCluster[]> {
	const out: FailureCluster[] = [];
	try {
		const [runtimeRow] = await db
			.select({ count: sql<number>`count(*)::int` })
			.from(releases)
			.where(and(eq(releases.runtimeState, "failed"), gte(releases.updatedAt, since)));
		const runtimeCount = Number(runtimeRow?.count ?? 0);
		if (runtimeCount > 0) {
			out.push({
				signature: "escape:runtime-failed",
				code: "RUNTIME",
				count: runtimeCount,
				sampleTurnIds: [],
				sampleErrors: [`应用运行时 failed ${runtimeCount} 个（release.runtime_state=failed）`],
			});
		}
		const sinceDay = since.toISOString().slice(0, 10);
		const [usageRow] = await db
			.select({ errors: sql<number>`coalesce(sum(${appUsageDaily.errorResponses}), 0)::int` })
			.from(appUsageDaily)
			.where(gte(appUsageDaily.day, sinceDay));
		const appErrors = Number(usageRow?.errors ?? 0);
		if (appErrors > 0) {
			out.push({
				signature: "escape:app-5xx",
				code: "RUNTIME",
				count: appErrors,
				sampleTurnIds: [],
				sampleErrors: [`已发布应用近 ${days} 天累计 5xx 响应 ${appErrors} 次`],
			});
		}
	} catch {
		// advisory only
	}
	return out;
}

async function runMine(deps: RsiDeps, runId: string, daysOverride?: number): Promise<void> {
	const { db, log } = deps;
	const [run] = await db.select().from(rsiRuns).where(eq(rsiRuns.id, runId)).limit(1);
	if (run === undefined) {
		log.warn("rsi mine: run missing", { runId });
		return;
	}
	const settings = await loadSettings(db);
	if (!settings.rsi_enabled) {
		await updateRsiRun(db, runId, {
			status: "failed",
			error: "RSI 飞轮已关闭（rsi_enabled=false）",
			finishedAt: new Date(),
		});
		return;
	}
	await updateRsiRun(db, runId, { status: "mining", error: null });
	const days = daysOverride !== undefined && daysOverride > 0 ? daysOverride : run.days;
	const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
	try {
		const rows = await db
			.select()
			.from(generationOutcomes)
			.where(gte(generationOutcomes.createdAt, since))
			.orderBy(desc(generationOutcomes.createdAt))
			.limit(2000);
		const canaryNotes = await checkCanaryHealth(deps, rows);
		const escapedClusters = await collectEscapedClusters(db, since, days);
		const clusters = [...clusterOutcomes(rows as OutcomeLike[]), ...escapedClusters]
			.sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature))
			.slice(0, 12);
		await enrichClustersWithEventEvidence(db, clusters);
		if (clusters.length === 0) {
			const summary = ["近周期没有失败样本，无需提案", ...canaryNotes].join("；");
			const proposal: StoredProposal = { summary, patches: [], evalCases: [] };
			await updateRsiRun(db, runId, {
				status: "proposed",
				summary,
				clusters: [],
				clusterCount: 0,
				proposal,
				finishedAt: new Date(),
			});
			return;
		}
		const templateKey = settings.default_template_key;
		const sampleTurnIds = [
			...new Set(clusters.slice(0, 5).flatMap((cluster: FailureCluster) => cluster.sampleTurnIds.slice(0, 2))),
		];
		const promptRows =
			sampleTurnIds.length === 0
				? []
				: await db
						.select({ turnId: messages.turnId, content: messages.content })
						.from(messages)
						.where(and(inArray(messages.turnId, sampleTurnIds), eq(messages.role, "user")));
		const evalCases: EvalCase[] = [];
		for (const cluster of clusters) {
			if (evalCases.length >= 3) break;
			for (const turnId of cluster.sampleTurnIds) {
				const row = promptRows.find((item) => item.turnId === turnId && item.content.trim() !== "");
				if (row === undefined) continue;
				evalCases.push({
					id: `mined-${turnId.slice(0, 8)}`,
					source: "mined",
					prompt: row.content.trim().slice(0, 4000),
					templateKey,
					skeletonKey: SKELETON_REACT_NODE_SQLITE,
					checks: { validate: true, build: true, smoke: "optional" },
					maxRepairRounds: 1,
				});
				break;
			}
		}
		const sources = await collectArtifactSources(db, templateKey);
		const sourceByKind = new Map(sources.map((source) => [source.kind, source]));
		const successfulProjectIds = [
			...new Set(
				rows
					.filter(
						(row) =>
							row.state === "completed" && row.buildGateStatus !== "failed" && row.smokeStatus !== "failed",
					)
					.map((row) => row.projectId),
			),
		].slice(0, 4);
		const codeCandidates = await collectReusableCodeCandidates({
			workspacesDir: deps.env.workspacesDir,
			projectIds: successfulProjectIds,
			skeletonKey: SKELETON_REACT_NODE_SQLITE,
		});
		const selection = await resolveRsiModel(
			deps.env,
			db,
			settings.rsi_eval_model_id,
			settings.generation_model_source,
		);
		const prompt = buildProposalPrompt({
			clusters,
			allowedKinds: allowedKindsFor(templateKey, sources),
			...(codeCandidates.length > 0 ? { codeCandidates } : {}),
			artifacts: sources.map((source) => ({
				kind: source.kind,
				version: source.version,
				content:
					source.kind.startsWith(KIND_FRONTEND_SKILL_PREFIX) && source.content.length > 2000
						? source.content.slice(0, 2000)
						: source.content,
			})),
		});
		let parsed: ReturnType<typeof parseProposalResponse>;
		try {
			const reply = await callChatModel({
				api: asProviderApi(selection.provider.api as ProviderApi),
				baseUrl: selection.provider.baseUrl,
				apiKey: selection.apiKey,
				modelId: selection.model.modelId,
				system: prompt.system,
				user: prompt.user,
			});
			parsed = parseProposalResponse(reply);
		} catch (error) {
			await updateRsiRun(db, runId, {
				status: "failed",
				summary: parsedSummary(clusters, canaryNotes),
				clusters,
				clusterCount: clusters.length,
				error: `提案生成失败：${errorMessage(error)}`,
				finishedAt: new Date(),
			});
			return;
		}
		const patches: StoredProposalPatch[] = [];
		for (const patch of parsed.patches) {
			const base = sourceByKind.get(patch.kind);
			const baseContent = base?.content ?? "";
			if (patch.content.trim() === baseContent.trim()) continue;
			const created = await createCandidateArtifact(db, {
				kind: patch.kind,
				content: patch.content,
				note: `rsi run ${runId}`,
				createdBy: run.requestedBy,
			});
			patches.push({
				kind: patch.kind,
				artifactId: created.id,
				version: created.version,
				baseArtifactId: base?.artifactId ?? null,
				baseVersion: base?.version ?? null,
				baseContent,
				content: patch.content,
				rationale: patch.rationale,
				...(patch.expectedMetric !== undefined ? { expectedMetric: patch.expectedMetric } : {}),
			});
		}
		if (patches.length === 0) {
			await updateRsiRun(db, runId, {
				status: "failed",
				summary: parsedSummary(clusters, canaryNotes),
				clusters,
				clusterCount: clusters.length,
				error: "候选补丁与当前策略内容一致或为空，未产生可评估候选",
				finishedAt: new Date(),
			});
			return;
		}
		const proposal: StoredProposal = { summary: parsed.summary, patches, evalCases };
		const summary = parsedSummary(clusters, canaryNotes);
		await updateRsiRun(db, runId, {
			status: "proposed",
			summary,
			clusters,
			clusterCount: clusters.length,
			proposal,
		});
		log.info("rsi proposal created", {
			runId,
			clusters: clusters.length,
			patches: patches.length,
			evalCases: evalCases.length,
		});
		if (settings.rsi_auto_promote && deps.rsiQueue !== undefined) {
			await deps.rsiQueue.add(
				"rsi",
				{ action: "evaluate", runId },
				{ ...QUEUE_JOB_OPTIONS, jobId: `rsi-eval-${runId}-${Date.now()}` },
			);
		}
	} catch (error) {
		await updateRsiRun(db, runId, { status: "failed", error: errorMessage(error), finishedAt: new Date() });
		throw error;
	}
}

function parsedSummary(clusters: readonly FailureCluster[], canaryNotes: readonly string[]): string {
	const top = clusters
		.slice(0, 3)
		.map((cluster) => `${cluster.signature}×${cluster.count}`)
		.join("、");
	return [`发现 ${clusters.length} 个失败簇${top === "" ? "" : `（Top: ${top}）`}`, ...canaryNotes].join("；");
}

async function runEvaluate(deps: RsiDeps, runId: string): Promise<void> {
	const { db, log } = deps;
	const [run] = await db.select().from(rsiRuns).where(eq(rsiRuns.id, runId)).limit(1);
	if (run === undefined) {
		log.warn("rsi evaluate: run missing", { runId });
		return;
	}
	const proposal = asStoredProposal(run.proposal);
	if (proposal === null || proposal.patches.length === 0) {
		await updateRsiRun(db, runId, { status: "rejected", error: "run 没有可用候选补丁", finishedAt: new Date() });
		return;
	}
	const settings = await loadSettings(db);
	if (!settings.rsi_enabled) {
		await updateRsiRun(db, runId, {
			status: "failed",
			error: "RSI 飞轮已关闭（rsi_enabled=false）",
			finishedAt: new Date(),
		});
		return;
	}
	await updateRsiRun(db, runId, { status: "evaluating", error: null });
	try {
		// Shadow-only verifier rules are observation-only: skip the expensive paired eval and mark
		// the run evaluated so an admin (or auto_promote) can activate them to collect findings.
		const allShadowVerifier = proposal.patches.every((patch) => {
			if (!patch.kind.startsWith(KIND_VERIFIER_RULE_PREFIX)) return false;
			try {
				return parseVerifierRule(patch.kind, patch.content).mode === "shadow";
			} catch {
				return false;
			}
		});
		if (allShadowVerifier) {
			const report = {
				decision: "promote" as const,
				reasons: ["shadow verifier rules are observation-only (zero blocking risk); promoted to collect findings"],
				baseline: EMPTY_METRICS,
				candidate: EMPTY_METRICS,
				wins: [],
				losses: [],
				cases: [],
			};
			await updateRsiRun(db, runId, { status: "evaluated", evalReport: report, finishedAt: new Date() });
			if (settings.rsi_auto_promote) await applyPromotion(deps, runId, settings);
			return;
		}
		const minedCases = normalizeProposedCases(proposal.evalCases);
		const seen = new Set<string>();
		const cases: EvalCase[] = [];
		for (const evalCase of [...SEED_EVAL_CASES, ...minedCases]) {
			if (seen.has(evalCase.id)) continue;
			seen.add(evalCase.id);
			cases.push(evalCase);
		}
		if (cases.length < settings.rsi_min_cases) {
			await updateRsiRun(db, runId, {
				status: "rejected",
				evalReport: {
					decision: "reject",
					reasons: [`evaluated cases ${cases.length} < required minimum ${settings.rsi_min_cases}`],
					baseline: EMPTY_METRICS,
					candidate: EMPTY_METRICS,
					wins: [],
					losses: [],
					cases: [],
				},
				finishedAt: new Date(),
			});
			return;
		}
		const baselineOverrides: Record<string, string> = {};
		const candidateOverrides: Record<string, string> = {};
		for (const patch of proposal.patches) {
			baselineOverrides[patch.kind] = patch.baseContent;
			candidateOverrides[patch.kind] = patch.content;
		}
		const selection = await resolveRsiModel(
			deps.env,
			db,
			settings.rsi_eval_model_id,
			settings.generation_model_source,
		);
		const evalDeps = await createEvalEngineDeps({ env: deps.env, db, log, selection });
		const baseline = await runEvalVariant({
			cases,
			variant: "baseline",
			bundle: { overrides: baselineOverrides },
			repetitions: 1,
			deps: evalDeps,
		});
		const candidate = await runEvalVariant({
			cases,
			variant: "candidate",
			bundle: { overrides: candidateOverrides },
			repetitions: 1,
			deps: evalDeps,
		});
		const report = compareVariantResults(baseline, candidate, {
			minWins: 1,
			maxCostRatio: 1.25,
			minCases: settings.rsi_min_cases,
		});
		await updateRsiRun(db, runId, {
			status: report.decision === "promote" ? "evaluated" : "rejected",
			evalReport: report,
			finishedAt: new Date(),
		});
		log.info("rsi evaluation done", {
			runId,
			decision: report.decision,
			baselinePassRate: report.baseline.passRate,
			candidatePassRate: report.candidate.passRate,
		});
		if (report.decision === "promote" && settings.rsi_auto_promote) {
			await applyPromotion(deps, runId, settings);
		}
	} catch (error) {
		await updateRsiRun(db, runId, { status: "failed", error: errorMessage(error), finishedAt: new Date() });
		throw error;
	}
}

async function applyPromotion(
	deps: RsiDeps,
	runId: string,
	settings: Awaited<ReturnType<typeof loadSettings>>,
): Promise<void> {
	const { db, log } = deps;
	const [run] = await db.select().from(rsiRuns).where(eq(rsiRuns.id, runId)).limit(1);
	if (run === undefined) throw new Error("run 不存在");
	const proposal = asStoredProposal(run.proposal);
	if (proposal === null || proposal.patches.length === 0) throw new Error("run 没有候选补丁可晋升");
	const canaryPercent = Math.max(0, Math.min(100, Math.trunc(settings.rsi_canary_percent)));
	const mode = decidePromotionMode(canaryPercent);
	await db.transaction(async (tx) => {
		for (const patch of proposal.patches) {
			const [pointer] = await tx
				.select()
				.from(artifactPointers)
				.where(eq(artifactPointers.kind, patch.kind))
				.limit(1);
			if (mode === "canary" && pointer !== undefined) {
				await tx
					.update(artifactPointers)
					.set({ candidateArtifactId: patch.artifactId, canaryPercent, updatedAt: new Date() })
					.where(eq(artifactPointers.kind, patch.kind));
				await tx
					.update(artifactVersions)
					.set({ status: "candidate", metrics: { runId } })
					.where(eq(artifactVersions.id, patch.artifactId));
			} else {
				if (pointer !== undefined) {
					await tx
						.update(artifactVersions)
						.set({ status: "retired" })
						.where(eq(artifactVersions.id, pointer.artifactId));
					await tx
						.update(artifactPointers)
						.set({
							artifactId: patch.artifactId,
							candidateArtifactId: null,
							canaryPercent: 0,
							updatedAt: new Date(),
						})
						.where(eq(artifactPointers.kind, patch.kind));
				} else {
					await tx.insert(artifactPointers).values({
						kind: patch.kind,
						artifactId: patch.artifactId,
						candidateArtifactId: null,
						canaryPercent: 0,
					});
				}
				await tx
					.update(artifactVersions)
					.set({ status: "active", metrics: { runId } })
					.where(eq(artifactVersions.id, patch.artifactId));
			}
		}
		await tx
			.update(rsiRuns)
			.set({ status: "promoted", updatedAt: new Date(), finishedAt: new Date() })
			.where(eq(rsiRuns.id, runId));
	});
	await writeRsiAudit(
		db,
		"admin.rsi.promote",
		runId,
		{ kinds: proposal.patches.map((patch) => patch.kind), mode, canaryPercent },
		run.requestedBy,
	);
	log.info("rsi candidate promoted", {
		runId,
		mode,
		canaryPercent,
		kinds: proposal.patches.map((patch) => patch.kind),
	});
}

async function runPromote(deps: RsiDeps, runId: string): Promise<void> {
	const [run] = await deps.db.select().from(rsiRuns).where(eq(rsiRuns.id, runId)).limit(1);
	if (run === undefined) throw new Error("run 不存在");
	if (run.status !== "evaluated") throw new Error(`run 状态为 ${run.status}，不允许直接晋升`);
	const report = run.evalReport as { decision?: string } | null;
	if (report?.decision !== "promote") throw new Error("run 评估结论不是 promote，不允许晋升");
	const settings = await loadSettings(deps.db);
	await applyPromotion(deps, runId, settings);
}

async function runRollback(deps: RsiDeps, kind: string | undefined): Promise<void> {
	if (kind === undefined || kind.trim() === "") throw new Error("rollback 缺少 kind");
	const { db, log } = deps;
	const [pointer] = await db.select().from(artifactPointers).where(eq(artifactPointers.kind, kind)).limit(1);
	if (pointer === undefined || pointer.candidateArtifactId === null) {
		log.info("rsi rollback: no canary candidate to clear", { kind });
		return;
	}
	await db.transaction(async (tx) => {
		await tx
			.update(artifactVersions)
			.set({ status: "retired" })
			.where(eq(artifactVersions.id, pointer.candidateArtifactId!));
		await tx
			.update(artifactPointers)
			.set({ candidateArtifactId: null, canaryPercent: 0, updatedAt: new Date() })
			.where(eq(artifactPointers.kind, kind));
	});
	await writeRsiAudit(db, "admin.rsi.rollback", kind, { kind }, null);
	log.info("rsi canary rolled back", { kind });
}

/** Entrypoint for one BullMQ QUEUE_RSI job. */
export async function handleRsiJob(deps: RsiDeps, job: RsiJob): Promise<void> {
	switch (job.action) {
		case "mine": {
			if (job.runId === undefined) throw new Error("mine job 缺少 runId");
			await runMine(deps, job.runId, job.days);
			return;
		}
		case "evaluate": {
			if (job.runId === undefined) throw new Error("evaluate job 缺少 runId");
			await runEvaluate(deps, job.runId);
			return;
		}
		case "promote": {
			if (job.runId === undefined) throw new Error("promote job 缺少 runId");
			await runPromote(deps, job.runId);
			return;
		}
		case "rollback": {
			await runRollback(deps, job.kind);
			return;
		}
		default:
			throw new Error(`unknown rsi action: ${String((job as { action?: unknown }).action)}`);
	}
}

// Re-export nothing else: entrypoints are handleRsiJob + StoredProposal* types.
