// 逐轮 outcome 落库（RSI 飞轮观测层）：把一轮生成的终态、失败码/签名、构建门与冒烟结果、
// 使用到的策略制品版本、模型与 token/耗时写进 nb_generation_outcomes，供失败聚类与按版本
// 统计通过率。写失败只告警，绝不影响轮终态。
import { randomUUID } from "node:crypto";
import { generationOutcomes } from "@nexbuild/platform-shared/schema";
import { and, desc, eq } from "drizzle-orm";
import type { Db } from "../lib/db.ts";
import type { Logger } from "../lib/log.ts";
import type { ArtifactRef } from "./artifact-store.ts";
import { clientErrorSignatures, smokeErrorSignatures } from "./failure-signature.ts";
import type { VerifierFinding } from "./verifier.ts";

export interface TurnOutcomeRecord {
	turnId: string;
	projectId: string;
	conversationId: string;
	templateKey: string | null;
	templateVersion: number | null;
	modelId: string | null;
	provider: string | null;
	promptDigest: string | null;
	artifactRefs: ArtifactRef[];
	skeletonKey: string | null;
	state: "completed" | "failed" | "cancelled";
	failureCode: string | null;
	failureSignature: string | null;
	validationKind: string | null;
	buildGateStatus: "skipped" | "passed" | "repaired" | "failed";
	repairRounds: number;
	buildSignature: string | null;
	retryCount?: number;
	fallbackModelId?: string | null;
	validationRepairs?: number;
	toolFailures?: Record<string, number>;
	verifierFindings?: VerifierFinding[];
	/** 轮末视觉验收得分 (0-5)。 */
	uiScore?: number | null;
	/** 轮末视觉验收发现的具体问题。 */
	uiIssues?: string[];
	inputTokens: number;
	outputTokens: number;
	durationMs: number;
}

export async function recordTurnOutcome(db: Db, record: TurnOutcomeRecord, log?: Pick<Logger, "warn">): Promise<void> {
	const values = {
		turnId: record.turnId,
		projectId: record.projectId,
		conversationId: record.conversationId,
		templateKey: record.templateKey,
		templateVersion: record.templateVersion,
		modelId: record.modelId,
		provider: record.provider,
		promptDigest: record.promptDigest,
		artifactRefs: record.artifactRefs,
		skeletonKey: record.skeletonKey,
		state: record.state,
		failureCode: record.failureCode,
		failureSignature: record.failureSignature,
		validationKind: record.validationKind,
		buildGateStatus: record.buildGateStatus,
		repairRounds: record.repairRounds,
		buildSignature: record.buildSignature,
		retryCount: record.retryCount ?? 0,
		fallbackModelId: record.fallbackModelId ?? null,
		validationRepairs: record.validationRepairs ?? 0,
		toolFailures: record.toolFailures ?? {},
		verifierFindings: record.verifierFindings ?? [],
		uiScore: record.uiScore ?? null,
		uiIssues: record.uiIssues ?? [],
		inputTokens: record.inputTokens,
		outputTokens: record.outputTokens,
		durationMs: record.durationMs,
	};
	try {
		await db
			.insert(generationOutcomes)
			.values({ id: randomUUID(), ...values })
			.onConflictDoUpdate({ target: generationOutcomes.turnId, set: values });
	} catch (error) {
		log?.warn("turn outcome write failed; turn outcome unchanged", {
			turnId: record.turnId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/** Backfill smoke status/signatures onto the project's latest pending outcome row (best effort). */
export async function recordSmokeOutcome(
	db: Db,
	input: { projectId: string; status: "passed" | "failed" | "skipped"; errors: readonly string[] },
	log?: Pick<Logger, "warn">,
): Promise<void> {
	try {
		await db
			.update(generationOutcomes)
			.set({
				smokeStatus: input.status,
				smokeSignatures: input.status === "failed" ? smokeErrorSignatures(input.errors) : [],
			})
			.where(and(eq(generationOutcomes.projectId, input.projectId), eq(generationOutcomes.smokeStatus, "pending")));
	} catch (error) {
		log?.warn("smoke outcome backfill failed", {
			projectId: input.projectId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}

/**
 * Backfill browser client-error signatures onto the project's latest outcome row (best effort).
 * Client errors arrive after preview interactions, often after the turn outcome was written;
 * they are the main "escaped defect" signal used by the RSI miner / verifier proposals.
 */
export async function recordClientErrorOutcome(
	db: Db,
	input: { projectId: string; entries: readonly { kind: string; message: string }[] },
	log?: Pick<Logger, "warn">,
): Promise<void> {
	if (input.entries.length === 0) return;
	const signatures = clientErrorSignatures(input.entries);
	if (signatures.length === 0) return;
	try {
		const [latest] = await db
			.select({ id: generationOutcomes.id, existing: generationOutcomes.clientErrorSignatures })
			.from(generationOutcomes)
			.where(eq(generationOutcomes.projectId, input.projectId))
			.orderBy(desc(generationOutcomes.createdAt))
			.limit(1);
		if (latest === undefined) return;
		const previous = Array.isArray(latest.existing)
			? latest.existing.filter((value): value is string => typeof value === "string")
			: [];
		const merged = [...new Set([...previous, ...signatures])].sort();
		await db
			.update(generationOutcomes)
			.set({ clientErrorSignatures: merged })
			.where(and(eq(generationOutcomes.id, latest.id), eq(generationOutcomes.projectId, input.projectId)));
	} catch (error) {
		log?.warn("client error outcome backfill failed", {
			projectId: input.projectId,
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
