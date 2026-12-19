// RSI 评估的真实引擎适配器：为每个 eval case 在临时工作区上启动 pi 引擎（RPC），
// 写入 models.json（平台托管参数默认值），发送 prompt/修复提示并收集结果与 usage。
import { chmod, mkdir, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { modelSourceAllowsProvider, type PlatformSettings, type ProviderApi } from "@nexbuild/platform-shared";
import { decryptApiKey } from "@nexbuild/platform-shared/crypto";
import { type ModelRow, models, type ProviderRow, providers } from "@nexbuild/platform-shared/schema";
import { and, asc, eq } from "drizzle-orm";
import {
	type EvalEngineOutcome,
	type EvalRuntimeDeps,
	prepareEvalWorkspace,
} from "../../../platform-eval/src/runner.ts";
import { KIND_MODEL_PARAMS_POLICY, KIND_UI_JUDGE_RUBRIC } from "../engine/artifact-store.ts";
import { type MaterializeProvider, materializeModelParams, renderModelsJson } from "../engine/materialize.ts";
import { parseModelPolicy, selectParamRule } from "../engine/model-policy.ts";
import { isAbortedMessage, messageFailure } from "../engine/normalize.ts";
import { asWireEvent, type EngineHandle, startEngine } from "../engine/rpc-driver.ts";
import { buildUiJudgeSystemPrompt, buildUiJudgeUserPrompt, parseUiJudgeResponse } from "../engine/ui-judge.ts";
import { runEvalPreviewSmoke } from "../eval/preview-server.ts";
import type { Db } from "../lib/db.ts";
import { buildEngineEnv, type WorkerEnv } from "../lib/env.ts";
import type { Logger } from "../lib/log.ts";
import { callChatVisionModel } from "./llm.ts";

export interface RsiModelSelection {
	model: ModelRow;
	provider: ProviderRow;
	apiKey: string | null;
}

/** Pick the RSI model: preferred nb_models.id -> isDefault -> first enabled (provider must be enabled).
 *  generation_model_source=admin excludes desktop:* catalogs, matching the generation pipeline. */
export async function resolveRsiModel(
	env: WorkerEnv,
	db: Db,
	preferredModelId: string,
	source: PlatformSettings["generation_model_source"] = "current",
): Promise<RsiModelSelection> {
	const rows = await db
		.select({ model: models, provider: providers })
		.from(models)
		.innerJoin(providers, eq(models.providerId, providers.id))
		.where(and(eq(models.enabled, true), eq(providers.enabled, true)))
		.orderBy(asc(models.createdAt));
	const allowed = rows.filter((row) => modelSourceAllowsProvider(source, row.provider.name));
	const picked =
		(preferredModelId !== "" ? allowed.find((row) => row.model.id === preferredModelId) : undefined) ??
		allowed.find((row) => row.model.isDefault) ??
		allowed[0];
	if (picked === undefined) {
		throw new Error(
			source === "admin"
				? "没有可用的模型：平台当前只使用管理台配置的模型，请先配置并启用共享/手动供应商下的模型（桌面按人目录不参与）"
				: "没有可用的模型：请先在管理台配置供应商与模型并启用",
		);
	}
	let apiKey: string | null = null;
	if (picked.provider.apiKeyCipher !== null) {
		apiKey = decryptApiKey(env.encryptionSecret, picked.provider.apiKeyCipher) ?? null;
		if (apiKey === null) {
			throw new Error("RSI 模型供应商的 API key 解密失败（NB_ENCRYPTION_SECRET/JWT_SECRET 不匹配或密文损坏）");
		}
	}
	return { model: picked.model, provider: picked.provider, apiKey };
}

function buildProviderEntry(
	selection: RsiModelSelection,
	providerModels: readonly ModelRow[],
	paramOverride?: Record<string, unknown>,
): MaterializeProvider {
	return {
		name: selection.provider.name,
		api: selection.provider.api as ProviderApi,
		baseUrl: selection.provider.baseUrl,
		apiKey: selection.apiKey ?? "not-set",
		models: providerModels.map((model) => {
			const generationParams: Record<string, unknown> = {
				...((model.params ?? {}) as Record<string, unknown>),
				...(paramOverride ?? {}),
			};
			if (generationParams.thinking === undefined || generationParams.thinking === "default") {
				generationParams.thinking = "on";
			}
			if (generationParams.thinking !== "off" && generationParams.maxTokens === undefined) {
				generationParams.maxTokens = 32768;
			}
			const params = materializeModelParams(generationParams, selection.provider.api as ProviderApi);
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
	};
}

const EVAL_ENGINE_TIMEOUT_MS = 15 * 60_000;

/**
 * Build the eval runtime dependency (runEngine) backed by the real pi engine. The evaluation `env`
 * supplies CLI/extension paths; the chosen RSI model is materialized into each temp workspace.
 */
export async function createEvalEngineDeps(args: {
	env: WorkerEnv;
	db: Db;
	log: Logger;
	selection: RsiModelSelection;
}): Promise<EvalRuntimeDeps> {
	const providerModels = await args.db
		.select()
		.from(models)
		.where(and(eq(models.providerId, args.selection.provider.id), eq(models.enabled, true)));
	const runEngine: EvalRuntimeDeps["runEngine"] = async (context): Promise<EvalEngineOutcome> => {
		// Candidate model_params_policy override: apply the NO_OUTPUT/EMPTY_RUN param rule to the eval
		// model upfront so policy changes are measurable on the paired eval suite.
		let paramOverride: Record<string, unknown> | undefined;
		const policyContent = context.bundle.overrides[KIND_MODEL_PARAMS_POLICY];
		if (policyContent !== undefined && policyContent.trim() !== "") {
			try {
				const policy = parseModelPolicy(policyContent);
				const rule = selectParamRule(policy, "NO_OUTPUT", null) ?? selectParamRule(policy, "EMPTY_RUN", null);
				if (rule !== undefined) paramOverride = { ...rule.params };
			} catch {
				paramOverride = undefined;
			}
		}
		const startedAt = Date.now();
		const workspace = context.workspace;
		const agentDir = join(workspace, ".pi-agent");
		const piHome = join(workspace, ".pi-home");
		const sessionsDir = join(workspace, ".sessions");
		let handle: EngineHandle | undefined;
		try {
			await mkdir(agentDir, { recursive: true, mode: 0o700 });
			await mkdir(piHome, { recursive: true });
			await mkdir(sessionsDir, { recursive: true });
			const modelsJsonPath = join(agentDir, "models.json");
			await writeFile(
				modelsJsonPath,
				renderModelsJson([buildProviderEntry(args.selection, providerModels, paramOverride)]),
				{
					encoding: "utf8",
					mode: 0o600,
				},
			);
			await chmod(modelsJsonPath, 0o600).catch(() => {});
			handle = await startEngine({
				cliPath: args.env.piCliPath,
				cwd: workspace,
				sessionsDir,
				extensionPath: args.env.platformExtPath,
				extraExtensionPaths: args.env.extraExtensionPaths,
				provider: args.selection.provider.name,
				modelId: args.selection.model.modelId,
				sessionName: `rsi-${context.evalCase.id}-${context.phase}`,
				env: buildEngineEnv(process.env, piHome, agentDir, {
					workspace,
					conversationId: `rsi-${context.evalCase.id}`,
					turnId: `rsi-${context.evalCase.id}`,
				}),
			});
		} catch (error) {
			return { ok: false, error: `评估引擎启动失败：${error instanceof Error ? error.message : String(error)}` };
		}
		let settled = false;
		let aborted = false;
		let fatalError: string | undefined;
		let inputTokens = 0;
		let outputTokens = 0;
		let resolveSettled: () => void = () => {};
		const settledPromise = new Promise<void>((resolve) => {
			resolveSettled = resolve;
		});
		let resolveExit: () => void = () => {};
		const exitPromise = new Promise<void>((resolve) => {
			resolveExit = resolve;
		});
		const promptId = `rsi-prompt-${Date.now()}`;
		handle.onProcessExit(() => resolveExit());
		const unsubscribe = handle.client.onEvent((rawEvent: unknown) => {
			const raw = rawEvent as { type?: string; id?: string; success?: boolean; error?: string };
			if (raw.type === "response" && raw.id === promptId && raw.success === false) {
				fatalError = `引擎拒绝 prompt：${raw.error ?? "未知错误"}`;
				resolveSettled();
				return;
			}
			const event = asWireEvent(rawEvent);
			switch (event.type) {
				case "message_end": {
					const message = event.message;
					if (message?.role !== "assistant") break;
					if (message.usage !== undefined) {
						inputTokens += message.usage.input ?? 0;
						outputTokens += message.usage.output ?? 0;
					}
					const failure = messageFailure(message);
					if (failure !== undefined && fatalError === undefined) fatalError = failure;
					if (isAbortedMessage(message)) aborted = true;
					break;
				}
				case "turn_end": {
					const failure = messageFailure(event.message);
					if (failure !== undefined && fatalError === undefined) fatalError = failure;
					break;
				}
				case "agent_settled": {
					settled = true;
					resolveSettled();
					break;
				}
				default:
					break;
			}
		});
		const engine = handle;
		try {
			if (!engine.sendCommand({ type: "prompt", message: context.prompt, id: promptId })) {
				return { ok: false, error: "无法向评估引擎提交 prompt（进程已退出）", inputTokens, outputTokens };
			}
			let timer: NodeJS.Timeout | undefined;
			await Promise.race([
				settledPromise,
				exitPromise,
				new Promise<void>((resolve) => {
					timer = setTimeout(resolve, EVAL_ENGINE_TIMEOUT_MS);
				}),
			]);
			if (timer !== undefined) clearTimeout(timer);
			const timedOut = !settled && fatalError === undefined && !aborted;
			const ok = settled && fatalError === undefined && !aborted;
			const error = ok
				? undefined
				: (fatalError ??
					(aborted
						? "评估引擎被中止"
						: timedOut
							? `评估引擎超时（${Math.round(EVAL_ENGINE_TIMEOUT_MS / 60_000)} 分钟）`
							: "评估引擎未完成"));
			return {
				ok,
				...(error !== undefined ? { error } : {}),
				inputTokens,
				outputTokens,
				durationMs: Date.now() - startedAt,
			};
		} finally {
			unsubscribe();
			await engine.stop().catch(() => {});
		}
	};
	// Prepare eval workspaces under the worker workspaces dir so they share the production golden
	// skeleton deps cache (.nb-skeleton-deps) and build gates run without a cold npm install.
	const prepareWorkspace: EvalRuntimeDeps["prepareWorkspace"] = async (evalCase, bundle) => {
		const prepared = await prepareEvalWorkspace(evalCase, bundle, { workspaceRoot: args.env.workspacesDir });
		return { workspace: prepared.workspace, prompt: prepared.prompt };
	};
	// Browser smoke + layout/UI heuristics + API assertions. When the eval model accepts image
	// input (params.supportsVision !== false), capture desktop/mobile screenshots and score them
	// with the versioned ui_judge_rubric (candidate override or default), so visual quality is a
	// first-class reward dimension for every strategy candidate. A single failed VLM call disables
	// visual judging for the rest of this evaluation (heuristic uiScore still applies).
	let visualJudgeUnavailable = false;
	const runSmoke: EvalRuntimeDeps["runSmoke"] = async ({ workspace, evalCase, bundle }) => {
		const modelParams = (args.selection.model.params ?? {}) as Record<string, unknown>;
		const wantsVisualJudge = modelParams.supportsVision !== false && !visualJudgeUnavailable;
		const rubric = bundle.overrides[KIND_UI_JUDGE_RUBRIC]?.trim() ?? "";
		const smoke = await runEvalPreviewSmoke({
			workspace,
			captureScreenshots: wantsVisualJudge,
			...(evalCase.checks.apiChecks !== undefined ? { apiChecks: evalCase.checks.apiChecks } : {}),
		});
		let uiScore = smoke.uiScore;
		let uiIssues = smoke.uiIssues ?? [];
		if (wantsVisualJudge && smoke.screenshots !== undefined && smoke.screenshots.length > 0) {
			try {
				const reply = await callChatVisionModel({
					api: args.selection.provider.api as ProviderApi,
					baseUrl: args.selection.provider.baseUrl,
					apiKey: args.selection.apiKey,
					modelId: args.selection.model.modelId,
					system: buildUiJudgeSystemPrompt(rubric),
					user: buildUiJudgeUserPrompt({
						prompt: evalCase.prompt,
						heuristicIssues: uiIssues,
						imageCount: smoke.screenshots.length,
					}),
					images: smoke.screenshots,
					timeoutMs: 60_000,
				});
				const verdict = parseUiJudgeResponse(reply);
				uiScore = verdict.score;
				uiIssues = [...new Set([...verdict.issues, ...uiIssues])];
			} catch (error) {
				visualJudgeUnavailable = true;
				uiIssues = [
					...new Set([...uiIssues, `视觉评审未完成：${error instanceof Error ? error.message : String(error)}`]),
				];
			}
		}
		return {
			status: smoke.status,
			errors: smoke.errors,
			...(uiScore !== undefined ? { uiScore } : {}),
			...(uiIssues.length > 0 ? { uiIssues } : {}),
		};
	};
	return { runEngine, prepareWorkspace, runSmoke };
}
