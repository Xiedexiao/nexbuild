// One generation turn end-to-end (ws3 spec §2): locks/lease → model+template resolution →
// per-turn config materialization → engine spawn (pi RPC) → session resume → prompt → event
// normalization → interactions → cancel/crash handling → terminal DB state + events, with the
// turn-end build gate (build-type projects) and one automatic repair round before finalizing.
import { randomUUID } from "node:crypto";
import { existsSync } from "node:fs";
import { chmod, mkdir, rm, writeFile } from "node:fs/promises";
import { isAbsolute, join, relative, resolve } from "node:path";
import {
	cancelKey,
	type EventPayloadMap,
	type GenerationJob,
	guidancePendingKey,
	type InteractionPrompt,
	type ModelRefSnapshot,
	type PlatformEventType,
	type PlatformSettings,
	type ProviderApi,
	QUEUE_JOB_OPTIONS,
	STEER_QUEUE_TTL_SECONDS,
	steerKey,
	TURN_LEASE_TTL_SECONDS,
	truncateSummary,
	turnLeaseKey,
	type UsageSnapshot,
	WORKSPACE_AGENT_DIR,
	WORKSPACE_LOCK_HEARTBEAT_SECONDS,
	WORKSPACE_LOCK_TTL_SECONDS,
	WORKSPACE_SESSIONS_SUBDIR,
	workspaceLockKey,
} from "@nexbuild/platform-shared";
import { decryptApiKey } from "@nexbuild/platform-shared/crypto";
import {
	type ConversationRow,
	codeSnapshots,
	conversations,
	generationOutcomes,
	interactions,
	type ModelRow,
	messageFiles,
	messageImages,
	messages,
	models,
	type ProjectRow,
	type ProviderRow,
	previews,
	projects,
	providers,
	releases,
	type TurnRow,
	tokenUsage,
	turns,
	users,
} from "@nexbuild/platform-shared/schema";
import type { Queue } from "bullmq";
import { and, asc, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import {
	CODE_SNAPSHOT_RETENTION,
	deleteCodeSnapshotObject,
	deleteOrphanSnapshotFiles,
	deleteSnapshotFiles,
	extractSnapshotLocal,
	fetchCodeSnapshotLocal,
	restoreWorkspace,
	snapshotWorkspace,
	snapshotWorkspaceLocal,
	uploadCodeSnapshot,
} from "../generation/workspace-sync.ts";
import type { Db } from "../lib/db.ts";
import { buildEngineEnv, sanitizeEnv, type WorkerEnv } from "../lib/env.ts";
import type { AppendedEvent, EventSink } from "../lib/events.ts";
import type { Logger } from "../lib/log.ts";
import { acquireLock, releaseLock, renewLock, takeOverStaleWorkspaceLock } from "../lib/redis.ts";
import type { ShutdownRegistry } from "../lib/registry.ts";
import { loadSettings } from "../lib/settings.ts";
import { ensureDir, existsPath, workspacePath } from "../lib/workspace.ts";
import type { BackendRestartHooks } from "../preview/backend-restart.ts";
import {
	type ArtifactRef,
	type EffectiveArtifact,
	KIND_FIX_PLAYBOOK,
	KIND_MODEL_PARAMS_POLICY,
	KIND_MODIFY_PROMPT,
	KIND_NUDGE_PROMPT_FINAL,
	KIND_NUDGE_PROMPT_FIRST,
	KIND_PLANNING_PROMPT,
	KIND_RECOVERY_PROMPT,
	KIND_REPAIR_PROMPT_BUILD,
	KIND_REPAIR_PROMPT_VALIDATION,
	KIND_SELF_REVIEW_PROMPT,
	KIND_SKELETON_PREFIX,
	KIND_UI_JUDGE_RUBRIC,
	KIND_VISUAL_POLISH_PROMPT,
	loadEffectiveArtifacts,
	resolveTurnArtifacts,
	sha256Hex,
} from "./artifact-store.ts";
import { detectBuildGateTargets, runBuildGate } from "./build-gate.ts";
import { buildErrorSignature, failureSignatureFor } from "./failure-signature.ts";
import { buildFrontendSkillsPrompt, materializeFrontendSkills } from "./frontend-skills.ts";
import { NB_ASK_TITLE_PREFIX, NB_POLICY_NOTIFY_PREFIX } from "./guards.ts";
import { type AnswerMessage, type AnswerWait, cancelledUiReply, waitForInteractionAnswer } from "./interactions.ts";
import {
	buildAgentsMd,
	type MaterializeProvider,
	materializeModelParams,
	renderModelsJson,
	type ThinkingLevelParam,
} from "./materialize.ts";
import { materializeMcpJson } from "./mcp-materialize.ts";
import {
	applyParamRule,
	DEFAULT_MODEL_POLICY,
	isUpstreamRetryable,
	type ModelOutcomeStat,
	type ModelPolicy,
	orderCandidatesByPolicy,
	parseModelPolicy,
	selectParamRule,
} from "./model-policy.ts";
import {
	costMicros,
	DeltaAggregator,
	type DeltaFlush,
	isAbortedMessage,
	isFileTool,
	messageFailure,
	messageText,
	summarizeToolArgs,
	summarizeToolResult,
	toolFileChange,
	usageSnapshot,
} from "./normalize.ts";
import {
	buildBuildRepairPrompt,
	buildNudgePrompt,
	buildRecoveryPrompt,
	buildValidationRepairPrompt,
} from "./recovery.ts";
import {
	asWireEvent,
	type EngineExitInfo,
	type EngineHandle,
	type ExtensionUiResponseWire,
	startEngine,
} from "./rpc-driver.ts";
import {
	assembleTurnPrompt,
	buildSkeletonPreamble,
	detectSeededSkeleton,
	loadTemplateForKey,
	type PreinstallHandle,
	seedSkeleton,
	startPreinstallSkeletonDependencies,
	workspaceNeedsSkeleton,
} from "./scaffold.ts";
import { applySkeletonOverlay } from "./skeleton-artifact.ts";
import { runSnapshotFinalizer, waitForPendingFinalizer } from "./snapshot-finalizer.ts";
import { recordTurnOutcome } from "./turn-outcome.ts";
import { buildVisualPolishPrompt } from "./ui-judge.ts";
import { validateWorkspaceContract, type WorkspaceValidation } from "./validate.ts";
import { enforcedViolations, evaluateVerifierRules, extractVerifierRules, type VerifierFinding } from "./verifier.ts";
import { shouldTriggerVisualPolish, type VisualReviewResult } from "./visual-review.ts";
import type { WireExtensionUiRequest } from "./wire.ts";
import { findSourceFilesChangedSince } from "./workspace-changes.ts";

export interface TurnRunDeps {
	env: WorkerEnv;
	db: Db;
	/** command client: locks, cancel polling, interaction subscriber duplication */
	redis: Redis;
	events: EventSink;
	generationQueue: Queue<GenerationJob>;
	log: Logger;
	registry: ShutdownRegistry;
	/** preview backend hot-restart hooks (fix item 1, 2026-09); absent in tests without a preview stack */
	previewRestarts?: BackendRestartHooks;
	/** 轮末视觉验收实现（生产 index.ts 注入 reviewBuiltApp；缺省跳过，便于单测不启动浏览器） */
	reviewVisual?: (input: {
		workspace: string;
		model: ModelRow;
		provider: ProviderRow;
		apiKey: string | null;
		rubric: string;
	}) => Promise<VisualReviewResult>;
}

/** Readable configuration/pipeline error (message goes verbatim into turn.failed). */
export class TurnFailure extends Error {}

const TERMINAL_TURN_STATES = new Set(["completed", "failed", "cancelled"]);
const NO_RESPONSE_ANSWER = "用户未响应，采用默认";
const WORKER_ID = randomUUID();
const AGGREGATOR_TICK_MS = 100;
/** frozen cancel convention: poll cancelKey(turnId) every 2s while a turn runs */
const CANCEL_POLL_MS = 2_000;
/** Upper bound on waiting for the engine's abort inside the cancel poll (see checkCancel). */
const ABORT_WAIT_MS = 15_000;
const WATCHDOG_TICK_MS = 30_000;
const PROMPT_ACK_TIMEOUT_MS = 30_000;

interface ModelSelection {
	model: ModelRow;
	provider: ProviderRow;
	promoted: boolean;
}

interface ToolRunRecord {
	toolName: string;
	startedAt: number;
	existedBefore: boolean;
	path?: string;
}

interface PendingInteraction {
	interactionId: string;
	kind: "select" | "confirm" | "input";
	wait: AnswerWait;
}

function noop(): void {}

function toJsonValue(value: unknown): unknown {
	if (value === null || value === undefined) return null;
	const kind = typeof value;
	if (kind === "string" || kind === "number" || kind === "boolean") return value;
	try {
		return JSON.parse(JSON.stringify(value));
	} catch {
		return String(value);
	}
}

function answerToString(answer: unknown): string {
	if (answer === null || answer === undefined) return "";
	if (typeof answer === "string") return answer;
	if (typeof answer === "number" || typeof answer === "boolean") return String(answer);
	try {
		return JSON.stringify(answer);
	} catch {
		return String(answer);
	}
}

const AFFIRMATIVE_ANSWERS = new Set([
	"true",
	"yes",
	"y",
	"ok",
	"confirm",
	"confirmed",
	"是",
	"好",
	"好的",
	"确认",
	"同意",
]);

function isAffirmative(answer: unknown): boolean {
	if (typeof answer === "boolean") return answer;
	if (typeof answer === "number") return answer !== 0;
	if (typeof answer !== "string") return false;
	return AFFIRMATIVE_ANSWERS.has(answer.trim().toLowerCase());
}

async function resolveModel(
	db: Db,
	conversation: ConversationRow,
	priority: "user" | "gateway" = "user",
	routing?: { policy: ModelPolicy; stats: ReadonlyMap<string, ModelOutcomeStat> },
): Promise<ModelSelection | undefined> {
	// drizzle select builders are single-use; build a fresh joined query per lookup.
	const joinQuery = () =>
		db
			.select({ model: models, provider: providers })
			.from(models)
			.innerJoin(providers, eq(models.providerId, providers.id));
	const loadById = async (modelId: string | null): Promise<ModelSelection | undefined> => {
		if (modelId === null) return undefined;
		const rows = await joinQuery()
			.where(and(eq(models.id, modelId), eq(models.enabled, true), eq(providers.enabled, true)))
			.limit(1);
		const row = rows[0];
		return row === undefined ? undefined : { model: row.model, provider: row.provider, promoted: false };
	};
	// 显式选择（pending/active）优先，尊重用户/平台意图。
	if (conversation.pendingModelId !== null) {
		const pending = await loadById(conversation.pendingModelId);
		if (pending !== undefined) return { ...pending, promoted: true };
	}
	if (conversation.activeModelId !== null) {
		const active = await loadById(conversation.activeModelId);
		if (active !== undefined) return active;
	}
	const enabled = await joinQuery()
		.where(and(eq(models.enabled, true), eq(providers.enabled, true)))
		.orderBy(asc(models.createdAt));
	// 候选优先级由 NB_MODEL_PRIORITY 控制："user"=按人可用目录（desktop:<工号>）优先、网关兜底；
	// "gateway"=共享网关优先、按人目录兜底。保证选中的模型落在该用户实际可用的凭证/目录上。
	const isGateway = (row: { provider: { name: string } }): boolean => !row.provider.name.startsWith("desktop:");
	const gateway = enabled.find((row) => isGateway(row) && row.model.isDefault) ?? enabled.find(isGateway);
	const ownerRows = await db
		.select({ username: users.username })
		.from(conversations)
		.innerJoin(projects, eq(conversations.projectId, projects.id))
		.innerJoin(users, eq(users.id, projects.ownerId))
		.where(eq(conversations.id, conversation.id))
		.limit(1);
	const ownerName = ownerRows[0]?.username ?? "";
	const desktopRow =
		ownerName !== "" ? enabled.find((row) => row.provider.name === `desktop:${ownerName}`) : undefined;
	// RSI model_params_policy.routing: when enabled, pick among this user's usable models
	// (shared gateway + the owner's own desktop catalog) by UCB score over recent outcomes.
	if (routing?.policy.routing.enabled === true) {
		const usable = enabled
			.filter((row) => isGateway(row) || (ownerName !== "" && row.provider.name === `desktop:${ownerName}`))
			.map((row) => ({ ...row, key: `${row.provider.name}/${row.model.modelId}` }));
		if (usable.length > 0) {
			const picked = orderCandidatesByPolicy(usable, routing.stats, routing.policy.routing)[0];
			if (picked !== undefined) return { model: picked.model, provider: picked.provider, promoted: false };
		}
	}
	const preferred = priority === "user" ? (desktopRow ?? gateway) : (gateway ?? desktopRow);
	if (preferred !== undefined) return { model: preferred.model, provider: preferred.provider, promoted: false };
	const def = enabled.find((row) => row.model.isDefault);
	if (def !== undefined) return { model: def.model, provider: def.provider, promoted: false };
	const fallback = enabled[0];
	return fallback === undefined ? undefined : { model: fallback.model, provider: fallback.provider, promoted: false };
}

async function loadModelOutcomeStats(db: Db): Promise<Map<string, ModelOutcomeStat>> {
	const stats = new Map<string, ModelOutcomeStat>();
	try {
		const since = new Date(Date.now() - 30 * 24 * 60 * 60 * 1000);
		const rows = await db
			.select({
				provider: generationOutcomes.provider,
				modelId: generationOutcomes.modelId,
				total: sql<number>`count(*)::int`,
				successes: sql<number>`count(*) filter (where ${generationOutcomes.state} = 'completed' and ${generationOutcomes.buildGateStatus} <> 'failed' and ${generationOutcomes.smokeStatus} <> 'failed')::int`,
			})
			.from(generationOutcomes)
			.where(gte(generationOutcomes.createdAt, since))
			.groupBy(generationOutcomes.provider, generationOutcomes.modelId);
		for (const row of rows) {
			if (row.provider === null || row.modelId === null) continue;
			const key = `${row.provider}/${row.modelId}`;
			stats.set(key, { key, attempts: Number(row.total), successes: Number(row.successes) });
		}
	} catch {
		// stats are advisory only; a failed query must never fail a turn
	}
	return stats;
}

/** Pick a fallback model (different nb_models row) using the routing policy when available. */
async function resolveFallbackModel(
	deps: TurnRunDeps,
	conversation: ConversationRow,
	excludeModelRowId: string,
	policy: ModelPolicy,
	stats: ReadonlyMap<string, ModelOutcomeStat>,
): Promise<ModelSelection | undefined> {
	try {
		const rows = await deps.db
			.select({ model: models, provider: providers })
			.from(models)
			.innerJoin(providers, eq(models.providerId, providers.id))
			.where(and(eq(models.enabled, true), eq(providers.enabled, true)))
			.orderBy(asc(models.createdAt));
		const ownerRows = await deps.db
			.select({ username: users.username })
			.from(conversations)
			.innerJoin(projects, eq(conversations.projectId, projects.id))
			.innerJoin(users, eq(users.id, projects.ownerId))
			.where(eq(conversations.id, conversation.id))
			.limit(1);
		const ownerName = ownerRows[0]?.username ?? "";
		const candidates = rows
			.filter((row) => row.model.id !== excludeModelRowId)
			.filter((row) => !row.provider.name.startsWith("desktop:") || row.provider.name === `desktop:${ownerName}`)
			.filter(
				(row) =>
					row.provider.apiKeyCipher === null ||
					decryptApiKey(deps.env.encryptionSecret, row.provider.apiKeyCipher) !== undefined,
			)
			.map((row) => ({ ...row, key: `${row.provider.name}/${row.model.modelId}` }));
		const ordered = orderCandidatesByPolicy(candidates, stats, policy.routing);
		const picked = ordered[0];
		return picked === undefined ? undefined : { model: picked.model, provider: picked.provider, promoted: false };
	} catch {
		return undefined;
	}
}

export async function runGenerationTurn(deps: TurnRunDeps, job: GenerationJob): Promise<void> {
	const { conversationId, turnId, projectId } = job;
	const attempt = Number.isInteger(job.attempt) && job.attempt >= 1 ? job.attempt : 1;
	const log = deps.log;

	const turnRows = await deps.db.select().from(turns).where(eq(turns.id, turnId));
	const turn: TurnRow | undefined = turnRows[0];
	if (turn === undefined) {
		log.warn("turn row missing; dropping generation job", { turnId });
		return;
	}
	if (TERMINAL_TURN_STATES.has(turn.state)) {
		log.info("turn already terminal; skipping", { turnId, state: turn.state });
		return;
	}
	const conversationRows = await deps.db.select().from(conversations).where(eq(conversations.id, conversationId));
	const conversation: ConversationRow | undefined = conversationRows[0];
	const projectRows = await deps.db.select().from(projects).where(eq(projects.id, projectId));
	const project: ProjectRow | undefined = projectRows[0];
	if (conversation === undefined || project === undefined) {
		log.warn("conversation/project missing; dropping generation job", { conversationId, projectId, turnId });
		return;
	}

	// Per-project workspace lock: only one turn mutates a workspace at a time. Contention requeues
	// with a 30s delay and unchanged attempt (ws3 spec §2.2). Exception (crash recovery): a dead
	// incarnation of THE SAME turn leaves a stale self-held lock (value=turnId, TTL 900s) whose
	// liveness lease (TTL 120s) has expired — take it over instead of requeueing until the TTL burns.
	const wsLockValue = turnId;
	let wsLockHeld = await acquireLock(deps.redis, workspaceLockKey(projectId), wsLockValue, WORKSPACE_LOCK_TTL_SECONDS);
	if (!wsLockHeld) {
		wsLockHeld = await takeOverStaleWorkspaceLock(deps.redis, projectId, turnId);
		if (wsLockHeld) {
			log.info("took over stale workspace lock from a crashed incarnation", { projectId, turnId });
		}
	}
	if (!wsLockHeld) {
		log.info("workspace locked by another turn; requeueing in 30s", { projectId, turnId });
		await deps.generationQueue.add(
			"generation",
			{ conversationId, turnId, projectId, attempt },
			{ ...QUEUE_JOB_OPTIONS, delay: 30_000 },
		);
		return;
	}
	if (!(await acquireLock(deps.redis, turnLeaseKey(turnId), WORKER_ID, TURN_LEASE_TTL_SECONDS))) {
		log.warn("turn lease held by another worker; dropping duplicate job", { turnId });
		await releaseLock(deps.redis, workspaceLockKey(projectId), wsLockValue).catch(noop);
		return;
	}
	// The previous terminal turn handed its snapshot chain to a background finalizer (the locks
	// were released before the pack), so a tar may still be reading the tree this turn is about to
	// write. Wait for the finalizer in flight for this project before the first workspace touch
	// below (restore / materialization / skeleton seeding). Never rejects; while we hold the
	// workspace lock no newer finalizer for this project can start behind our back.
	await waitForPendingFinalizer(projectId);

	const ws = workspacePath(deps.env.workspacesDir, projectId);
	// HOME stays workspace-scoped (isolates npm/git state); the pi agent config dir is the frozen
	// WORKSPACE_AGENT_DIR (.pi-agent) — models.json materializes there and PI_CODING_AGENT_DIR points at it.
	const piHome = join(ws, ".pi-home");
	const agentDir = join(ws, WORKSPACE_AGENT_DIR);
	const sessionsDir = join(ws, WORKSPACE_SESSIONS_SUBDIR);

	// ---- runner state ----
	const localStartedAt = Date.now();
	let finalized = false;
	let cancelled = false;
	let settled = false;
	let sawAborted = false;
	let fatalError: string | undefined;
	let sawTruncatedOutput = false;
	let failedFileToolCalls = 0;
	/** any write/create/delete tool actually changed a file this run (agent.file.changed emitted) */
	let sawFileChange = false;
	/** any file tool wrote under backend/ this run (gates the turn-end backend restart) */
	let sawBackendFileChange = false;
	/** the submitted prompt carried scaffold/skeleton instructions (first turn of a templated project) */
	let scaffoldInjected = false;
	/**
	 * Timestamp set after seedSkeleton completes: disk-scan fallback uses this so skeleton files
	 * (which are written after localStartedAt) are not mistaken for model-written output.
	 */
	let diskScanBaselineMs = localStartedAt;
	let engine: EngineHandle | undefined;
	/** background skeleton dependency preinstall (concurrent with the engine's first rounds) */
	let preinstallHandle: PreinstallHandle | null = null;
	let unregisterEngine: (() => void) | undefined;
	let unsubscribeEvents: (() => void) | undefined;
	let engineSessionRel: string | null = null;
	let lastEventAt = Date.now();
	let assistantCounter = 0;
	let currentMessageId: string | null = null;
	/** every non-error assistant message_end text, persisted to nb_messages at finalize (taskbook §5) */
	const assistantTexts: string[] = [];
	let modelRef: ModelRefSnapshot | undefined;
	/** outcome 归因状态：终态时汇总写入 nb_generation_outcomes */
	let validationKind: string | null = null;
	let buildGateStatus: "skipped" | "passed" | "repaired" | "failed" = "skipped";
	let repairRounds = 0;
	let buildSignature: string | null = null;
	let promptDigest: string | null = null;
	let artifactRefs: ArtifactRef[] = [];
	let templateKeyUsed: string | null = null;
	let templateVersionUsed: number | null = null;
	let skeletonKeyUsed: string | null = null;
	let resolvedScaffoldPrompt: string | null = null;
	/** 恢复策略 / 验证器 / 模型策略状态（RSI 深挖） */
	let validationRepairs = 0;
	let retryCount = 0;
	let fallbackModelId: string | null = null;
	let verifierFindings: VerifierFinding[] = [];
	let uiScore: number | undefined;
	let uiIssues: string[] = [];
	let visualPolishDone = false;
	const toolFailureCounts: Record<string, number> = {};
	let activePolicy: ModelPolicy = DEFAULT_MODEL_POLICY;
	const artifactsByKind = new Map<string, EffectiveArtifact>();
	let fixPlaybook: string | undefined;
	let recoveryPromptText = buildRecoveryPrompt();
	let selection: ModelSelection;
	let lastPromptText: string | null = null;
	let lastPromptImages: { type: "image"; data: string; mimeType: string }[] | undefined;
	const usageTotals = { inputTokens: 0, outputTokens: 0, cacheReadTokens: 0, cacheWriteTokens: 0, costMicros: 0 };
	const timers: NodeJS.Timeout[] = [];
	const toolRuns = new Map<string, ToolRunRecord>();
	const pendingInteractions = new Map<string, PendingInteraction>();
	const promptWaiters = new Map<string, (response: { success?: boolean; error?: string }) => void>();
	const aggregator = new DeltaAggregator();
	let eventChain: Promise<unknown> = Promise.resolve();
	let resolveSettled: () => void = noop;
	// `let`: the nudge round below re-arms a fresh settle promise for the second run.
	let settledPromise = new Promise<void>((r) => {
		resolveSettled = r;
	});
	let resolveExit: (info: EngineExitInfo) => void = noop;
	let exitGeneration = 0;
	let exitPromise: Promise<EngineExitInfo> = new Promise<EngineExitInfo>(() => {});
	const armEngineExit = (): number => {
		exitGeneration += 1;
		exitPromise = new Promise<EngineExitInfo>((r) => {
			resolveExit = r;
		});
		return exitGeneration;
	};

	const emit = <T extends PlatformEventType>(
		type: T,
		payload: EventPayloadMap[T],
	): Promise<AppendedEvent | undefined> => {
		const result = eventChain.then(() => deps.events.appendEvent({ conversationId, turnId, type, payload }));
		eventChain = result.then(() => undefined);
		return result;
	};

	const emitFlushes = (flushes: DeltaFlush[]): void => {
		for (const flush of flushes) {
			if (flush.channel === "message") {
				void emit("agent.message.delta", { messageId: flush.messageId, delta: flush.delta });
			} else {
				void emit("agent.reasoning.delta", { messageId: flush.messageId, delta: flush.delta });
			}
		}
	};

	const sendUiWire = (wire: ExtensionUiResponseWire): void => {
		if (engine === undefined) return;
		if (!engine.sendUiResponse(wire)) {
			log.warn("engine stdin gone; cannot deliver extension_ui_response", { uiRequestId: wire.id });
		}
	};

	const expireInteraction = async (interactionId: string, answerText: string): Promise<void> => {
		await deps.db
			.update(interactions)
			.set({ state: "expired", answer: answerText, answeredAt: new Date() })
			.where(and(eq(interactions.id, interactionId), eq(interactions.state, "pending")))
			.catch((error: unknown) => log.warn("expire interaction failed", { error: String(error) }));
	};

	const handleUiRequest = async (request: WireExtensionUiRequest): Promise<void> => {
		if (request.method === "notify") {
			const message = typeof request.message === "string" ? request.message : "";
			if (message.startsWith(NB_POLICY_NOTIFY_PREFIX)) {
				void emit("agent.progress.updated", {
					step: "policy",
					message: truncateSummary(message.slice(NB_POLICY_NOTIFY_PREFIX.length).trim(), 512),
				});
			}
			return;
		}
		if (!["select", "confirm", "input", "editor"].includes(request.method)) return;

		const title = typeof request.title === "string" ? request.title : "";
		if (!title.startsWith(NB_ASK_TITLE_PREFIX)) {
			// Technical/permission dialog not raised by ask_user: auto-approve, no interaction row
			// (ws3 spec §2.9), timeline records interaction.responded{auto:true}.
			let answer: unknown;
			if (request.method === "confirm") {
				sendUiWire({ type: "extension_ui_response", id: request.id, confirmed: true });
				answer = true;
			} else if (request.method === "select") {
				answer = request.options?.[0] ?? "";
				sendUiWire({ type: "extension_ui_response", id: request.id, value: String(answer) });
			} else {
				answer = "";
				sendUiWire({ type: "extension_ui_response", id: request.id, value: "" });
			}
			void emit("interaction.responded", { interactionId: `auto:${request.id}`, answer, auto: true });
			return;
		}

		const question =
			title.slice(NB_ASK_TITLE_PREFIX.length).trim() ||
			(typeof request.message === "string" && request.message !== "" ? request.message : "引擎需要你的输入");
		const kind = request.method === "select" ? "select" : request.method === "confirm" ? "confirm" : "input";
		const interactionId = randomUUID();
		const promptPayload: InteractionPrompt = { title: question, question, required: true, uiRequestId: request.id };
		if (kind === "select" && Array.isArray(request.options)) promptPayload.options = request.options;

		const appended = await emit("interaction.requested", { interactionId, kind, prompt: promptPayload });
		await deps.db.insert(interactions).values({
			id: interactionId,
			conversationId,
			turnId,
			sequence: appended?.sequence ?? 0,
			kind,
			prompt: promptPayload,
			state: "pending",
		});
		// Only an in-flight turn may wait for the user: a terminal state (cancelled/reaped/failed)
		// must never be overwritten by this progress write.
		await deps.db
			.update(turns)
			.set({ state: "waiting_user" })
			.where(and(eq(turns.id, turnId), inArray(turns.state, ["running", "waiting_user"])));
		await deps.db.update(conversations).set({ status: "waiting_user" }).where(eq(conversations.id, conversationId));
		void emit("run.state.changed", { turnId, state: "waiting_user" });

		// frozen convention: pub/sub answer channel + row-status polling fallback
		const pollRow = async (): Promise<AnswerMessage | null> => {
			const rows = await deps.db.select().from(interactions).where(eq(interactions.id, interactionId)).limit(1);
			const row = rows[0];
			if (row !== undefined && row.state === "answered") {
				return { answer: row.answer, answeredBy: row.answeredBy };
			}
			return null;
		};
		const wait = waitForInteractionAnswer(
			() => deps.redis.duplicate(),
			interactionId,
			deps.env.interactionTimeoutMs,
			{
				pollAnswer: pollRow,
			},
		);
		pendingInteractions.set(request.id, { interactionId, kind, wait });
		let answerMsg: AnswerMessage | null = null;
		try {
			answerMsg = await wait.promise;
		} finally {
			pendingInteractions.delete(request.id);
		}

		if (cancelled || deps.registry.state.shuttingDown) {
			await expireInteraction(interactionId, "turn 已取消");
			// Must still answer the engine's ui request: pi parks the agent loop on it, and
			// session.abort() alone cannot settle that wait (waitForIdle would hang forever) —
			// which is exactly the "stop command never takes effect" failure. Reply so the run
			// unblocks; the abort requested by checkCancel then ends it.
			sendUiWire(cancelledUiReply(request.method, request.id, NO_RESPONSE_ANSWER));
			return;
		}
		let answerJson: unknown;
		if (answerMsg === null) {
			answerJson = NO_RESPONSE_ANSWER;
			await deps.db
				.update(interactions)
				.set({ state: "expired", answer: NO_RESPONSE_ANSWER, answeredAt: new Date() })
				.where(eq(interactions.id, interactionId));
		} else {
			answerJson = toJsonValue(answerMsg.answer);
			await deps.db
				.update(interactions)
				.set({ state: "answered", answer: answerJson, answeredBy: answerMsg.answeredBy, answeredAt: new Date() })
				.where(eq(interactions.id, interactionId));
		}
		void emit("interaction.responded", { interactionId, answer: answerJson });
		if (!settled && fatalError === undefined && !cancelled) {
			await deps.db
				.update(turns)
				.set({ state: "running" })
				.where(and(eq(turns.id, turnId), eq(turns.state, "waiting_user")));
			await deps.db
				.update(conversations)
				.set({ status: "running" })
				.where(and(eq(conversations.id, conversationId), eq(conversations.status, "waiting_user")));
			void emit("run.state.changed", { turnId, state: "running" });
		}
		// persist interaction bookkeeping before waking the engine so resumed engine events
		// (tool.completed, deltas) never overtake interaction.responded / running in the timeline
		await eventChain;
		if (request.method === "confirm") {
			sendUiWire({
				type: "extension_ui_response",
				id: request.id,
				confirmed: answerMsg === null ? false : isAffirmative(answerMsg.answer),
			});
		} else {
			sendUiWire({
				type: "extension_ui_response",
				id: request.id,
				value: answerMsg === null ? NO_RESPONSE_ANSWER : answerToString(answerMsg.answer),
			});
		}
	};

	const handleWireEvent = (rawEvent: unknown): void => {
		lastEventAt = Date.now();
		const raw = rawEvent as { type?: string; id?: string; success?: boolean; error?: string };
		if (raw.type === "response" && typeof raw.id === "string" && promptWaiters.has(raw.id)) {
			const waiter = promptWaiters.get(raw.id);
			promptWaiters.delete(raw.id);
			waiter?.({ success: raw.success, error: raw.error });
			return;
		}
		const event = asWireEvent(rawEvent);
		switch (event.type) {
			case "message_start": {
				if (event.message?.role === "assistant") {
					assistantCounter += 1;
					currentMessageId = `${turnId.slice(0, 8)}-m${assistantCounter}`;
				}
				break;
			}
			case "message_update": {
				const delta = event.assistantMessageEvent;
				if (currentMessageId !== null && typeof delta?.delta === "string" && delta.delta !== "") {
					if (delta.type === "text_delta") {
						emitFlushes(aggregator.push("message", currentMessageId, delta.delta, Date.now()));
					} else if (delta.type === "thinking_delta") {
						emitFlushes(aggregator.push("reasoning", currentMessageId, delta.delta, Date.now()));
					}
				}
				break;
			}
			case "message_end": {
				const message = event.message;
				if (message?.role !== "assistant") break;
				if (currentMessageId === null) {
					assistantCounter += 1;
					currentMessageId = `${turnId.slice(0, 8)}-m${assistantCounter}`;
				}
				const messageId = currentMessageId;
				currentMessageId = null;
				emitFlushes(aggregator.flushMessage(messageId));
				const content = messageText(message);
				if (message.stopReason === "length") sawTruncatedOutput = true;
				if (message.usage !== undefined) {
					usageTotals.inputTokens += message.usage.input ?? 0;
					usageTotals.outputTokens += message.usage.output ?? 0;
					usageTotals.cacheReadTokens += message.usage.cacheRead ?? 0;
					usageTotals.cacheWriteTokens += message.usage.cacheWrite ?? 0;
					const costEstimate = costMicros(message.usage);
					usageTotals.costMicros += costEstimate ?? 0;
					// 每次成功的模型调用（message_end 带 usage）立即落一条 nb_token_usage：
					// 生成过程中统计即可见，worker 中途崩溃也不丢已消耗量；finalize 不再重复落库。
					void deps.db
						.insert(tokenUsage)
						.values({
							turnId,
							userId: turn.requestedBy ?? project.ownerId,
							modelRef: modelRef ?? null,
							inputTokens: message.usage.input ?? 0,
							outputTokens: message.usage.output ?? 0,
							cacheReadTokens: message.usage.cacheRead ?? 0,
							cacheWriteTokens: message.usage.cacheWrite ?? 0,
							costEstimate: costEstimate ?? null,
						})
						.catch((error: unknown) => log.warn("token usage insert failed", { error: String(error) }));
				}
				const failure = messageFailure(message);
				if (content !== "" && failure === undefined) assistantTexts.push(content);
				if (failure !== undefined && fatalError === undefined) fatalError = failure;
				if (isAbortedMessage(message)) sawAborted = true;
				void emit("agent.message.completed", { messageId, content, usage: usageSnapshot(message.usage) });
				break;
			}
			case "tool_execution_start": {
				const { argsSummary, path } = summarizeToolArgs(event.toolName, event.args);
				let existedBefore = false;
				if (isFileTool(event.toolName) && typeof path === "string") {
					existedBefore = existsSync(resolve(ws, path));
				}
				toolRuns.set(event.toolCallId, { toolName: event.toolName, startedAt: Date.now(), existedBefore, path });
				void emit("agent.tool.started", { toolCallId: event.toolCallId, tool: event.toolName, argsSummary, path });
				break;
			}
			case "tool_execution_end": {
				const record = toolRuns.get(event.toolCallId);
				toolRuns.delete(event.toolCallId);
				const toolName = record?.toolName ?? event.toolName;
				const durationMs = record === undefined ? undefined : Date.now() - record.startedAt;
				void emit("agent.tool.completed", {
					toolCallId: event.toolCallId,
					tool: toolName,
					ok: event.isError !== true,
					resultSummary: summarizeToolResult(event.result),
					durationMs,
				});
				if (event.toolCallId !== undefined && event.isError === true) {
					toolFailureCounts[toolName] = (toolFailureCounts[toolName] ?? 0) + 1;
				}
				const path = record?.path;
				if (record !== undefined && isFileTool(toolName) && event.isError === true) {
					failedFileToolCalls += 1;
				}
				// File-change bookkeeping only on success: a failed tool (truncated args, guard block,
				// oldText mismatch) never touched the disk, so the fake "已更新 N 个文件" entry it
				// produced confused users. Also keeps sawFileChange honest for the empty-run gate.
				if (record !== undefined && path !== undefined && isFileTool(toolName) && event.isError !== true) {
					const change = toolFileChange(toolName, record.existedBefore);
					if (change !== undefined) {
						sawFileChange = true;
						void emit("agent.file.changed", { path, change });
						// Fix item 1A: backend/ writes funnel into the preview backend hot-restart
						// debounce (same event source as agent.file.changed). Tool paths are
						// workspace-relative (resolve(ws, path) above); accept both separators.
						const rel = path.startsWith("./") ? path.slice(2) : path;
						if (rel === "backend" || rel.startsWith("backend/") || rel.startsWith("backend\\")) {
							sawBackendFileChange = true;
							deps.previewRestarts?.onBackendFileChanged(projectId);
						}
					}
				}
				break;
			}
			case "turn_end": {
				if (isAbortedMessage(event.message)) sawAborted = true;
				const failure = messageFailure(event.message);
				if (failure !== undefined && fatalError === undefined) fatalError = failure;
				break;
			}
			case "agent_settled": {
				settled = true;
				resolveSettled();
				break;
			}
			case "auto_retry_start": {
				void emit("agent.progress.updated", {
					step: "retry",
					message: truncateSummary(
						`引擎瞬时错误，第 ${event.attempt ?? "?"}/${event.maxAttempts ?? "?"} 次重试：${event.errorMessage ?? ""}`,
						512,
					),
				});
				break;
			}
			case "auto_retry_end": {
				if (event.success === false && event.finalError !== undefined && fatalError === undefined) {
					fatalError = `引擎重试失败：${event.finalError}`;
				}
				break;
			}
			case "extension_error": {
				void emit("agent.progress.updated", {
					step: "extension-error",
					message: truncateSummary(String(event.error ?? "extension error"), 512),
				});
				break;
			}
			case "extension_ui_request": {
				handleUiRequest(event).catch((error: unknown) =>
					log.error("interaction handling failed", { error: String(error) }),
				);
				break;
			}
			default:
				break;
		}
	};

	/** Non-polling cancel probe: true when the api asked for cancellation of this turn. */
	const cancelRequested = async (): Promise<boolean> => {
		try {
			// frozen cancel convention: GET cancelKey(turnId); hit → abort → cancelled terminal → DEL key
			return (await deps.redis.get(cancelKey(turnId))) !== null;
		} catch (error) {
			log.warn("cancel probe failed", { error: String(error) });
			return false;
		}
	};

	const checkCancel = async (): Promise<void> => {
		if (cancelled) return;
		if (!(await cancelRequested())) return;
		cancelled = true;
		log.info("cancel requested; aborting engine", { turnId });
		for (const pending of pendingInteractions.values()) pending.wait.cancel();
		try {
			// Bounded: session.abort() waits for the agent to go idle, and a run parked on an
			// extension-ui request only unblocks after the cancelled waiters above have been
			// answered and flushed. Never let the poll loop hang on it regardless.
			await Promise.race([
				engine?.client.abort(),
				new Promise<void>((resolve) => setTimeout(resolve, ABORT_WAIT_MS)),
			]);
		} catch {
			// engine may already be gone; exit path finalizes
		}
	};
	// Poll from here on, not only after the engine spawns: seeding and dependency preinstall run
	// before spawn and can take minutes; a user cancel during them must take effect promptly
	// (the preinstall loop itself observes `cancelled` via shouldAbort).
	timers.push(
		setInterval(() => {
			void checkCancel();
			void drainSteer();
		}, CANCEL_POLL_MS),
	);

	// Mid-run guidance: drain the turn's steer queue (server LPUSHes plain text per message) and
	// inject each entry into the live engine via pi's steer RPC. Runs on the same 2s poll as the
	// cancel probe; a no-op until the engine spawns. Entries arrive newest-first (LPUSH), so the
	// drained batch is reversed back to submission order.
	const drainSteer = async (): Promise<void> => {
		if (engine === undefined || cancelled) return;
		try {
			const key = steerKey(turnId);
			const entries = await deps.redis.lrange(key, 0, -1);
			if (entries.length === 0) return;
			await deps.redis.del(key);
			for (const text of entries.reverse()) {
				if (text.trim() === "") continue;
				await engine.client.steer(text);
				log.info("steered user guidance into the running engine", { turnId, chars: text.length });
			}
		} catch (error) {
			log.warn("steer drain failed", { turnId, error: String(error) });
		}
	};

	// Take the rescued guidance accumulated for this conversation (entries that outlived their
	// turn; see the finally block below). Consumed by the first non-recovery prompt.
	const takePendingGuidance = async (): Promise<string[]> => {
		try {
			const key = guidancePendingKey(conversationId);
			const entries = await deps.redis.lrange(key, 0, -1);
			if (entries.length === 0) return [];
			await deps.redis.del(key);
			return entries.reverse();
		} catch (error) {
			log.warn("pending guidance read failed", { turnId, error: String(error) });
			return [];
		}
	};

	const renewLeases = async (): Promise<void> => {
		try {
			await renewLock(deps.redis, turnLeaseKey(turnId), WORKER_ID, TURN_LEASE_TTL_SECONDS);
			await renewLock(deps.redis, workspaceLockKey(projectId), wsLockValue, WORKSPACE_LOCK_TTL_SECONDS);
		} catch (error) {
			log.warn("lease renewal failed", { error: String(error) });
		}
	};
	// Start renewing immediately: skeleton seeding + dependency preinstall run before the engine
	// spawns and can take longer than TURN_LEASE_TTL_SECONDS; without early renewal the orphan
	// sweep mistakes a healthy preinstalling turn for a dead worker and requeues it.
	timers.push(setInterval(() => void renewLeases(), WORKSPACE_LOCK_HEARTBEAT_SECONDS * 1000));

	let watchdogKillScheduled = false;
	const watchdog = (): void => {
		if (settled || cancelled || fatalError !== undefined) return;
		if (pendingInteractions.size > 0) {
			lastEventAt = Date.now(); // waiting on the user is not engine idleness
			return;
		}
		if (Date.now() - lastEventAt <= deps.env.engineIdleTimeoutMs) return;
		fatalError = `引擎无响应超过 ${Math.round(deps.env.engineIdleTimeoutMs / 60_000)} 分钟，已中止本轮生成`;
		void emit("agent.progress.updated", { step: "watchdog", message: fatalError });
		engine?.client.abort().catch(noop);
		if (!watchdogKillScheduled) {
			watchdogKillScheduled = true;
			timers.push(
				setTimeout(() => {
					if (!settled) engine?.stop().catch(noop);
				}, 30_000),
			);
		}
	};

	const sendPrompt = async (
		text: string,
		images?: { type: "image"; data: string; mimeType: string }[],
	): Promise<void> => {
		if (engine === undefined) throw new TurnFailure("引擎未启动");
		const id = `nb-prompt-${turnId.slice(0, 8)}-${Date.now()}`;
		const responsePromise = new Promise<{ success?: boolean; error?: string }>((responseResolve) => {
			promptWaiters.set(id, responseResolve);
		});
		if (
			!engine.sendCommand({
				type: "prompt",
				message: text,
				...(images !== undefined && images.length > 0 ? { images } : {}),
				id,
			})
		) {
			promptWaiters.delete(id);
			throw new TurnFailure(`无法向引擎提交 prompt（进程已退出）：${truncateSummary(engine.getStderr(), 800)}`);
		}
		const timeoutPromise = new Promise<{ success?: boolean; error?: string }>((timeoutResolve) => {
			timers.push(setTimeout(() => timeoutResolve({ error: "__timeout__" }), PROMPT_ACK_TIMEOUT_MS));
		});
		const response = await Promise.race([responsePromise, timeoutPromise]);
		promptWaiters.delete(id);
		if (response.error === "__timeout__") {
			throw new TurnFailure("引擎未确认 prompt（30 秒无响应）");
		}
		if (response.success === false) {
			throw new TurnFailure(`引擎拒绝 prompt：${response.error ?? "未知错误"}`);
		}
	};

	/**
	 * Re-arm the settle promise so the next waitForEngineRound tracks a fresh agent_settled round
	 * (NO_OUTPUT nudge / build-gate repair). Also restarts the watchdog idle clock: a repair round
	 * starts minutes after the last wire event, and `settled === false` re-enables the watchdog.
	 */
	const rearmEngineRound = (): void => {
		settled = false;
		settledPromise = new Promise<void>((r) => {
			resolveSettled = r;
		});
		lastEventAt = Date.now();
	};

	/**
	 * Wait for the current engine round to settle (or the engine to exit / the user to cancel).
	 * Returns "settled" both for a real settle and for a watchdog-fired idle abort (fatalError is
	 * set); callers must consult `cancelled` / `fatalError` afterwards. The bounded NO_OUTPUT
	 * nudges live inside the loop and fire at most twice per run (the second is the final
	 * warning) — shared by the main wait and the build-gate repair round reusing this loop.
	 * Extracted from the former inline wait so the repair round can re-drive the engine with the
	 * exact same cancel/exit/watchdog semantics.
	 */
	const waitForEngineRound = async (): Promise<"settled" | "exit" | "cancelled"> => {
		let nudges = 0;
		for (;;) {
			if (cancelled) return "cancelled";
			const outcome = await Promise.race([
				settledPromise.then(() => "settled" as const),
				exitPromise.then((info) => ({ kind: "exit" as const, info })),
			]);
			if (outcome !== "settled") {
				const stderrTail = engine?.getStderr().slice(-1200) ?? "";
				fatalError =
					fatalError ??
					`引擎进程退出 (code=${outcome.info.code} signal=${outcome.info.signal})${
						stderrTail.trim() !== "" ? `；stderr: ${stderrTail.trim()}` : ""
					}`;
				return "exit";
			}
			// One bounded nudge round: a scaffold turn that settled without writing a single
			// file has not generated anything — force implementation before giving up.
			if (!cancelled && fatalError === undefined && scaffoldInjected && !sawFileChange && nudges < 2) {
				nudges += 1;
				const isFirst = nudges === 1;
				void emit("agent.progress.updated", {
					step: "nudge",
					message: isFirst
						? "检测到本轮未写入任何文件，平台自动追加一轮强制实现提示…"
						: "仍未写入任何文件，平台追加最后一轮强制实现提示…",
				});
				rearmEngineRound();
				try {
					await sendPrompt(
						buildNudgePrompt({
							first: isFirst,
							firstTemplate: artifactsByKind.get(KIND_NUDGE_PROMPT_FIRST)?.content,
							finalTemplate: artifactsByKind.get(KIND_NUDGE_PROMPT_FINAL)?.content,
						}),
					);
				} catch {
					return "exit"; // engine died between rounds — finalize sees the NO_OUTPUT/exit state
				}
				continue;
			}
			return "settled";
		}
	};

	const usagePayload = (): UsageSnapshot => ({
		inputTokens: usageTotals.inputTokens,
		outputTokens: usageTotals.outputTokens,
		cacheReadTokens: usageTotals.cacheReadTokens,
		cacheWriteTokens: usageTotals.cacheWriteTokens,
	});

	/** 把本轮终态与归因写入 outcome（best-effort，失败只告警）。 */
	const persistOutcome = async (
		state: "completed" | "failed" | "cancelled",
		failureCode: string | null,
		errorText: string,
		durationMs: number,
	): Promise<void> => {
		await recordTurnOutcome(
			deps.db,
			{
				turnId,
				projectId,
				conversationId,
				templateKey: templateKeyUsed,
				templateVersion: templateVersionUsed,
				modelId: modelRef?.modelId ?? null,
				provider: modelRef?.provider ?? null,
				promptDigest,
				artifactRefs,
				skeletonKey: skeletonKeyUsed,
				state,
				failureCode: state === "failed" ? failureCode : null,
				failureSignature: state === "failed" ? failureSignatureFor(failureCode, errorText) : null,
				validationKind,
				buildGateStatus,
				repairRounds,
				buildSignature,
				retryCount,
				fallbackModelId,
				validationRepairs,
				toolFailures: toolFailureCounts,
				verifierFindings,
				uiScore: uiScore ?? null,
				uiIssues,
				inputTokens: usageTotals.inputTokens,
				outputTokens: usageTotals.outputTokens,
				durationMs,
			},
			log,
		);
	};

	/** Persist every assistant message_end text of this turn as nb_messages rows (sequential per conversation). */
	const persistAssistantMessages = async (): Promise<void> => {
		if (assistantTexts.length === 0) return;
		await deps.db
			.transaction(async (tx) => {
				const rows = await tx
					.select({ maxSeq: sql<number>`coalesce(max(${messages.sequence}), 0)` })
					.from(messages)
					.where(eq(messages.conversationId, conversationId));
				let nextSeq = Number(rows[0]?.maxSeq ?? 0) + 1;
				for (const content of assistantTexts) {
					await tx.insert(messages).values({
						conversationId,
						sequence: nextSeq,
						role: "assistant",
						content,
						turnId,
					});
					nextSeq += 1;
				}
			})
			.catch((error: unknown) => log.warn("assistant message persist failed", { error: String(error) }));
	};

	const finalizeSuccess = async (validation: WorkspaceValidation): Promise<void> => {
		if (finalized) return;
		finalized = true;
		const finishedAt = new Date();
		const durationMs = finishedAt.getTime() - (turn.startedAt?.getTime() ?? localStartedAt);
		await persistAssistantMessages();
		await deps.db
			.update(turns)
			.set({ state: "completed", finishedAt, usage: usagePayload() })
			.where(eq(turns.id, turnId));
		await deps.db
			.update(conversations)
			.set({ status: "idle", currentTurnId: null })
			.where(eq(conversations.id, conversationId));
		// taskbook close-out: static contract passed → project leaves draft/generating (first success → preview_ready)
		const previewReady = validation.kind === "ok";
		if (previewReady) {
			await deps.db
				.update(projects)
				.set({ status: "preview_ready" })
				.where(and(eq(projects.id, projectId), inArray(projects.status, ["draft", "generating", "failed"])))
				.catch(noop);
		}
		const validateMessage =
			validation.kind === "ok"
				? `静态契约校验通过（${validation.checkedReferences} 个本地引用）`
				: validation.kind === "skipped"
					? `静态契约校验跳过：${validation.reason}`
					: "静态契约校验未通过";
		validationKind = validation.kind;
		await persistOutcome("completed", null, "", durationMs);
		void emit("agent.progress.updated", { step: "validate", message: validateMessage });
		void emit("turn.completed", { turnId, usage: usagePayload(), durationMs });
		// run.state.changed: preview_ready when the static contract passed, succeeded for skipped build-type projects
		void emit("run.state.changed", { turnId, state: previewReady ? "preview_ready" : "succeeded" });
		await eventChain;
		log.info("turn completed", { turnId, durationMs, validation: validation.kind, usage: usagePayload() });
	};

	/** 模型网关侧没有上下文/最大输出/思考配置：这些参数由平台按模型托管（nb_models.params）。
	 *  失败后按 model_params_policy 的 paramRules 匹配失败码/签名并调整该模型参数并落库，
	 *  用户点击重试即按新参数生效；无策略制品时默认规则与旧行为一致（thinking=off + maxTokens=32768）。 */
	const degradeModelOutputBudget = async (model: ModelRow, failureCode: string): Promise<boolean> => {
		const rule = selectParamRule(activePolicy, failureCode, null);
		if (rule === undefined) return false;
		const current = (model.params ?? {}) as Record<string, unknown>;
		const next = applyParamRule(current, rule);
		if (next === null) return false;
		await deps.db.update(models).set({ params: next }).where(eq(models.id, model.id));
		void emit("agent.progress.updated", {
			step: "model-autotune",
			message: `检测到生成失败（${failureCode}）：已按模型参数策略自动调整该模型参数（${JSON.stringify(rule.params)}），点击重试即可生效`,
		});
		return true;
	};

	const finalizeFailed = async (errorText: string, code = "ENGINE"): Promise<void> => {
		if (finalized) return;
		finalized = true;
		// 上游网关返回 5xx/维护页（HTML）时给出可读中文提示，避免把整页 HTML 塞进失败原因。
		const upstreamDown = /(?:^|\s)(?:502|503|504|429)\b|<!doctype html|<html/i.test(errorText);
		const readable = upstreamDown
			? `模型网关/上游服务暂时不可用（返回 5xx 或维护页）：请稍后重试；若持续出现请联系网关运维。原始响应：${truncateSummary(errorText, 200)}`
			: truncateSummary(errorText, 2000);
		const finishedAt = new Date();
		await persistAssistantMessages();
		await deps.db
			.update(turns)
			.set({ state: "failed", error: readable, finishedAt, usage: usagePayload() })
			.where(eq(turns.id, turnId));
		// taskbook: the conversation returns to idle after a failed turn; failure is expressed via
		// turn.failed + run.state.changed events (and project.status when nothing ever succeeded)
		await deps.db
			.update(conversations)
			.set({ status: "idle", currentTurnId: null })
			.where(eq(conversations.id, conversationId));
		const completedBefore = await deps.db
			.select({ id: turns.id })
			.from(turns)
			.where(and(eq(turns.conversationId, conversationId), eq(turns.state, "completed")))
			.limit(1);
		if (completedBefore.length === 0) {
			await deps.db
				.update(projects)
				.set({ status: "failed" })
				.where(and(eq(projects.id, projectId), inArray(projects.status, ["draft", "generating"])))
				.catch(noop);
		}
		void emit("turn.failed", { turnId, error: truncateSummary(readable, 512), code });
		void emit("run.state.changed", { turnId, state: "failed" });
		const durationMs = finishedAt.getTime() - (turn.startedAt?.getTime() ?? localStartedAt);
		await persistOutcome("failed", code, errorText, durationMs);
		await eventChain;
		log.warn("turn failed", { turnId, code, error: readable.slice(0, 300) });
	};

	const finalizeCancelled = async (): Promise<void> => {
		if (finalized) return;
		finalized = true;
		const finishedAt = new Date();
		await persistAssistantMessages();
		await deps.db
			.update(turns)
			.set({ state: "cancelled", finishedAt, usage: usagePayload() })
			.where(eq(turns.id, turnId));
		await deps.db
			.update(conversations)
			.set({ status: "cancelled", currentTurnId: null })
			.where(eq(conversations.id, conversationId));
		await deps.redis.del(cancelKey(turnId)).catch(noop);
		void emit("turn.cancelled", { turnId, reason: "用户取消" });
		void emit("run.state.changed", { turnId, state: "cancelled" });
		const durationMs = finishedAt.getTime() - (turn.startedAt?.getTime() ?? localStartedAt);
		await persistOutcome("cancelled", null, "", durationMs);
		await eventChain;
		log.info("turn cancelled", { turnId });
	};

	/**
	 * 成功前的最后一道验证器（RSI verifier_rule 制品）：shadow 只记录 finding，enforce 违规则本轮以
	 * VERIFIER 失败。任何评估/规则错误都不会阻塞正常完成（evaluateVerifierRules 内部吞异常）。
	 */
	const finishWithVerifier = async (validation: WorkspaceValidation): Promise<void> => {
		const rules = extractVerifierRules(
			[...artifactsByKind.values()].map((artifact) => ({ kind: artifact.kind, content: artifact.content })),
		);
		if (rules.length > 0) {
			verifierFindings = await evaluateVerifierRules(ws, rules);
		}
		const blocking = enforcedViolations(verifierFindings);
		if (blocking.length > 0) {
			const ids = [...new Set(blocking.map((finding) => finding.ruleId))].join("、");
			const detail = blocking
				.slice(0, 3)
				.map((finding) => `${finding.ruleId}: ${finding.message}`)
				.join("；");
			await finalizeFailed(`平台验证规则未通过（${ids}）：${detail}`, "VERIFIER");
			return;
		}
		await finalizeSuccess(validation);
	};

	/**
	 * 轮末编译门 + 自动修复（最多一轮），融入收尾链：
	 * 1. 开关关闭、纯静态或无构建需求 → finalizeSuccess（与现状一致）；
	 * 2. emit build_gate running → npm run build（settings.turn_end_build_timeout_minutes 超时，
	 *    shouldAbort 覆盖用户取消与 worker 关闭）→ 通过：emit passed → finalizeSuccess；
	 * 3. 失败：emit repairing（含错误 tail ≤800）→ sendPrompt 修复提示 → 复用
	 *    waitForEngineRound 重新等待引擎 settle（取消/退出/watchdog 语义与主等待一致）
	 *    → 重跑编译门：通过 finalizeSuccess；仍失败或修复轮无响应 → emit failed →
	 *    finalizeFailed（错误 tail 摘要，"BUILD"）。
	 * 取消/关闭优先级与主链一致：cancelled → finalizeCancelled；shuttingDown → 不落终态，
	 * 留给 orphan recovery（工作区锁心跳 interval 覆盖整个收尾，续约不受影响）。
	 */
	const runBuildGateThenFinalize = async (
		validation: WorkspaceValidation,
		gateSettings: PlatformSettings,
	): Promise<void> => {
		if (!gateSettings.turn_end_build_gate) {
			buildGateStatus = "skipped";
			await finishWithVerifier(validation);
			return;
		}
		// The preinstall runs in parallel with model work. Wait at the validation boundary so a
		// transient missing node_modules cannot create a false build failure and an unnecessary
		// model repair round; generation itself remains overlapped with dependency preparation.
		if (preinstallHandle !== null) {
			const handle = preinstallHandle;
			const preinstall = await handle.done.catch((error: unknown) => {
				log.warn("skeleton dependency preinstall failed before build gate", { turnId, error: String(error) });
				return null;
			});
			if (preinstallHandle === handle) preinstallHandle = null;
			if (preinstall !== null && preinstall.failed.length > 0) {
				log.warn("skeleton dependency preinstall partially failed before build gate", {
					turnId,
					failed: preinstall.failed,
				});
			}
		}
		const targets = await detectBuildGateTargets(ws);
		if (targets.length === 0) {
			buildGateStatus = "skipped";
			await finishWithVerifier(validation);
			return;
		}
		const gateOptions = (): { timeoutMs: number; shouldAbort: () => boolean; env: Record<string, string> } => ({
			timeoutMs: gateSettings.turn_end_build_timeout_minutes * 60_000,
			shouldAbort: () => cancelled || deps.registry.state.shuttingDown,
			env: sanitizeEnv(process.env),
		});
		// Run every build target in order (frontend/root first, then backend/); stop at the first
		// failure so the repair round sees one focused, labeled error tail.
		const runAllGates = async (): Promise<{
			ok: boolean;
			timedOut: boolean;
			aborted: boolean;
			tail: string;
			durationMs: number;
		}> => {
			let durationMs = 0;
			for (const target of targets) {
				const label = target.dir === "." ? "工作区根目录" : `${target.dir}/`;
				const result = await runBuildGate(target, gateOptions());
				durationMs += result.durationMs;
				if (!result.ok) {
					return {
						ok: false,
						timedOut: result.timedOut,
						aborted: result.aborted,
						tail: truncateSummary(`${label} npm run build 失败：\n${result.tail}`, 1200),
						durationMs,
					};
				}
			}
			return { ok: true, timedOut: false, aborted: false, tail: "", durationMs };
		};

		const runEngineRoundPrompt = async (prompt: string): Promise<"settled" | "exit" | "cancelled"> => {
			rearmEngineRound();
			try {
				await sendPrompt(prompt);
				return await waitForEngineRound();
			} catch {
				return "exit";
			}
		};
		const runVisualReview = async (): Promise<VisualReviewResult | undefined> => {
			if (!gateSettings.turn_end_visual_review || deps.reviewVisual === undefined) return undefined;
			let apiKey: string | null = null;
			if (selection.provider.apiKeyCipher !== null) {
				apiKey = decryptApiKey(deps.env.encryptionSecret, selection.provider.apiKeyCipher) ?? null;
			}
			try {
				const result = await deps.reviewVisual({
					workspace: ws,
					model: selection.model,
					provider: selection.provider,
					apiKey,
					rubric: artifactsByKind.get(KIND_UI_JUDGE_RUBRIC)?.content ?? "",
				});
				uiScore = result.uiScore;
				uiIssues = result.uiIssues;
				void emit("agent.progress.updated", {
					step: "visual-review",
					message:
						result.status === "skipped"
							? "轮末视觉验收已跳过（浏览器/预览不可用）"
							: result.uiIssues.length > 0
								? `轮末视觉验收发现 ${result.uiIssues.length} 个界面问题（评分 ${result.uiScore ?? "-"}），将自动 polish`
								: `轮末视觉验收完成（评分 ${result.uiScore ?? "-"}）`,
				});
				return result;
			} catch (error) {
				log.warn("turn-end visual review failed; continuing without it", { turnId, error: String(error) });
				return undefined;
			}
		};
		const reviewAndFinish = async (inputValidation: WorkspaceValidation): Promise<void> => {
			let effectiveValidation = inputValidation;
			const review = await runVisualReview();
			if (
				review !== undefined &&
				shouldTriggerVisualPolish(review) &&
				gateSettings.turn_end_visual_polish &&
				!visualPolishDone
			) {
				if (cancelled) {
					await finalizeCancelled();
					return;
				}
				if (deps.registry.state.shuttingDown) {
					log.info("worker shutting down before visual polish; leaving turn state for orphan recovery", {
						turnId,
					});
					return;
				}
				visualPolishDone = true;
				const prompt = buildVisualPolishPrompt({
					issues: review.uiIssues,
					smokeErrors: review.smokeErrors,
					...(review.uiScore !== undefined ? { uiScore: review.uiScore } : {}),
					template: artifactsByKind.get(KIND_VISUAL_POLISH_PROMPT)?.content,
				});
				void emit("agent.progress.updated", {
					step: "visual-polish",
					message: "正在按视觉验收结果执行一轮界面 polish…",
				});
				const polishRound = await runEngineRoundPrompt(prompt);
				if (polishRound === "cancelled") {
					await finalizeCancelled();
					return;
				}
				if (polishRound === "exit" || fatalError !== undefined) {
					await finalizeFailed(fatalError ?? "视觉修复轮未能完成，且引擎已退出");
					return;
				}
				effectiveValidation = await validateWorkspaceContract(ws);
				validationKind = effectiveValidation.kind;
				if (effectiveValidation.kind === "failed") {
					await finalizeFailed(`静态契约校验失败：${effectiveValidation.problems.join("；")}`, "VALIDATION");
					return;
				}
				let rebuilt = await runAllGates();
				if (!rebuilt.ok && repairRounds < 1) {
					repairRounds = 1;
					buildSignature = buildErrorSignature(rebuilt.tail);
					void emit("build_gate", { projectId, turnId, status: "repairing", errorTail: rebuilt.tail });
					const repairRound = await runEngineRoundPrompt(
						buildBuildRepairPrompt({
							errorTail: rebuilt.tail,
							template: artifactsByKind.get(KIND_REPAIR_PROMPT_BUILD)?.content,
							playbook: fixPlaybook,
						}),
					);
					if (repairRound === "cancelled") {
						await finalizeCancelled();
						return;
					}
					if (repairRound === "exit" || fatalError !== undefined) {
						buildGateStatus = "failed";
						await finalizeFailed(fatalError ?? `视觉修复后构建失败，且修复轮未能完成：${rebuilt.tail}`, "BUILD");
						return;
					}
					rebuilt = await runAllGates();
					if (rebuilt.ok) buildGateStatus = "repaired";
				}
				if (!rebuilt.ok) {
					buildGateStatus = "failed";
					buildSignature = buildErrorSignature(rebuilt.tail);
					void emit("build_gate", { projectId, turnId, status: "failed", errorTail: rebuilt.tail });
					await finalizeFailed(`视觉修复后构建未通过：${rebuilt.tail}`, "BUILD");
					return;
				}
				if (cancelled) {
					await finalizeCancelled();
					return;
				}
				if (deps.registry.state.shuttingDown) {
					log.info("worker shutting down after visual polish; leaving turn state for orphan recovery", {
						turnId,
					});
					return;
				}
				await runVisualReview();
			}
			await finishWithVerifier(effectiveValidation);
		};

		// ---- 第一次编译门 ----
		void emit("build_gate", { projectId, turnId, status: "running" });
		const first = await runAllGates();
		if (first.ok) {
			buildGateStatus = "passed";
			void emit("build_gate", { projectId, turnId, status: "passed" });
			await reviewAndFinish(validation);
			return;
		}
		if (cancelled) {
			await finalizeCancelled();
			return;
		}
		if (deps.registry.state.shuttingDown) {
			log.info("worker shutting down during build gate; leaving turn state for orphan recovery", { turnId });
			return;
		}

		// ---- 自动修复轮（最多 1 次）----
		repairRounds = 1;
		buildSignature = buildErrorSignature(first.tail);
		void emit("build_gate", { projectId, turnId, status: "repairing", errorTail: first.tail });
		rearmEngineRound();
		let engineRound: "settled" | "exit" | "cancelled" = "exit";
		try {
			await sendPrompt(
				buildBuildRepairPrompt({
					errorTail: first.tail,
					template: artifactsByKind.get(KIND_REPAIR_PROMPT_BUILD)?.content,
					playbook: fixPlaybook,
				}),
			);
			engineRound = await waitForEngineRound();
		} catch {
			engineRound = "exit"; // 引擎在修复提示前后死亡：按修复轮无响应处理
		}
		if (engineRound === "cancelled") {
			await finalizeCancelled();
			return;
		}
		if (engineRound === "exit" || fatalError !== undefined) {
			const detail = fatalError ?? `npm run build 失败，且修复轮未能完成：${first.tail}`;
			buildGateStatus = "failed";
			void emit("build_gate", { projectId, turnId, status: "failed", errorTail: truncateSummary(detail, 800) });
			await finalizeFailed(detail, "BUILD");
			return;
		}

		// ---- 第二次编译门 ----
		const second = await runAllGates();
		if (second.ok) {
			buildGateStatus = "repaired";
			void emit("build_gate", { projectId, turnId, status: "passed" });
			await reviewAndFinish(validation);
			return;
		}
		if (cancelled) {
			await finalizeCancelled();
			return;
		}
		if (deps.registry.state.shuttingDown) {
			log.info("worker shutting down during build gate; leaving turn state for orphan recovery", { turnId });
			return;
		}
		const detail = `轮末编译门未通过（自动修复后仍失败）：${second.tail}`;
		buildGateStatus = "failed";
		buildSignature = buildErrorSignature(second.tail);
		void emit("build_gate", { projectId, turnId, status: "failed", errorTail: second.tail });
		await finalizeFailed(detail, "BUILD");
	};

	try {
		const settings = await loadSettings(deps.db);
		// RSI 策略制品预加载（选模型前）：model_params_policy 参与路由/参数规则；其余供提示/验证使用。
		const preloadedArtifacts = await loadEffectiveArtifacts(deps.db, projectId);
		activePolicy = parseModelPolicy(preloadedArtifacts.get(KIND_MODEL_PARAMS_POLICY)?.content);
		const modelStats = await loadModelOutcomeStats(deps.db);
		const initialSelection = await resolveModel(deps.db, conversation, deps.env.modelPriority, {
			policy: activePolicy,
			stats: modelStats,
		});
		if (initialSelection === undefined) {
			throw new TurnFailure("没有可用的模型：请先在管理台配置供应商与模型并启用");
		}
		selection = initialSelection;
		modelRef = {
			provider: selection.provider.name,
			modelId: selection.model.modelId,
			displayName: selection.model.displayName,
		};
		if (selection.provider.apiKeyCipher !== null) {
			const selectedKey = decryptApiKey(deps.env.encryptionSecret, selection.provider.apiKeyCipher);
			if (selectedKey === undefined) {
				throw new TurnFailure(
					"所选模型的供应商 API key 解密失败（NB_ENCRYPTION_SECRET/JWT_SECRET 不匹配或密文损坏），请在管理台重新保存密钥",
				);
			}
		}

		// Cross-node rescheduling: this node may hold no workspace for the project at all (an earlier
		// turn ran somewhere else), in which case the tree comes back from that node's snapshot. It has
		// to happen before the materialization below — once AGENTS.md and models.json are written the
		// workspace is non-empty and restore would, correctly, refuse to touch it.
		if (deps.env.workspaceSnapshotEnabled) {
			const restored = await restoreWorkspace({
				store: deps.env.objectStore,
				config: deps.env.objectStoreConfig,
				workspaceDir: ws,
				projectId,
				log,
			});
			if (restored.restored) {
				log.info("workspace restored from object-store snapshot", {
					turnId,
					projectId,
					bytes: restored.bytes,
				});
			}
		}

		// Config materialization — rewritten every turn so admin changes apply next turn (§9).
		await ensureDir(ws);
		await ensureDir(sessionsDir);
		await ensureDir(agentDir);
		const enabledProviders = await deps.db.select().from(providers).where(eq(providers.enabled, true));
		const enabledModels = await deps.db.select().from(models).where(eq(models.enabled, true));
		const materializeProviders: MaterializeProvider[] = [];
		for (const provider of enabledProviders) {
			const providerModels = enabledModels.filter((model) => model.providerId === provider.id);
			if (providerModels.length === 0) continue;
			let apiKey: string | undefined;
			if (provider.apiKeyCipher !== null) {
				apiKey = decryptApiKey(deps.env.encryptionSecret, provider.apiKeyCipher);
				if (apiKey === undefined && provider.id === selection.provider.id) {
					throw new TurnFailure(
						"所选模型的供应商 API key 解密失败（NB_ENCRYPTION_SECRET/JWT_SECRET 不匹配或密文损坏），请在管理台重新保存密钥",
					);
				}
				if (apiKey === undefined) {
					log.warn("provider key decrypt failed; materializing provider without usable key", {
						provider: provider.name,
					});
				}
			}
			materializeProviders.push({
				name: provider.name,
				api: provider.api as ProviderApi,
				baseUrl: provider.baseUrl,
				// keyless providers still need a placeholder so pi lists the models (docs/models.md)
				apiKey: apiKey ?? "not-set",
				models: providerModels.map((model) => {
					const rawParams = (model.params ?? {}) as Record<string, unknown>;
					// 生成默认开启深度思考（管理台显式 off / thinkingLevel 仍优先）；思考占用输出配额，
					// 未显式配置 maxTokens 时抬高到 32768，避免推理耗尽配额导致空跑。
					const generationParams: Record<string, unknown> = { ...rawParams };
					if (generationParams.thinking === undefined || generationParams.thinking === "default") {
						generationParams.thinking = "on";
					}
					if (generationParams.thinking !== "off" && generationParams.maxTokens === undefined) {
						generationParams.maxTokens = 32768;
					}
					const params = materializeModelParams(generationParams, provider.api as ProviderApi);
					return {
						modelId: model.modelId,
						displayName: model.displayName,
						contextWindow: model.contextWindow,
						maxTokens: params.maxTokens,
						reasoning: params.reasoning,
						supportsVision: params.supportsVision,
						samplingParams: params.samplingParams,
						compat: params.compat,
					};
				}),
			});
		}
		if (materializeProviders.length === 0) {
			throw new TurnFailure("没有启用的供应商模型可物化，请在管理台配置");
		}
		const templateKey = project.templateKey ?? settings.default_template_key;
		templateKeyUsed = templateKey;
		// skeletonKey-tolerant load (40-fullstack-template §3.1): databases that predate migration
		// 0004 have no nb_templates.skeleton_key column yet — the loader retries without it and
		// reports skeletonKey=null instead of failing every turn.
		const template = await loadTemplateForKey(deps.db, templateKey);
		templateVersionUsed = template?.version ?? null;
		skeletonKeyUsed = template?.skeletonKey ?? null;
		// Strategy artifacts (RSI): active pointers override the built-in rules/workflow/skills and
		// the template prompts; missing rows fall back to the template row / built-in constants.
		const resolvedArtifacts = await resolveTurnArtifacts({
			db: deps.db,
			projectId,
			templateKey,
			template,
			preloaded: preloadedArtifacts,
		});
		resolvedScaffoldPrompt = resolvedArtifacts.scaffoldPrompt;
		artifactRefs = resolvedArtifacts.refs;
		artifactsByKind.clear();
		for (const artifact of resolvedArtifacts.artifacts) artifactsByKind.set(artifact.kind, artifact);
		fixPlaybook = artifactsByKind.get(KIND_FIX_PLAYBOOK)?.content;
		recoveryPromptText = buildRecoveryPrompt(artifactsByKind.get(KIND_RECOVERY_PROMPT)?.content);
		await mkdir(piHome, { recursive: true });
		await mkdir(agentDir, { recursive: true, mode: 0o700 });
		await chmod(agentDir, 0o700).catch(noop);
		const modelsJsonPath = join(agentDir, "models.json");
		await writeFile(modelsJsonPath, renderModelsJson(materializeProviders), { encoding: "utf8", mode: 0o600 });
		// the file embeds decrypted provider keys — force 0600 even when overwriting an existing file
		await chmod(modelsJsonPath, 0o600).catch(noop);
		await materializeFrontendSkills(agentDir, { skills: resolvedArtifacts.frontendSkills });
		const frontendPrompt = buildFrontendSkillsPrompt({
			...(resolvedArtifacts.frontendWorkflow !== undefined ? { workflow: resolvedArtifacts.frontendWorkflow } : {}),
			skills: resolvedArtifacts.frontendSkills,
		});
		const agentsMd = buildAgentsMd(resolvedArtifacts.systemPrompt, {
			...(resolvedArtifacts.platformRules !== undefined ? { platformRules: resolvedArtifacts.platformRules } : {}),
			frontendPrompt,
		});
		await writeFile(join(ws, "AGENTS.md"), agentsMd, "utf8");
		promptDigest = sha256Hex(agentsMd);
		// pi-mcp-adapter reads .mcp.json from the workspace root; non-fatal on failure (mcp-materialize)
		await materializeMcpJson(deps.db, deps.env.encryptionSecret, ws, log);

		// Claim the turn atomically: only a still-queued row may become running. The api's cancel
		// route flips a queued turn to cancelled with the exact same conditional update, so exactly
		// one side wins. Losing means the turn was cancelled (or reaped) while this job was being
		// prepared — resurrecting it would overwrite the terminal state and leave finished_at set,
		// which the per-user quota then counts as an active turn forever.
		const claimed = await deps.db
			.update(turns)
			.set({ state: "running", startedAt: new Date(), modelRef })
			.where(and(eq(turns.id, turnId), eq(turns.state, "queued")))
			.returning({ id: turns.id });
		if (claimed.length === 0) {
			log.info("turn no longer queued; skipping (cancelled or reaped)", { turnId });
			return;
		}

		// Pre-prompt cancel: the api sets nb:cancel:{turnId} before/while terminalizing a queued
		// turn, so honour it here instead of waiting for the 5s poller (which only starts after the
		// engine exists). finalizeCancelled removes the flag and emits the cancelled events.
		if (await cancelRequested()) {
			log.info("cancel requested before prompt; finalizing without spawning the engine", { turnId });
			await finalizeCancelled();
			return;
		}

		const conversationPatch: { status: string; currentTurnId: string; activeModelId: string; pendingModelId?: null } =
			{
				status: "running",
				currentTurnId: turnId,
				activeModelId: selection.model.id,
			};
		if (selection.promoted) conversationPatch.pendingModelId = null;
		await deps.db.update(conversations).set(conversationPatch).where(eq(conversations.id, conversationId));
		// Record which node holds this project's workspace from now on. Unlike the draft->generating
		// flip beside it this is unconditional: a snapshot restore may have re-placed the project on a
		// different node, so every turn rewrites it. The api reads it to forward workspace reads
		// (/projects/:id/files, the workspace branch of /data/*, the /export ZIP) to a replica that can
		// actually see the files instead of failing on its own empty WORKSPACES_DIR.
		await deps.db
			.update(projects)
			.set(
				project.status === "draft"
					? { status: "generating", nodeId: deps.env.nodeId }
					: { nodeId: deps.env.nodeId },
			)
			.where(eq(projects.id, projectId));
		if (selection.promoted) void emit("model.change.effective", { modelRef });
		void emit("run.state.changed", { turnId, state: "starting" });
		void emit("turn.started", { turnId, turnIndex: turn.turnIndex, modelRef });
		void emit("run.state.changed", { turnId, state: "running" });

		// Fork seeding (F5 二次开发)：fork 项目的首个生成轮把源应用冻结的代码快照恢复进空工作区，
		// 代替模板骨架。在工作区锁内、骨架检查之前执行（否则空工作区会先被播入骨架）。标志位
		// 只在成功后清除，失败则下一轮重试而不是静默降级成骨架项目。
		let forkSeeded = false;
		const forkSeedSnapshotId = project.seedSnapshotId ?? null;
		if (forkSeedSnapshotId !== null) {
			if (await workspaceNeedsSkeleton(ws)) {
				const [seedRow] = await deps.db
					.select()
					.from(codeSnapshots)
					.where(eq(codeSnapshots.id, forkSeedSnapshotId))
					.limit(1);
				if (seedRow === undefined) {
					await deps.db.update(projects).set({ seedSnapshotId: null }).where(eq(projects.id, projectId));
					throw new TurnFailure("复刻源码快照已不存在（可能已被清理），请删除该项目后重新复刻");
				}
				// 跨节点先拉 tar（源项目可能在别的节点打包）；对象存储关闭时是静默 no-op。
				await fetchCodeSnapshotLocal({
					store: deps.env.objectStore,
					config: deps.env.objectStoreConfig,
					snapshotsDir: deps.env.snapshotsDir,
					storageKey: seedRow.storageKey,
					log,
				});
				try {
					await extractSnapshotLocal(deps.env.snapshotsDir, seedRow.storageKey, ws);
				} catch (error) {
					// 半拉子树会被所有“非空”检查误判：回滚到空，下轮重试（或由用户重新 fork）。
					await rm(ws, { recursive: true, force: true }).catch(() => {});
					throw new TurnFailure(`复刻源码载入失败：${error instanceof Error ? error.message : String(error)}`);
				}
				void emit("agent.progress.updated", { step: "scaffold", message: "已载入源应用代码" });
			}
			// 只在快照成功落进工作区后清除标志：空工作区分支失败时下一轮还能重试。
			await deps.db.update(projects).set({ seedSnapshotId: null }).where(eq(projects.id, projectId));
			forkSeeded = true;
			// Disk-scan baseline: forked source files must not be mistaken for model output.
			diskScanBaselineMs = Date.now();
		}

		// Skeleton seeding (40-fullstack-template §3.1)：a template with skeletonKey copies the
		// frozen skeleton tree into a pristine workspace (no frontend/, backend/, index.html or
		// package.json) before the engine spawns. Later turns see a non-empty workspace and skip;
		// a seeding failure fails the turn with a readable message.
		let seededSkeletonKey: string | null = null;
		const templateSkeletonKey = template?.skeletonKey ?? null;
		if (templateSkeletonKey !== null && !forkSeeded) {
			if (await workspaceNeedsSkeleton(ws)) {
				try {
					await seedSkeleton(ws, templateSkeletonKey);
					// 骨架增量制品（skeleton:<key>）：基础骨架叠加新增/覆盖文件，只影响本次新播种的工作区。
					const skeletonOverlay = artifactsByKind.get(`${KIND_SKELETON_PREFIX}${templateSkeletonKey}`);
					if (skeletonOverlay !== undefined) {
						const written = await applySkeletonOverlay(ws, skeletonOverlay.content);
						if (written > 0) {
							void emit("agent.progress.updated", {
								step: "scaffold",
								message: `骨架增量制品已应用（${written} 个文件）`,
							});
						}
					}
				} catch (error) {
					throw new TurnFailure(
						`项目骨架播种失败（${templateSkeletonKey}）：${error instanceof Error ? error.message : String(error)}`,
					);
				}
				seededSkeletonKey = templateSkeletonKey;
				void emit("agent.progress.updated", {
					step: "scaffold",
					message: `项目骨架已播种（${templateSkeletonKey}）`,
				});
			}
			// Disk-scan baseline: set after skeleton seeding so skeleton files are not mistaken for model output.
			diskScanBaselineMs = Date.now();
			// Dependency preinstall runs CONCURRENTLY with the engine's first model rounds (the
			// golden copy / warm-cache install used to block engine spawn for minutes). Runs every
			// turn, not only at seed time: a restored workspace may lack node_modules again. The
			// model is told via platform rules to wait-retry builds while the .nb-deps-pending
			// marker exists instead of npm-installing itself (the tool guard also blocks it).
			// Finalize awaits the handle before releasing the workspace lock; cancel kills it.
			preinstallHandle = startPreinstallSkeletonDependencies(ws, templateSkeletonKey, () => cancelled, projectId);
			// No wait-implying progress message here: the preinstall is a symlink placement that
			// completes in about a second, and a "preinstalling, retry later" note only taught the
			// model to sleep-and-retry. The factual outcome is emitted when the handle resolves.
			void emit("agent.progress.updated", { step: "scaffold", message: "依赖就绪检查中" });
		}

		// 启动引擎的工厂（主等待与上游重试共用）：按所选模型/供应商物化 thinking level 并 spawn pi。
		// extraExtensionPaths = pinned pi community packages preinstalled in the image (web access /
		// subagents / MCP adapter / browser / rewind); missing dirs are skipped inside startEngine.
		const spawnEngineFor = async (
			sel: ModelSelection,
		): Promise<{ handle: EngineHandle; thinkingLevel: ThinkingLevelParam | undefined }> => {
			const modelParams = (sel.model.params ?? {}) as Record<string, unknown>;
			const generationParams: Record<string, unknown> = { ...modelParams };
			if (generationParams.thinking === undefined || generationParams.thinking === "default") {
				generationParams.thinking = "on";
			}
			const materialized = materializeModelParams(generationParams, sel.provider.api as ProviderApi);
			const configuredThinking = generationParams.thinking;
			const thinkingLevel: ThinkingLevelParam | undefined =
				materialized.thinkingLevel ??
				(configuredThinking === "off" ? "off" : configuredThinking === "on" ? "medium" : undefined);
			const handle = await startEngine({
				cliPath: deps.env.piCliPath,
				cwd: ws,
				sessionsDir,
				extensionPath: deps.env.platformExtPath,
				extraExtensionPaths: deps.env.extraExtensionPaths,
				thinkingLevel,
				provider: sel.provider.name,
				modelId: sel.model.modelId,
				sessionName: turnId,
				env: buildEngineEnv(process.env, piHome, agentDir, { workspace: ws, conversationId, turnId }),
			});
			return { handle, thinkingLevel };
		};
		const attachEngine = (handle: EngineHandle, exitGen: number): void => {
			unregisterEngine = deps.registry.register({
				kind: "engine",
				id: turnId,
				stop: async () => {
					await engine?.stop().catch(noop);
				},
			});
			handle.onProcessExit((info) => {
				if (exitGen === exitGeneration) resolveExit(info);
			});
			unsubscribeEvents = handle.client.onEvent(handleWireEvent);
		};
		const spawned = await spawnEngineFor(selection);
		engine = spawned.handle;
		const effectiveThinkingLevel = spawned.thinkingLevel;
		attachEngine(engine, armEngineExit());
		timers.push(setInterval(() => emitFlushes(aggregator.due(Date.now())), AGGREGATOR_TICK_MS));
		timers.push(setInterval(watchdog, WATCHDOG_TICK_MS));
		await checkCancel();

		// Session resume (ws3 spec §2.6): switch to the stored session file when present.
		const hadSessionRef = typeof conversation.engineSessionRef === "string" && conversation.engineSessionRef !== "";
		const recovery = attempt > 1 && hadSessionRef;
		if (hadSessionRef) {
			const ref = conversation.engineSessionRef as string;
			const abs = isAbsolute(ref) ? ref : join(ws, ref);
			if (await existsPath(abs)) {
				try {
					const switched = await engine.client.switchSession(abs);
					if (switched.cancelled) throw new Error("session switch cancelled by extension");
				} catch (error) {
					log.warn("switch_session failed; starting a new session", { error: String(error) });
					await engine.client.newSession();
				}
			} else {
				log.warn("engine session file missing; starting a new session", { ref });
				await engine.client.newSession();
			}
		} else {
			await engine.client.newSession();
		}
		// Pin this turn's model: a resumed session restores the model stored in its JSONL.
		await engine.client.setModel(selection.provider.name, selection.model.modelId);
		// setModel() reapplies the model/global default thinking level. Re-apply the turn policy
		// afterwards so the generation default (--thinking medium) is not silently overwritten.
		if (effectiveThinkingLevel !== undefined) await engine.client.setThinkingLevel(effectiveThinkingLevel);
		const engineState = await engine.client.getState();
		if (typeof engineState.sessionFile === "string" && engineState.sessionFile !== "") {
			const rel = relative(ws, engineState.sessionFile);
			if (rel !== "" && !rel.startsWith("..") && !isAbsolute(rel)) {
				engineSessionRel = rel;
				await deps.db.update(turns).set({ engineSessionRef: rel }).where(eq(turns.id, turnId));
				await deps.db
					.update(conversations)
					.set({ engineSessionRef: rel })
					.where(eq(conversations.id, conversationId));
			}
		}

		if (!cancelled) {
			const userRows = await deps.db
				.select()
				.from(messages)
				.where(and(eq(messages.turnId, turnId), eq(messages.role, "user")))
				.orderBy(desc(messages.sequence))
				.limit(1);
			const userContent = userRows[0]?.content;
			if (userContent === undefined || userContent === "") {
				throw new TurnFailure("turn 缺少用户消息，无法生成");
			}
			// 本轮用户消息的附图（nb_message_images，uuidv7 id 时间有序即提交顺序）→ pi prompt ImageContent；
			// 仅随用户 prompt 提交，修复轮/推进提示不重发图片。
			const imageRows = await deps.db
				.select()
				.from(messageImages)
				.where(eq(messageImages.turnId, turnId))
				.orderBy(asc(messageImages.id));
			const promptImages = imageRows.map((row) => ({
				type: "image" as const,
				data: row.dataBase64,
				mimeType: row.mimeType,
			}));
			// Skeleton preamble (40-fullstack-template §3.2): rides the FIRST-turn prompt only —
			// seeded this turn, or the workspace marker shows an earlier turn seeded it.
			let skeletonPreamble: string | null = null;
			if (!recovery && !hadSessionRef) {
				const skeletonKey = seededSkeletonKey ?? (await detectSeededSkeleton(ws));
				skeletonPreamble = skeletonKey === null ? null : buildSkeletonPreamble(skeletonKey);
			}
			const basePromptText = assembleTurnPrompt({
				recovery,
				firstTurn: !hadSessionRef,
				recoveryPrompt: recoveryPromptText,
				// Fork 项目跳过“从零脚手架”指令：工作区已是源应用的完整代码，引擎只需按用户需求改造。
				scaffoldPrompt: forkSeeded ? "" : (resolvedScaffoldPrompt ?? template?.scaffoldPrompt ?? ""),
				skeletonPreamble,
				userContent,
			});
			// 阶段化策略制品（RSI）：首轮可前置 planning_prompt，续轮非恢复轮可前置 modify_prompt。
			let promptText = basePromptText;
			const planningText = artifactsByKind.get(KIND_PLANNING_PROMPT)?.content.trim();
			if (!hadSessionRef && planningText !== undefined && planningText !== "") {
				promptText = `${planningText}\n\n${basePromptText}`;
			}
			const modifyText = artifactsByKind.get(KIND_MODIFY_PROMPT)?.content.trim();
			if (hadSessionRef && !recovery && modifyText !== undefined && modifyText !== "") {
				promptText = `${modifyText}\n\n${promptText}`;
			}
			scaffoldInjected = promptText !== userContent;
			// 文档附件（F8）：本轮用户消息携带的 txt/md/docx 已由 api 抽取纯文本落库，这里拼进 prompt。
			// 恢复轮不重拼：原文档已在引擎会话上下文里，恢复 prompt 只需继续。
			let fullPrompt = promptText;
			if (!recovery) {
				const fileRows = await deps.db
					.select()
					.from(messageFiles)
					.where(eq(messageFiles.turnId, turnId))
					.orderBy(asc(messageFiles.id));
				if (fileRows.length > 0) {
					fullPrompt += `

${fileRows.map((row) => `【附件文档：${row.fileName}】\n${row.textContent}`).join("\n\n")}`;
				}
				// 上一轮运行中/结束后到达的引导（steer 队列终态残留兜底）：随本轮 prompt 带给模型，不丢失。
				const pendingGuidance = await takePendingGuidance();
				if (pendingGuidance.length > 0) {
					fullPrompt += `\n\n【用户在上一轮生成过程中追加的引导】\n${pendingGuidance.join("\n\n---\n\n")}`;
				}
			}
			await checkCancel();
			if (!cancelled) {
				void emit("agent.progress.updated", {
					step: "prompt",
					message: recovery ? "worker 恢复：继续被中断的任务" : `已提交 prompt（${fullPrompt.length} 字符）`,
				});
				lastPromptText = fullPrompt;
				lastPromptImages = promptImages;
				await sendPrompt(fullPrompt, promptImages);
			}
		}

		// Wait for the run to settle. When a cancel arrived before the prompt was sent there is
		// nothing to wait for; when it arrived mid-run, abort() leads pi to emit agent_settled, and
		// a force-stop timer guarantees the race resolves even if the engine wedges during abort.
		// The bounded NO_OUTPUT nudge lives inside waitForEngineRound (shared with the build-gate
		// repair round below).
		if (!cancelled) {
			await waitForEngineRound();
		} else {
			timers.push(
				setTimeout(() => {
					if (!settled) engine?.stop().catch(noop);
				}, 10_000),
			);
			await Promise.race([
				settledPromise,
				exitPromise.then(() => undefined),
				new Promise<void>((r) => setTimeout(r, 12_000)),
			]);
		}
		emitFlushes(aggregator.flushAll());
		await eventChain;

		// 上游 5xx/超时自动重试（RSI model_params_policy.upstreamRetry）：仅在尚未写入任何文件时执行，
		// 避免重复写入；按策略可切换备用模型继续同一 prompt。
		const retryPrompt = lastPromptText;
		const retryImages = lastPromptImages;
		if (
			!cancelled &&
			!finalized &&
			fatalError !== undefined &&
			!sawFileChange &&
			retryPrompt !== null &&
			activePolicy.upstreamRetry.enabled &&
			retryCount < activePolicy.upstreamRetry.maxRetries &&
			isUpstreamRetryable(fatalError) &&
			!deps.registry.state.shuttingDown
		) {
			while (
				retryCount < activePolicy.upstreamRetry.maxRetries &&
				!cancelled &&
				!finalized &&
				fatalError !== undefined &&
				isUpstreamRetryable(fatalError)
			) {
				retryCount += 1;
				const attemptNo = retryCount;
				void emit("agent.progress.updated", {
					step: "upstream-retry",
					message: `模型网关瞬时失败，平台自动重试（${attemptNo}/${activePolicy.upstreamRetry.maxRetries}）…`,
				});
				unsubscribeEvents?.();
				unsubscribeEvents = undefined;
				unregisterEngine?.();
				unregisterEngine = undefined;
				if (engine !== undefined) {
					try {
						await engine.stop();
					} catch {
						// best-effort
					}
					engine = undefined;
				}
				let retrySelection = selection;
				if (activePolicy.upstreamRetry.fallbackModel) {
					const fallback = await resolveFallbackModel(
						deps,
						conversation,
						selection.model.id,
						activePolicy,
						modelStats,
					);
					if (fallback !== undefined) {
						retrySelection = fallback;
						fallbackModelId = fallback.model.modelId;
					}
				}
				if (activePolicy.upstreamRetry.backoffMs > 0) {
					await new Promise<void>((resolve) => setTimeout(resolve, activePolicy.upstreamRetry.backoffMs));
				}
				if (cancelled || deps.registry.state.shuttingDown) break;
				try {
					const respawned = await spawnEngineFor(retrySelection);
					engine = respawned.handle;
					selection = retrySelection;
					modelRef = {
						provider: retrySelection.provider.name,
						modelId: retrySelection.model.modelId,
						displayName: retrySelection.model.displayName,
					};
					attachEngine(engine, armEngineExit());
					fatalError = undefined;
					sawAborted = false;
					rearmEngineRound();
					await engine.client.newSession();
					await engine.client.setModel(retrySelection.provider.name, retrySelection.model.modelId);
					if (respawned.thinkingLevel !== undefined) {
						await engine.client.setThinkingLevel(respawned.thinkingLevel);
					}
					await deps.db.update(turns).set({ modelRef }).where(eq(turns.id, turnId)).catch(noop);
					await sendPrompt(retryPrompt, retryImages);
				} catch (error) {
					fatalError = error instanceof Error ? error.message : String(error);
					break;
				}
				await waitForEngineRound();
				emitFlushes(aggregator.flushAll());
				await eventChain;
			}
		}

		if (deps.registry.state.shuttingDown && !finalized) {
			log.info("worker shutting down; leaving turn state for orphan recovery", { turnId });
			return;
		}
		// A model may write through bash or another tool that does not emit agent.file.changed.
		// Scan only source files and ignore platform/build state before applying the zero-output gates.
		// Use diskScanBaselineMs (set after skeleton seeding) so skeleton files are not counted.
		if (!sawFileChange) {
			const diskChanges = await findSourceFilesChangedSince(ws, diskScanBaselineMs);
			if (diskChanges.length > 0) {
				sawFileChange = true;
				void emit("agent.progress.updated", {
					step: "file-change-fallback",
					message: `检测到模型已通过其他工具写入 ${diskChanges.length} 个源文件，继续校验`,
				});
			}
		}

		// 交付前自查轮（self_review_prompt 制品；默认未启用）：仅在已有文件写入且引擎正常时追加一轮。
		const selfReviewText = artifactsByKind.get(KIND_SELF_REVIEW_PROMPT)?.content.trim();
		if (
			!cancelled &&
			fatalError === undefined &&
			sawFileChange &&
			selfReviewText !== undefined &&
			selfReviewText !== "" &&
			!deps.registry.state.shuttingDown
		) {
			void emit("agent.progress.updated", {
				step: "self-review",
				message: "平台要求追加一轮交付前自查（self_review_prompt）…",
			});
			rearmEngineRound();
			try {
				await sendPrompt(selfReviewText);
				await waitForEngineRound();
			} catch {
				// 自查轮为尽力而为；后续硬门仍会给出最终结论
			}
			emitFlushes(aggregator.flushAll());
			await eventChain;
		}

		if (cancelled || (sawAborted && fatalError === undefined)) {
			await finalizeCancelled();
		} else if (fatalError !== undefined) {
			await finalizeFailed(fatalError);
		} else if (scaffoldInjected && !sawFileChange) {
			// Three rounds (original + two platform nudges, the last one an explicit final warning)
			// and still not a single file written: the skeleton alone is NOT a generated app.
			const autoTuned = sawTruncatedOutput ? await degradeModelOutputBudget(selection.model, "NO_OUTPUT") : false;
			const hint = sawTruncatedOutput
				? autoTuned
					? "检测到思考耗尽输出配额：已自动为该模型关闭思考、最大输出提高到 32768（模型网关无此配置，参数由平台托管）；点击重试即按新参数继续。"
					: '检测到模型输出被 token 上限截断（思考类模型推理耗尽了输出配额）：请在管理台将该模型 params.maxTokens 调大（建议 16384–32768），并在 params.thinking 设为 "off" 或降低思考档位后重试。'
				: failedFileToolCalls > 0
					? `模型尝试写入文件 ${failedFileToolCalls} 次但均失败（常见原因：edit 的 oldText 不匹配、路径被平台拦截）：请重试，模型通常会自动修正；若持续出现请更换指令跟随更强的模型。`
					: "请重试；若持续出现，请调大该模型 params.maxTokens 或更换指令跟随更强的模型。";
			await finalizeFailed(
				`模型连续三轮未写入任何文件（含两次平台强制实现提示），本次生成失败（骨架未被实现）。${hint}`,
				"NO_OUTPUT",
			);
		} else if (!sawFileChange && assistantTexts.every((text) => text.trim() === "")) {
			// Silent empty-run guard: a thinking-mode model burned the whole output budget on
			// reasoning — the run ended "successfully" with zero file writes and zero visible text.
			const autoTunedEmpty = sawTruncatedOutput
				? await degradeModelOutputBudget(selection.model, "EMPTY_RUN")
				: false;
			const hint = sawTruncatedOutput
				? autoTunedEmpty
					? "检测到输出被截断：已自动为该模型关闭思考、最大输出提高到 32768（参数由平台托管）；点击重试即按新参数继续。"
					: '检测到输出被截断：请将该模型 params.maxTokens 调大（建议 16384–32768），并设 params.thinking 为 "off" 后重试。'
				: scaffoldInjected
					? "常见原因：思考类模型把输出 token 全部耗在推理上（请调大 params.maxTokens，如 32768，或改用非思考模式）；或模型始终未发出写入类工具调用。"
					: "疑似输出 token 被推理耗尽，可在管理台调大该模型 params.maxTokens。";
			await finalizeFailed(`模型本轮未写入任何文件、也没有可见文本输出，按空跑失败处理。${hint}`, "EMPTY_RUN");
		} else {
			// taskbook close-out: static contract validation gates preview_ready; a failed contract may
			// be repaired once via repair_prompt:validation artifact (RSI) before failing. Surviving
			// turns face the turn-end build gate (settings.turn_end_build_gate) with one automatic
			// repair round for build-type projects.
			let validation = await validateWorkspaceContract(ws);
			validationKind = validation.kind;
			if (validation.kind === "failed" && validationRepairs < 1 && !cancelled) {
				validationRepairs = 1;
				void emit("agent.progress.updated", {
					step: "validate-repair",
					message: `静态契约校验失败，平台自动追加一轮修复提示（${validation.problems.join("；")}）`,
				});
				rearmEngineRound();
				let repairRound: "settled" | "exit" | "cancelled" = "exit";
				try {
					await sendPrompt(
						buildValidationRepairPrompt({
							problems: validation.problems,
							template: artifactsByKind.get(KIND_REPAIR_PROMPT_VALIDATION)?.content,
							playbook: fixPlaybook,
						}),
					);
					repairRound = await waitForEngineRound();
				} catch {
					repairRound = "exit";
				}
				if (repairRound === "cancelled") {
					await finalizeCancelled();
					return;
				}
				if (repairRound === "exit" || fatalError !== undefined) {
					await finalizeFailed(fatalError ?? "静态契约修复轮未能完成");
					return;
				}
				validation = await validateWorkspaceContract(ws);
				validationKind = validation.kind;
			}
			if (validation.kind === "failed") {
				await finalizeFailed(`静态契约校验失败：${validation.problems.join("；")}`, "VALIDATION");
			} else {
				await runBuildGateThenFinalize(validation, settings);
			}
		}
	} catch (error) {
		if (deps.registry.state.shuttingDown && !finalized) {
			log.info("worker shutting down during turn setup; leaving turn for orphan recovery", { turnId });
			return;
		}
		const text = error instanceof Error ? error.message : String(error);
		if (cancelled) {
			await finalizeCancelled();
		} else {
			await finalizeFailed(text);
		}
	} finally {
		// Settle the background dependency preinstall before snapshotting / releasing the workspace
		// lock so no later turn races a still-copying tree; a cancelled turn kills it first.
		if (preinstallHandle !== null) {
			const handle = preinstallHandle;
			preinstallHandle = null;
			if (cancelled) handle.kill();
			// A rejection here is swallowed by design (a dead preinstall only costs the engine's own
			// install fallback), but the diagnostics must not disappear with it.
			const preinstall = await handle.done.catch((error: unknown) => {
				log.warn("skeleton dependency preinstall crashed", { turnId, error: String(error) });
				return null;
			});
			if (preinstall !== null) {
				if (preinstall.failed.length > 0) {
					log.warn("skeleton dependency preinstall partially failed", {
						turnId,
						failed: preinstall.failed,
						durationMs: preinstall.durationMs,
					});
				}
				void emit("agent.progress.updated", {
					step: "scaffold",
					message:
						preinstall.failed.length > 0
							? `依赖预装未完成（${preinstall.failed.map((f) => f.dir).join("、")}），生成中可自行安装`
							: `依赖就绪（${[...preinstall.copied, ...preinstall.installed].join("、") || "无需安装"}，${Math.round(preinstall.durationMs / 1000)}s）`,
				});
			}
		}
		for (const timer of timers) clearInterval(timer);
		unsubscribeEvents?.();
		for (const pending of pendingInteractions.values()) pending.wait.cancel();
		unregisterEngine?.();
		if (engine !== undefined) {
			try {
				await engine.stop();
			} catch {
				// best effort
			}
		}
		// Rescue guidance that arrived after the engine stopped (between the last poll and now, or
		// while the turn never spawned an engine): carry it to the NEXT turn's prompt instead of
		// dropping it. Bounded by the steer-key TTL; drained by the first non-recovery prompt.
		try {
			const key = steerKey(turnId);
			const rescued = await deps.redis.lrange(key, 0, -1);
			await deps.redis.del(key);
			if (rescued.length > 0) {
				const pendingKey = guidancePendingKey(conversationId);
				for (const text of rescued) {
					if (text.trim() === "") continue;
					await deps.redis.lpush(pendingKey, text);
				}
				await deps.redis.expire(pendingKey, STEER_QUEUE_TTL_SECONDS);
				log.info("rescued unconsumed guidance for the next turn", {
					turnId,
					conversationId,
					count: rescued.length,
				});
			}
		} catch (error) {
			log.warn("guidance rescue failed", { turnId, error: String(error) });
		}
		// Post-terminal snapshots, only for a terminal turn (a shutdown-interrupted one is left to
		// orphan recovery, which reruns it elsewhere). The workspace relocation snapshot stays FIRST
		// and INSIDE the lock: a turn or restore scheduled on another node pulls this object whenever
		// its local tree is empty, so it must never observe a torn or stale tree. Every failure stays
		// warn-only — none of this may rewrite the outcome the finalize calls above just committed.
		if (finalized) {
			if (deps.env.workspaceSnapshotEnabled) {
				try {
					const snapshot = await snapshotWorkspace({
						store: deps.env.objectStore,
						config: deps.env.objectStoreConfig,
						workspaceDir: ws,
						projectId,
						log,
					});
					if (snapshot.uploaded) {
						log.info("workspace snapshot uploaded", { turnId, projectId, bytes: snapshot.bytes });
					}
				} catch (error) {
					// Unreachable today (snapshotWorkspace swallows everything behind a warn); kept so
					// the lock release below can never be skipped because of an upload problem.
					log.warn("workspace snapshot upload failed; the turn keeps its outcome", {
						turnId,
						projectId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}
			// The versioned tar chain runs in a background finalizer, but the registration itself is
			// synchronous and happens BEFORE the locks are released: the job's first step starts the
			// tar, so the next workspace-lock holder (next turn, restore/preview/publish job) is
			// guaranteed to find it in the finalizer map and wait (waitForPendingFinalizer) before
			// its first write into the workspace.
			void runSnapshotFinalizer(projectId, async () => {
				// Code-level version management: one immutable local tar per terminal turn (worker
				// disk), indexed by nb_code_snapshots, so previews and restores can revisit any
				// earlier round. Retention keeps the newest CODE_SNAPSHOT_RETENTION per project.
				try {
					const local = await snapshotWorkspaceLocal({
						snapshotsDir: deps.env.snapshotsDir,
						workspaceDir: ws,
						projectId,
						turnId,
						turnIndex: turn.turnIndex,
						log,
					});
					if (local.key !== null) {
						await deps.db.insert(codeSnapshots).values({
							id: randomUUID(),
							projectId,
							turnId,
							turnIndex: turn.turnIndex,
							storageKey: local.key,
							bytes: local.bytes,
							label: null,
						});
						// Cluster relay: make this version readable from the other nodes, because a
						// restore/preview/publish of it can be scheduled there (shared queues). Best
						// effort — the local copy serves this node either way.
						if (deps.env.workspaceSnapshotEnabled) {
							await uploadCodeSnapshot({
								store: deps.env.objectStore,
								config: deps.env.objectStoreConfig,
								snapshotsDir: deps.env.snapshotsDir,
								storageKey: local.key,
								log,
							});
						}
					}
					// Prune and sweep both work from the full row picture, re-read after the insert
					// above — and read even when this turn's pack failed, so the sweep below still
					// knows every live storage key of the project.
					const all = await deps.db
						.select()
						.from(codeSnapshots)
						.where(eq(codeSnapshots.projectId, projectId))
						.orderBy(desc(codeSnapshots.createdAt), desc(codeSnapshots.turnIndex));
					if (local.key !== null && all.length > CODE_SNAPSHOT_RETENTION) {
						// Referenced snapshots (a preview row or a release still points at them)
						// cannot be deleted: nb_previews.snapshot_id / nb_releases.source_snapshot_id
						// are ON DELETE no action, and one such row would abort the whole DELETE and
						// permanently stall pruning. Prune the unreferenced tail; referenced ones
						// stay until the preview row is purged with the project.
						const [previewRefs, releaseRefs] = await Promise.all([
							deps.db
								.select({ ref: previews.snapshotId })
								.from(previews)
								.where(eq(previews.projectId, projectId)),
							deps.db
								.select({ ref: releases.sourceSnapshotId })
								.from(releases)
								.where(eq(releases.projectId, projectId)),
						]);
						const referenced = new Set<string>();
						for (const { ref } of [...previewRefs, ...releaseRefs]) {
							if (ref !== null) referenced.add(ref);
						}
						const prunable = all.slice(CODE_SNAPSHOT_RETENTION).filter((row) => !referenced.has(row.id));
						if (prunable.length > 0) {
							await deps.db.delete(codeSnapshots).where(
								inArray(
									codeSnapshots.id,
									prunable.map((row) => row.id),
								),
							);
							await deleteSnapshotFiles(
								deps.env.snapshotsDir,
								prunable.map((row) => row.storageKey),
							);
							// The preview extraction cache mirrors the pruned snapshots; without
							// this .extract/ grows unboundedly (it is never cleaned anywhere else).
							// The relay object in the bucket mirrors them again — pruned here or it
							// lingers.
							for (const row of prunable) {
								await rm(join(deps.env.snapshotsDir, ".extract", row.id), {
									recursive: true,
									force: true,
								}).catch(() => {});
								if (deps.env.workspaceSnapshotEnabled) {
									await deleteCodeSnapshotObject({
										store: deps.env.objectStore,
										config: deps.env.objectStoreConfig,
										snapshotsDir: deps.env.snapshotsDir,
										storageKey: row.storageKey,
										log,
									});
								}
							}
						}
					}
					// Sweep tars no nb_code_snapshots row references (a worker crash between pack and
					// INSERT leaves exactly those). Runs regardless of whether this turn's pack
					// succeeded — a failed pack must not hide older orphans behind the skip — and
					// inside the same serialized finalizer as the pack, so it can never race a tar
					// still being written.
					await deleteOrphanSnapshotFiles({
						snapshotsDir: deps.env.snapshotsDir,
						projectId,
						knownStorageKeys: new Set(all.map((row) => row.storageKey)),
						log,
					});
				} catch (error) {
					log.warn("code snapshot bookkeeping failed; turn outcome unchanged", {
						turnId,
						projectId,
						error: error instanceof Error ? error.message : String(error),
					});
				}
			}).catch((error: unknown) =>
				log.warn("snapshot finalizer crashed; turn outcome unchanged", {
					turnId,
					projectId,
					error: error instanceof Error ? error.message : String(error),
				}),
			);
		}
		// Both locks go NOW: engine and preinstall are settled, the relocation snapshot is uploaded
		// and the background finalizer is registered. The only remaining tree reader is the
		// finalizer's tar; every workspace consumer (next turn, restore/preview/publish job) waits
		// for it right after acquiring the workspace lock, before its first write.
		await releaseLock(deps.redis, turnLeaseKey(turnId), WORKER_ID).catch(noop);
		await releaseLock(deps.redis, workspaceLockKey(projectId), wsLockValue).catch(noop);
		// Fix item 1B (2026-09): a terminal turn that touched backend/ files force-restarts the
		// preview backend once as a debounce-miss safety net. Placed AFTER both lock releases and
		// fire-and-forget (the hook never awaits a restart) — the lock-release path must not block.
		if (finalized && sawBackendFileChange) deps.previewRestarts?.onTurnSettled(projectId);
		if (engineSessionRel !== null) {
			log.info("turn finished", { turnId, session: engineSessionRel });
		}
	}
}
