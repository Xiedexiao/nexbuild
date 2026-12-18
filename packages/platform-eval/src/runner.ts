// 评测执行器：把 seed/mined case 在临时工作区跑一遍真实平台门（静态契约校验 + 构建门 + 可选冒烟），
// 引擎调用与构建/冒烟通过依赖注入，便于单测与真实 worker 复用同一编排逻辑。
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { SKELETON_REACT_NODE_SQLITE } from "@nexbuild/platform-shared";
import { FRONTEND_SKILL_NAMES } from "../../platform-worker/src/engine/artifact-store.ts";
import { detectBuildGateTargets, runBuildGate } from "../../platform-worker/src/engine/build-gate.ts";
import {
	buildErrorSignature,
	failureSignatureFor,
	smokeErrorSignatures,
	validationSignatures,
} from "../../platform-worker/src/engine/failure-signature.ts";
import {
	buildFrontendSkillsPrompt,
	materializeFrontendSkills,
} from "../../platform-worker/src/engine/frontend-skills.ts";
import { buildAgentsMd } from "../../platform-worker/src/engine/materialize.ts";
import { buildBuildRepairPrompt } from "../../platform-worker/src/engine/recovery.ts";
import {
	assembleTurnPrompt,
	buildSkeletonPreamble,
	seedSkeleton,
	startPreinstallSkeletonDependencies,
} from "../../platform-worker/src/engine/scaffold.ts";
import { applySkeletonOverlay } from "../../platform-worker/src/engine/skeleton-artifact.ts";
import { validateWorkspaceContract } from "../../platform-worker/src/engine/validate.ts";
import {
	enforcedViolations,
	evaluateVerifierRules,
	parseVerifierRule,
	type VerifierRule,
} from "../../platform-worker/src/engine/verifier.ts";
import type { EvalCase, EvalCaseRunResult, EvalVariantBundle } from "./types.ts";

export interface EvalEngineOutcome {
	ok: boolean;
	error?: string;
	inputTokens?: number;
	outputTokens?: number;
	durationMs?: number;
}

export interface EvalPreparedWorkspace {
	workspace: string;
	prompt: string;
}

export interface EvalRuntimeDeps {
	/** 在已准备工作区上运行一次引擎（phase=repair 时 prompt 已是构建修复提示）。 */
	runEngine: (context: {
		workspace: string;
		prompt: string;
		evalCase: EvalCase;
		phase: "initial" | "repair" | "review";
		/** 当前变体 bundle（供真实引擎适配器应用 model_params_policy 等结构化覆盖）。 */
		bundle: EvalVariantBundle;
	}) => Promise<EvalEngineOutcome>;
	/** 覆盖默认工作区准备（播种骨架 + 物化 AGENTS.md/skills）；单测可注入轻量目录。 */
	prepareWorkspace?: (evalCase: EvalCase, bundle: EvalVariantBundle) => Promise<EvalPreparedWorkspace>;
	/** 可选浏览器冒烟/行为验收/界面评分（需要启动预览服务）；缺省 smoke 记为 not-run。 */
	runSmoke?: (context: { workspace: string; evalCase: EvalCase; bundle: EvalVariantBundle }) => Promise<{
		status: "passed" | "failed" | "skipped";
		errors: string[];
		uiScore?: number;
		uiIssues?: string[];
	}>;
	/** 覆盖默认构建门（默认跑真实 npm run build）。 */
	runBuild?: (
		workspace: string,
		evalCase: EvalCase,
	) => Promise<{
		targetFound: boolean;
		ok: boolean;
		tail: string;
		durationMs: number;
	}>;
	/** 是否在结束时删除临时工作区（默认 true）。 */
	keepWorkspace?: boolean;
}

export interface ResolvedBundleArtifacts {
	systemPrompt: string;
	scaffoldPrompt: string;
	platformRules?: string;
	frontendWorkflow?: string;
	frontendSkills: Record<string, string>;
	frontendPrompt: string;
}

