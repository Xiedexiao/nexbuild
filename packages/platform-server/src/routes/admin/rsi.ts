// /admin/rsi — RSI 飞轮管理面：近周期 outcome 概览（失败码/构建门/冒烟分布 + Top 失败簇）、
// 策略制品 active/灰度视图、最近提案 run 列表；触发 mine / evaluate / promote / rollback 任务。
import {
	type RsiArtifactViewDto,
	type RsiClusterDto,
	type RsiEvalReportDto,
	type RsiOverviewDto,
	type RsiRunDto,
	rsiRollbackRequest,
} from "@nexbuild/platform-shared";
import type { GenerationOutcomeRow, RsiRunRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../../deps.ts";
import { writeAudit } from "../../lib/audit.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { ApiError } from "../../lib/errors.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { uuidv7 } from "../../lib/ids.ts";
import { parseUuidParam } from "../../lib/query.ts";

const overviewQuery = z.object({
	days: z.coerce.number().int().min(1).max(90).optional(),
});

const mineBody = z
	.object({
		days: z.number().int().min(1).max(90).optional(),
	})
	.optional();

const RECENT_OUTCOME_LIMIT = 2000;
const RUN_LIST_LIMIT = 30;

function outcomeSignature(row: GenerationOutcomeRow): { signature: string; code: string } | null {
	if (row.state === "cancelled") return null;
	if (row.state === "completed") {
		if (row.buildGateStatus === "failed") return { signature: row.buildSignature ?? "build:unknown", code: "BUILD" };
		const client = Array.isArray(row.clientErrorSignatures)
			? row.clientErrorSignatures.filter((value): value is string => typeof value === "string")
			: [];
		if (client.length > 0) return { signature: client[0], code: "CLIENT" };
		if (row.smokeStatus === "failed") {
			const sigs = Array.isArray(row.smokeSignatures)
				? row.smokeSignatures.filter((value): value is string => typeof value === "string")
				: [];
			return { signature: sigs[0] ?? "smoke:unknown", code: "SMOKE" };
		}
		return null;
	}
	const code = row.failureCode ?? "ENGINE";
	return { signature: row.failureSignature ?? `fail:${code.toLowerCase()}`, code };
}

function topClusters(rows: readonly GenerationOutcomeRow[]): RsiClusterDto[] {
	const map = new Map<string, RsiClusterDto>();
	for (const row of rows) {
		const primary = outcomeSignature(row);
		if (primary === null) continue;
		let cluster = map.get(primary.signature);
		if (cluster === undefined) {
			cluster = { signature: primary.signature, code: primary.code, count: 0, sampleErrors: [] };
			map.set(primary.signature, cluster);
		}
		cluster.count += 1;
	}
	return [...map.values()].sort((a, b) => b.count - a.count || a.signature.localeCompare(b.signature)).slice(0, 10);
}

interface StoredPatch {
	kind?: unknown;
	baseVersion?: unknown;
	rationale?: unknown;
	expectedMetric?: unknown;
	content?: unknown;
}

function rsiRunDto(row: RsiRunRow): RsiRunDto {
	const clusters = Array.isArray(row.clusters) ? (row.clusters as RsiClusterDto[]) : [];
	const rawProposal =
		typeof row.proposal === "object" && row.proposal !== null
			? (row.proposal as {
					summary?: unknown;
					patches?: unknown;
					evalCases?: unknown;
				})
			: null;
	const proposal =
		rawProposal === null
			? null
			: {
					summary: typeof rawProposal.summary === "string" ? rawProposal.summary : "",
					patches: Array.isArray(rawProposal.patches)
						? (rawProposal.patches as StoredPatch[]).map((patch) => {
								const content = typeof patch.content === "string" ? patch.content : "";
								return {
									kind: typeof patch.kind === "string" ? patch.kind : "",
									baseVersion: typeof patch.baseVersion === "number" ? patch.baseVersion : null,
									rationale: typeof patch.rationale === "string" ? patch.rationale : "",
									...(typeof patch.expectedMetric === "string"
										? { expectedMetric: patch.expectedMetric }
										: {}),
									contentChars: content.length,
									contentPreview: content.length > 200 ? `${content.slice(0, 200)}…` : content,
								};
							})
						: [],
					evalCases: Array.isArray(rawProposal.evalCases)
						? (rawProposal.evalCases as Array<{ id?: unknown; prompt?: unknown }>)
								.filter(
									(item): item is { id: string; prompt: string } =>
										typeof item === "object" &&
										item !== null &&
										typeof item.id === "string" &&
										typeof item.prompt === "string",
								)
								.map((item) => ({ id: item.id, prompt: item.prompt }))
						: [],
				};
	const evalReport =
		typeof row.evalReport === "object" && row.evalReport !== null ? (row.evalReport as RsiEvalReportDto) : null;
	return {
		id: row.id,
		status: row.status,
		requestedBy: row.requestedBy,
		days: row.days,
		clusterCount: row.clusterCount,
		summary: row.summary,
		clusters,
		proposal,
		evalReport,
		error: row.error,
		createdAt: row.createdAt.toISOString(),
		updatedAt: row.updatedAt.toISOString(),
		finishedAt: row.finishedAt === null ? null : row.finishedAt.toISOString(),
	};
}

function increment(map: Record<string, number>, key: string): void {
	map[key] = (map[key] ?? 0) + 1;
}

export function adminRsiRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/rsi", async (request): Promise<RsiOverviewDto> => {
			const query = overviewQuery.safeParse(request.query ?? {});
			if (!query.success) {
				throw ApiError.validation("days must be an integer between 1 and 90");
			}
			const days = query.data.days ?? 7;
			const [outcomes, runs, artifacts] = await Promise.all([
				deps.repos.rsi.listRecentOutcomes(days, RECENT_OUTCOME_LIMIT),
				deps.repos.rsi.listRuns(RUN_LIST_LIMIT),
				deps.repos.rsi.listActiveArtifacts(),
			]);
			const outcomesByState: Record<string, number> = {};
			const outcomesByCode: Record<string, number> = {};
			const buildGate: Record<string, number> = {};
			const smoke: Record<string, number> = {};
			let failures = 0;
			for (const row of outcomes) {
				increment(outcomesByState, row.state);
				increment(buildGate, row.buildGateStatus);
				increment(smoke, row.smokeStatus);
				if (row.state === "failed") {
					failures += 1;
					increment(outcomesByCode, row.failureCode ?? "ENGINE");
				} else if (row.buildGateStatus === "failed") {
					failures += 1;
					increment(outcomesByCode, "BUILD");
				} else if (row.smokeStatus === "failed") {
					failures += 1;
					increment(outcomesByCode, "SMOKE");
				} else {
					increment(outcomesByCode, "OK");
				}
			}
			const artifactViews: RsiArtifactViewDto[] = artifacts.map((artifact) => ({
				kind: artifact.kind,
				version: artifact.version,
				contentHash: artifact.contentHash,
				source: artifact.source,
				candidateVersion: artifact.candidateVersion,
				canaryPercent: artifact.canaryPercent,
				updatedAt: artifact.updatedAt.toISOString(),
			}));
			return {
				days,
				totalOutcomes: outcomes.length,
				failureRate: outcomes.length === 0 ? 0 : failures / outcomes.length,
				outcomesByState,
				outcomesByCode,
				buildGate,
				smoke,
				topClusters: topClusters(outcomes),
				artifacts: artifactViews,
				runs: runs.map(rsiRunDto),
			};
		});

		app.post(
			"/rsi/mine",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const body = parseWith(mineBody, request.body ?? {});
				const settings = await deps.settingsStore.get();
				if (!settings.rsi_enabled) {
					throw ApiError.conflict("RSI 飞轮未开启：请先在平台设置开启 rsi_enabled");
				}
				const days = body?.days ?? 7;
				const run = await deps.repos.rsi.createRun({ id: uuidv7(), requestedBy: actor.id, days });
				try {
					await deps.queues.addRsi({ action: "mine", runId: run.id, days, requestedBy: actor.id });
				} catch (error) {
					await deps.repos.rsi.markRunFailed(
						run.id,
						`入队失败：${error instanceof Error ? error.message : String(error)}`,
					);
					throw ApiError.upstream("failed to enqueue rsi mine job");
				}
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.rsi.mine",
					resourceType: "rsi_run",
					resourceId: run.id,
					payload: { days },
				});
				return reply.code(202).send(rsiRunDto(run));
			},
		);

		app.post(
			"/rsi/runs/:id/evaluate",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const runId = parseUuidParam(params.id, "rsi run id");
				const run = await deps.repos.rsi.findRun(runId);
				if (run === undefined) throw ApiError.notFound("rsi run not found");
				if (run.status !== "proposed") {
					throw ApiError.conflict(`rsi run status is ${run.status}; only proposed runs can be evaluated`);
				}
				const settings = await deps.settingsStore.get();
				if (!settings.rsi_enabled) {
					throw ApiError.conflict("RSI 飞轮未开启：请先在平台设置开启 rsi_enabled");
				}
				try {
					await deps.queues.addRsi({ action: "evaluate", runId, requestedBy: actor.id });
				} catch {
					throw ApiError.upstream("failed to enqueue rsi evaluate job");
				}
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.rsi.evaluate",
					resourceType: "rsi_run",
					resourceId: runId,
					payload: { clusterCount: run.clusterCount },
				});
				return reply.code(202).send({ id: runId, status: run.status });
			},
		);

		app.post(
			"/rsi/runs/:id/promote",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const runId = parseUuidParam(params.id, "rsi run id");
				const run = await deps.repos.rsi.findRun(runId);
				if (run === undefined) throw ApiError.notFound("rsi run not found");
				if (run.status !== "evaluated") {
					throw ApiError.conflict(`rsi run status is ${run.status}; only evaluated runs can be promoted`);
				}
				const report = run.evalReport as { decision?: string } | null;
				if (report?.decision !== "promote") {
					throw ApiError.conflict("rsi run evaluation decision is not promote");
				}
				const settings = await deps.settingsStore.get();
				if (!settings.rsi_enabled) {
					throw ApiError.conflict("RSI 飞轮未开启：请先在平台设置开启 rsi_enabled");
				}
				try {
					await deps.queues.addRsi({ action: "promote", runId, requestedBy: actor.id });
				} catch {
					throw ApiError.upstream("failed to enqueue rsi promote job");
				}
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.rsi.promote",
					resourceType: "rsi_run",
					resourceId: runId,
					payload: { requested: true },
				});
				return reply.code(202).send({ id: runId, status: run.status });
			},
		);

		app.post(
			"/rsi/rollback",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const body = parseWith(rsiRollbackRequest, request.body);
				const artifacts = await deps.repos.rsi.listActiveArtifacts();
				if (!artifacts.some((artifact) => artifact.kind === body.kind)) {
					throw ApiError.notFound("artifact kind not found");
				}
				try {
					await deps.queues.addRsi({ action: "rollback", kind: body.kind, requestedBy: actor.id });
				} catch {
					throw ApiError.upstream("failed to enqueue rsi rollback job");
				}
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.rsi.rollback",
					resourceType: "artifact",
					resourceId: body.kind,
					payload: {},
				});
				return reply.code(202).send({ ok: true, kind: body.kind });
			},
		);
	};
}