/** Turn a variant bundle (artifact kind -> content) into effective prompt artifacts for one case. */
export function resolveBundleArtifacts(evalCase: EvalCase, bundle: EvalVariantBundle): ResolvedBundleArtifacts {
	const overrides = bundle.overrides;
	const systemPrompt = overrides[`template_system_prompt:${evalCase.templateKey}`] ?? "";
	const scaffoldPrompt = overrides[`template_scaffold_prompt:${evalCase.templateKey}`] ?? "";
	const platformRules = overrides.platform_rules;
	const frontendWorkflow = overrides.frontend_workflow;
	const frontendSkills: Record<string, string> = {};
	for (const name of FRONTEND_SKILL_NAMES) {
		const content = overrides[`frontend_skill:${name}`];
		if (content !== undefined && content.trim() !== "") frontendSkills[name] = content;
	}
	const frontendPrompt = buildFrontendSkillsPrompt({
		...(frontendWorkflow !== undefined && frontendWorkflow.trim() !== "" ? { workflow: frontendWorkflow } : {}),
		skills: frontendSkills,
	});
	return {
		systemPrompt,
		scaffoldPrompt,
		...(platformRules !== undefined && platformRules.trim() !== "" ? { platformRules } : {}),
		...(frontendWorkflow !== undefined && frontendWorkflow.trim() !== "" ? { frontendWorkflow } : {}),
		frontendSkills,
		frontendPrompt,
	};
}

/** Default workspace preparation: temp dir + skeleton seed + AGENTS.md/skills materialization. */
export async function prepareEvalWorkspace(
	evalCase: EvalCase,
	bundle: EvalVariantBundle,
	options: { workspaceRoot?: string } = {},
): Promise<{ workspace: string; prompt: string; artifacts: ResolvedBundleArtifacts }> {
	const root = options.workspaceRoot ?? tmpdir();
	if (options.workspaceRoot !== undefined) await mkdir(root, { recursive: true }).catch(() => {});
	const workspace = await mkdtemp(join(root, "nb-eval-"));
	const artifacts = resolveBundleArtifacts(evalCase, bundle);
	const skeletonKey = evalCase.skeletonKey === undefined ? SKELETON_REACT_NODE_SQLITE : evalCase.skeletonKey;
	if (skeletonKey !== null) {
		await seedSkeleton(workspace, skeletonKey);
		const overlay = bundle.overrides[`skeleton:${skeletonKey}`];
		if (overlay !== undefined && overlay.trim() !== "") {
			await applySkeletonOverlay(workspace, overlay);
		}
		if (evalCase.mode === "repair" && evalCase.repairSetup === "broken-import") {
			const mainPath = join(workspace, "frontend", "src", "main.tsx");
			const original = await readFile(mainPath, "utf8");
			await writeFile(mainPath, `import "./__nb_eval_missing__";\n${original}`, "utf8");
		}
		// Make node_modules available for build gates (golden cache or npm install); a failure here
		// surfaces as a build-gate failure rather than an exception.
		try {
			const preinstall = startPreinstallSkeletonDependencies(workspace, skeletonKey);
			await preinstall.done;
		} catch {
			// best-effort: deps problem will show up in the build gate
		}
	}
	await materializeFrontendSkills(join(workspace, ".pi-agent"), { skills: artifacts.frontendSkills });
	const agentsMd = buildAgentsMd(artifacts.systemPrompt, {
		...(artifacts.platformRules !== undefined ? { platformRules: artifacts.platformRules } : {}),
		frontendPrompt: artifacts.frontendPrompt,
	});
	await writeFile(join(workspace, "AGENTS.md"), agentsMd, "utf8");
	const mode = evalCase.mode ?? "generate";
	const planning = bundle.overrides.planning_prompt?.trim();
	const modify = bundle.overrides.modify_prompt?.trim();
	let prompt: string;
	if (mode === "modify") {
		prompt = modify ? `${modify}\n\n用户需求：${evalCase.prompt}` : evalCase.prompt;
	} else if (mode === "repair") {
		prompt = evalCase.prompt;
	} else {
		const basePrompt = assembleTurnPrompt({
			recovery: false,
			firstTurn: true,
			recoveryPrompt: "",
			scaffoldPrompt: artifacts.scaffoldPrompt,
			skeletonPreamble: skeletonKey === null ? null : buildSkeletonPreamble(skeletonKey),
			userContent: evalCase.prompt,
		});
		prompt = planning ? `${planning}\n\n${basePrompt}` : basePrompt;
	}
	return { workspace, prompt, artifacts };
}

const DEFAULT_BUILD_TIMEOUT_MS = 8 * 60_000;

async function defaultRunBuild(
	workspace: string,
	evalCase: EvalCase,
): Promise<{ targetFound: boolean; ok: boolean; tail: string; durationMs: number }> {
	const targets = await detectBuildGateTargets(workspace);
	if (targets.length === 0) return { targetFound: false, ok: false, tail: "", durationMs: 0 };
	let durationMs = 0;
	for (const target of targets) {
		const result = await runBuildGate(target, {
			timeoutMs: evalCase.buildTimeoutMs ?? DEFAULT_BUILD_TIMEOUT_MS,
		});
		durationMs += result.durationMs;
		if (!result.ok) {
			const label = target.dir === "." ? "工作区根目录" : `${target.dir}/`;
			return {
				targetFound: true,
				ok: false,
				tail: `${label} npm run build 失败：\n${result.tail}`,
				durationMs,
			};
		}
	}
	return { targetFound: true, ok: true, tail: "", durationMs };
}

/**
 * Run one eval case for one variant. The workspace is prepared (seeded skeleton + materialized
 * AGENTS.md from the bundle), the engine runs, then the platform hard gates decide pass/fail.
 */
export async function runEvalCase(input: {
	evalCase: EvalCase;
	variant: "baseline" | "candidate";
	repetition: number;
	bundle: EvalVariantBundle;
	deps: EvalRuntimeDeps;
}): Promise<EvalCaseRunResult> {
	const { evalCase, variant, repetition, bundle, deps } = input;
	const startedAt = Date.now();
	let inputTokens = 0;
	let outputTokens = 0;
	let repairRounds = 0;
	let workspace: string | null = null;
	const signatures = new Set<string>();
	const base = {
		caseId: evalCase.id,
		variant,
		repetition,
		checks: { validate: true, build: true, smoke: "not-run" as const },
		repairRounds: 0,
		inputTokens: 0,
		outputTokens: 0,
		durationMs: 0,
	};
	const finish = (result: {
		passed: boolean;
		checks?: EvalCaseRunResult["checks"];
		failureSignature?: string;
		error?: string;
		uiScore?: number;
		uiIssues?: string[];
	}): EvalCaseRunResult => ({
		...base,
		...result,
		checks: result.checks ?? base.checks,
		repairRounds,
		inputTokens,
		outputTokens,
		durationMs: Date.now() - startedAt,
	});

	let prep: EvalPreparedWorkspace;
	try {
		if (deps.prepareWorkspace !== undefined) {
			prep = await deps.prepareWorkspace(evalCase, bundle);
		} else {
			const prepared = await prepareEvalWorkspace(evalCase, bundle);
			prep = { workspace: prepared.workspace, prompt: prepared.prompt };
		}
		workspace = prep.workspace;
	} catch (error) {
		return finish({
			passed: false,
			failureSignature: "eval:workspace-prepare-failed",
			error: error instanceof Error ? error.message : String(error),
		});
	}

	const cleanup = async (): Promise<void> => {
		if (workspace !== null && deps.keepWorkspace !== true) {
			await rm(workspace, { recursive: true, force: true }).catch(() => {});
		}
	};
	const accumulate = (outcome: EvalEngineOutcome): void => {
		inputTokens += outcome.inputTokens ?? 0;
		outputTokens += outcome.outputTokens ?? 0;
	};

	const mode = evalCase.mode ?? "generate";
	const buildRunner = deps.runBuild ?? defaultRunBuild;
	try {
		if (mode === "repair") {
			// Repair replay: reproduce the failure tail once, then drive the repair-prompt artifact.
			const broken = await buildRunner(workspace, evalCase);
			const errorTail = broken.ok
				? "构建命令未复现预期失败（工作区可能已被修复），请检查并确保 npm run build 继续通过。"
				: broken.tail;
			const repair = await deps.runEngine({
				workspace,
				prompt: buildBuildRepairPrompt({
					errorTail,
					template: bundle.overrides["repair_prompt:build"],
					playbook: bundle.overrides.fix_playbook,
				}),
				evalCase,
				phase: "repair",
				bundle,
			});
			accumulate(repair);
			repairRounds = 1;
			if (!repair.ok) {
				const error = repair.error ?? "repair round failed";
				return finish({
					passed: false,
					checks: { validate: false, build: false, smoke: "not-run" },
					failureSignature: failureSignatureFor("ENGINE", error),
					error,
				});
			}
		} else {
			const initial = await deps.runEngine({ workspace, prompt: prep.prompt, evalCase, phase: "initial", bundle });
			accumulate(initial);
			if (!initial.ok) {
				const error = initial.error ?? "engine run failed";
				return finish({
					passed: false,
					checks: { validate: false, build: false, smoke: "not-run" },
					failureSignature: failureSignatureFor("ENGINE", error),
					error,
				});
			}
			const selfReview = bundle.overrides.self_review_prompt?.trim();
			if (selfReview !== undefined && selfReview !== "") {
				const review = await deps.runEngine({ workspace, prompt: selfReview, evalCase, phase: "review", bundle });
				accumulate(review);
				if (!review.ok) {
					const error = review.error ?? "self-review round failed";
					return finish({
						passed: false,
						checks: { validate: false, build: false, smoke: "not-run" },
						failureSignature: failureSignatureFor("ENGINE", error),
						error,
					});
				}
			}
		}

		const validation = await validateWorkspaceContract(workspace);
		const validateOk = validation.kind !== "failed";
		if (validation.kind === "failed") {
			for (const signature of validationSignatures(validation.problems)) signatures.add(signature);
		}

		let buildOk = true;
		let buildSignature: string | undefined;
		if (evalCase.checks.build) {
			let build = await buildRunner(workspace, evalCase);
			if (!build.targetFound) {
				buildOk = false;
				buildSignature = "build:no-target";
				signatures.add(buildSignature);
			} else {
				while (!build.ok && repairRounds < evalCase.maxRepairRounds) {
					repairRounds += 1;
					const repair = await deps.runEngine({
						workspace,
						prompt: buildBuildRepairPrompt({
							errorTail: build.tail,
							template: bundle.overrides["repair_prompt:build"],
							playbook: bundle.overrides.fix_playbook,
						}),
						evalCase,
						phase: "repair",
						bundle,
					});
					accumulate(repair);
					if (!repair.ok) {
						const error = repair.error ?? "repair round failed";
						signatures.add(failureSignatureFor("ENGINE", error));
						buildOk = false;
						buildSignature = buildErrorSignature(build.tail);
						signatures.add(buildSignature);
						return finish({
							passed: false,
							checks: { validate: validateOk, build: false, smoke: "not-run" },
							failureSignature: buildSignature,
							error,
						});
					}
					build = await buildRunner(workspace, evalCase);
				}
				if (!build.ok) {
					buildOk = false;
					buildSignature = buildErrorSignature(build.tail);
					signatures.add(buildSignature);
				}
			}
		}

		let smoke: "passed" | "failed" | "skipped" | "not-run" = "not-run";
		let uiScore: number | undefined;
		let uiIssues: string[] | undefined;
		if (validateOk && buildOk && evalCase.checks.smoke !== "skip" && deps.runSmoke !== undefined) {
			const smokeResult = await deps.runSmoke({ workspace, evalCase, bundle });
			smoke = smokeResult.status;
			if (smokeResult.status === "failed") {
				for (const signature of smokeErrorSignatures(smokeResult.errors)) signatures.add(signature);
			}
			if (typeof smokeResult.uiScore === "number") uiScore = smokeResult.uiScore;
			if (smokeResult.uiIssues !== undefined && smokeResult.uiIssues.length > 0) uiIssues = smokeResult.uiIssues;
		}

		// verifier rules: bundle verifier_rule artifacts (shadow ignored, enforce blocks) + case assertions.
		let verifierSignature: string | undefined;
		const verifierRules: VerifierRule[] = Object.entries(bundle.overrides)
			.filter(([kind]) => kind.startsWith("verifier_rule:"))
			.flatMap(([kind, content]) => {
				try {
					return [parseVerifierRule(kind, content)];
				} catch {
					return [];
				}
			});
		(evalCase.checks.requireFiles ?? []).forEach((path, index) => {
			verifierRules.push({
				id: `case-file-${index}`,
				type: "require-file",
				path,
				mode: "enforce",
				message: `缺少必需文件：${path}`,
			});
		});
		(evalCase.checks.requirePatterns ?? []).forEach((assertion, index) => {
			verifierRules.push({
				id: `case-require-${index}`,
				type: "require-pattern",
				...(assertion.glob !== undefined ? { glob: assertion.glob } : {}),
				pattern: assertion.pattern,
				mode: "enforce",
				message: assertion.message ?? `未找到必需代码模式：${assertion.pattern}`,
			});
		});
		(evalCase.checks.forbidPatterns ?? []).forEach((assertion, index) => {
			verifierRules.push({
				id: `case-forbid-${index}`,
				type: "forbid-pattern",
				...(assertion.glob !== undefined ? { glob: assertion.glob } : {}),
				pattern: assertion.pattern,
				mode: "enforce",
				message: assertion.message ?? `命中禁止的代码模式：${assertion.pattern}`,
			});
		});
		if (verifierRules.length > 0) {
			const findings = await evaluateVerifierRules(workspace, verifierRules);
			const blocking = enforcedViolations(findings);
			if (blocking.length > 0) {
				verifierSignature = `verifier:${blocking[0].ruleId}`;
				signatures.add(verifierSignature);
			}
		}

		const smokeOk = evalCase.checks.smoke !== "required" || smoke === "passed";
		let forbidHit: string | undefined;
		for (const forbid of evalCase.checks.forbidSignatures ?? []) {
			if (signatures.has(forbid)) {
				forbidHit = forbid;
				break;
			}
		}
		const passed = validateOk && buildOk && smokeOk && forbidHit === undefined && verifierSignature === undefined;
		const failureSignature = !passed
			? (forbidHit ??
				verifierSignature ??
				buildSignature ??
				[...signatures][0] ??
				failureSignatureFor("ENGINE", "eval gate failed"))
			: undefined;
		return finish({
			passed,
			checks: { validate: validateOk, build: buildOk, smoke },
			...(failureSignature !== undefined ? { failureSignature } : {}),
			...(uiScore !== undefined ? { uiScore } : {}),
			...(uiIssues !== undefined ? { uiIssues } : {}),
		});
	} catch (error) {
		return finish({
			passed: false,
			checks: { validate: false, build: false, smoke: "not-run" },
			failureSignature: "eval:unexpected-error",
			error: error instanceof Error ? error.message : String(error),
		});
	} finally {
		await cleanup();
	}
}

/** Run all cases for one variant × repetitions (sequential; evaluation runs are bounded). */
export async function runEvalVariant(input: {
	cases: readonly EvalCase[];
	variant: "baseline" | "candidate";
	bundle: EvalVariantBundle;
	repetitions: number;
	deps: EvalRuntimeDeps;
}): Promise<EvalCaseRunResult[]> {
	const results: EvalCaseRunResult[] = [];
	for (const evalCase of input.cases) {
		for (let repetition = 1; repetition <= input.repetitions; repetition += 1) {
			results.push(
				await runEvalCase({
					evalCase,
					variant: input.variant,
					repetition,
					bundle: input.bundle,
					deps: input.deps,
				}),
			);
		}
	}
	return results;
}
