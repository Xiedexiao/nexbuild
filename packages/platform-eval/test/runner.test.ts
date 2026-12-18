import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { prepareEvalWorkspace, resolveBundleArtifacts, runEvalCase } from "../src/runner.ts";
import type { EvalCase, EvalVariantBundle } from "../src/types.ts";

function testCase(overrides: Partial<EvalCase> = {}): EvalCase {
	return {
		id: "unit-case",
		source: "seed",
		prompt: "做一个待办应用",
		templateKey: "react-fullstack",
		skeletonKey: null,
		checks: { validate: true, build: true, smoke: "optional" },
		maxRepairRounds: 1,
		...overrides,
	};
}

const emptyBundle: EvalVariantBundle = { overrides: {} };

async function tempWorkspace(): Promise<string> {
	return mkdtemp(join(tmpdir(), "nb-eval-test-"));
}

describe("resolveBundleArtifacts", () => {
	it("applies platform_rules / frontend_workflow / skill overrides and template prompts", () => {
		const resolved = resolveBundleArtifacts(testCase(), {
			overrides: {
				"template_system_prompt:react-fullstack": "模板系统提示",
				"template_scaffold_prompt:react-fullstack": "脚手架指令",
				platform_rules: "规则覆盖正文",
				frontend_workflow: "前端工作流覆盖",
				"frontend_skill:better-ui": "只有一个更好的 UI 规则",
			},
		});
		expect(resolved.systemPrompt).toBe("模板系统提示");
		expect(resolved.scaffoldPrompt).toBe("脚手架指令");
		expect(resolved.platformRules).toBe("规则覆盖正文");
		expect(resolved.frontendWorkflow).toBe("前端工作流覆盖");
		expect(resolved.frontendSkills["better-ui"]).toBe("只有一个更好的 UI 规则");
		expect(resolved.frontendPrompt).toContain("前端工作流覆盖");
		expect(resolved.frontendPrompt).toContain("只有一个更好的 UI 规则");
	});
});

describe("prepareEvalWorkspace", () => {
	it("materializes AGENTS.md with bundle overrides", async () => {
		const prepared = await prepareEvalWorkspace(testCase(), {
			overrides: {
				"template_system_prompt:react-fullstack": "候选系统提示",
				platform_rules: "候选平台规则",
			},
		});
		try {
			const agents = await readFile(join(prepared.workspace, "AGENTS.md"), "utf8");
			expect(agents).toContain("候选系统提示");
			expect(agents).toContain("候选平台规则");
			expect(prepared.prompt).toContain("做一个待办应用");
		} finally {
			await rm(prepared.workspace, { recursive: true, force: true });
		}
	});
});

describe("runEvalCase", () => {
	it("passes when engine succeeds, validation passes and build succeeds", async () => {
		const result = await runEvalCase({
			evalCase: testCase(),
			variant: "baseline",
			repetition: 1,
			bundle: emptyBundle,
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html><body>ok</body></html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runEngine: async () => ({ ok: true, inputTokens: 10, outputTokens: 5 }),
				runBuild: async () => ({ targetFound: true, ok: true, tail: "", durationMs: 1 }),
			},
		});
		expect(result.passed).toBe(true);
		expect(result.checks).toEqual({ validate: true, build: true, smoke: "not-run" });
		expect(result.inputTokens).toBe(10);
	});

	it("runs a repair round when the first build fails and passes after repair", async () => {
		let buildCalls = 0;
		const prompts: string[] = [];
		const result = await runEvalCase({
			evalCase: testCase(),
			variant: "candidate",
			repetition: 1,
			bundle: emptyBundle,
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html></html>", "utf8");
					return { workspace, prompt: "initial" };
				},
				runEngine: async ({ prompt, phase }) => {
					prompts.push(`${phase}:${prompt.slice(0, 10)}`);
					return { ok: true };
				},
				runBuild: async () => {
					buildCalls += 1;
					return buildCalls === 1
						? { targetFound: true, ok: false, tail: "src/App.tsx:12:3 error TS2339", durationMs: 1 }
						: { targetFound: true, ok: true, tail: "", durationMs: 1 };
				},
			},
		});
		expect(result.passed).toBe(true);
		expect(result.repairRounds).toBe(1);
		expect(prompts).toHaveLength(2);
		expect(prompts[1]).toMatch(/^repair:/);
	});

	it("fails with build signature when repair is exhausted", async () => {
		const result = await runEvalCase({
			evalCase: testCase(),
			variant: "candidate",
			repetition: 1,
			bundle: emptyBundle,
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html></html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runEngine: async () => ({ ok: true }),
				runBuild: async () => ({
					targetFound: true,
					ok: false,
					tail: "x.ts(3,4): error TS2339: Property does not exist",
					durationMs: 1,
				}),
			},
		});
		expect(result.passed).toBe(false);
		expect(result.failureSignature).toBe("build:ts2339");
		expect(result.repairRounds).toBe(1);
	});

	it("fails on forbidden signature even when all gates pass", async () => {
		const result = await runEvalCase({
			evalCase: testCase({
				checks: { validate: true, build: true, smoke: "optional", forbidSignatures: ["smoke:typeerror"] },
			}),
			variant: "candidate",
			repetition: 1,
			bundle: emptyBundle,
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html></html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runEngine: async () => ({ ok: true }),
				runBuild: async () => ({ targetFound: true, ok: true, tail: "", durationMs: 1 }),
				runSmoke: async () => ({ status: "failed", errors: ["Uncaught TypeError: boom"] }),
			},
		});
		expect(result.passed).toBe(false);
		expect(result.failureSignature).toBe("smoke:typeerror");
		expect(result.checks.smoke).toBe("failed");
	});

	it("fails on enforced verifier_rule from the candidate bundle", async () => {
		const result = await runEvalCase({
			evalCase: testCase(),
			variant: "candidate",
			repetition: 1,
			bundle: {
				overrides: {
					"verifier_rule:no-localhost": JSON.stringify({
						type: "forbid-pattern",
						glob: "**/*.html",
						pattern: "localhost",
						mode: "enforce",
					}),
				},
			},
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html>http://localhost</html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runEngine: async () => ({ ok: true }),
				runBuild: async () => ({ targetFound: true, ok: true, tail: "", durationMs: 1 }),
			},
		});
		expect(result.passed).toBe(false);
		expect(result.failureSignature).toBe("verifier:no-localhost");
	});

	it("passes the variant bundle into engine runs (model_params_policy measurable)", async () => {
		const seen: string[] = [];
		const result = await runEvalCase({
			evalCase: testCase(),
			variant: "candidate",
			repetition: 1,
			bundle: { overrides: { model_params_policy: JSON.stringify({ paramRules: [] }) } },
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html></html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runEngine: async ({ bundle }) => {
					seen.push(Object.keys(bundle.overrides).join(","));
					return { ok: true };
				},
				runBuild: async () => ({ targetFound: true, ok: true, tail: "", durationMs: 1 }),
			},
		});
		expect(result.passed).toBe(true);
		expect(seen).toEqual(["model_params_policy"]);
	});

	it("evaluates case-level code assertions (requirePatterns/forbidPatterns/requireFiles)", async () => {
		const deps = {
			prepareWorkspace: async () => {
				const workspace = await tempWorkspace();
				await writeFile(join(workspace, "index.html"), "<html>ok</html>", "utf8");
				await writeFile(join(workspace, "app.ts"), "export const priority = 1;\n", "utf8");
				return { workspace, prompt: "p" };
			},
			runEngine: async () => ({ ok: true }),
			runBuild: async () => ({ targetFound: true, ok: true, tail: "", durationMs: 1 }),
		};
		const passing = await runEvalCase({
			evalCase: testCase({
				checks: {
					validate: true,
					build: true,
					smoke: "optional",
					requireFiles: ["app.ts"],
					requirePatterns: [{ glob: "*.ts", pattern: "priority" }],
				},
			}),
			variant: "candidate",
			repetition: 1,
			bundle: emptyBundle,
			deps,
		});
		expect(passing.passed).toBe(true);

		const missingPattern = await runEvalCase({
			evalCase: testCase({
				checks: {
					validate: true,
					build: true,
					smoke: "optional",
					requirePatterns: [{ glob: "*.ts", pattern: "nonexistent_field" }],
				},
			}),
			variant: "candidate",
			repetition: 1,
			bundle: emptyBundle,
			deps,
		});
		expect(missingPattern.passed).toBe(false);
		expect(missingPattern.failureSignature).toBe("verifier:case-require-0");

		const forbidden = await runEvalCase({
			evalCase: testCase({
				checks: {
					validate: true,
					build: true,
					smoke: "optional",
					forbidPatterns: [{ glob: "*.ts", pattern: "priority" }],
				},
			}),
			variant: "candidate",
			repetition: 1,
			bundle: emptyBundle,
			deps,
		});
		expect(forbidden.passed).toBe(false);
		expect(forbidden.failureSignature).toBe("verifier:case-forbid-0");
	});

	it("runs modify mode with modify_prompt override in the workspace prompt", async () => {
		const prepared = await prepareEvalWorkspace(
			testCase({ mode: "modify", skeletonKey: null, prompt: "增加优先级字段" }),
			{ overrides: { modify_prompt: "修改约束：先读再改，最小 diff" } },
		);
		try {
			expect(prepared.prompt).toContain("修改约束：先读再改，最小 diff");
			expect(prepared.prompt).toContain("增加优先级字段");
		} finally {
			await rm(prepared.workspace, { recursive: true, force: true });
		}
		const planning = await prepareEvalWorkspace(testCase({ skeletonKey: null, prompt: "做个应用" }), {
			overrides: { planning_prompt: "先给出计划再写代码" },
		});
		try {
			expect(planning.prompt.startsWith("先给出计划再写代码")).toBe(true);
		} finally {
			await rm(planning.workspace, { recursive: true, force: true });
		}
	});

	it("runs self_review_prompt as an extra bounded round", async () => {
		const phases: string[] = [];
		const result = await runEvalCase({
			evalCase: testCase(),
			variant: "candidate",
			repetition: 1,
			bundle: { overrides: { self_review_prompt: "交付前自查" } },
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html></html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runEngine: async ({ phase, prompt }) => {
					phases.push(`${phase}:${prompt}`);
					return { ok: true, inputTokens: 1, outputTokens: 1 };
				},
				runBuild: async () => ({ targetFound: true, ok: true, tail: "", durationMs: 1 }),
			},
		});
		expect(result.passed).toBe(true);
		expect(phases).toEqual(["initial:p", "review:交付前自查"]);
		expect(result.inputTokens).toBe(2);
	});

	it("runs repair mode with repair_prompt:build and fix_playbook overrides", async () => {
		let buildCalls = 0;
		let enginePrompt = "";
		const result = await runEvalCase({
			evalCase: testCase({ mode: "repair", repairSetup: "broken-import" }),
			variant: "candidate",
			repetition: 1,
			bundle: {
				overrides: {
					"repair_prompt:build": "修复模板 {{detail}}",
					fix_playbook: "- 删除损坏 import",
				},
			},
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html></html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runBuild: async () => {
					buildCalls += 1;
					return buildCalls === 1
						? { targetFound: true, ok: false, tail: "Could not resolve ./__nb_eval_missing__", durationMs: 1 }
						: { targetFound: true, ok: true, tail: "", durationMs: 1 };
				},
				runEngine: async ({ prompt, phase }) => {
					enginePrompt = `${phase}:${prompt}`;
					return { ok: true };
				},
			},
		});
		expect(result.passed).toBe(true);
		expect(result.repairRounds).toBe(1);
		expect(buildCalls).toBe(2);
		expect(enginePrompt).toContain("repair:修复模板");
		expect(enginePrompt).toContain("__nb_eval_missing__");
		expect(enginePrompt).toContain("删除损坏 import");
	});

	it("propagates uiScore/uiIssues from runSmoke and passes the bundle", async () => {
		let seenRubric: string | undefined;
		const result = await runEvalCase({
			evalCase: testCase({ checks: { validate: true, build: true, smoke: "optional" } }),
			variant: "candidate",
			repetition: 1,
			bundle: { overrides: { ui_judge_rubric: "自定义评审规则" } },
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html></html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runEngine: async () => ({ ok: true }),
				runBuild: async () => ({ targetFound: true, ok: true, tail: "", durationMs: 1 }),
				runSmoke: async ({ bundle }) => {
					seenRubric = bundle.overrides.ui_judge_rubric;
					return {
						status: "failed",
						errors: ["布局错误：窄屏 375px 出现横向溢出"],
						uiScore: 3.4,
						uiIssues: ["窄屏溢出"],
					};
				},
			},
		});
		expect(seenRubric).toBe("自定义评审规则");
		expect(result.passed).toBe(true);
		expect(result.checks.smoke).toBe("failed");
		expect(result.uiScore).toBe(3.4);
		expect(result.uiIssues).toEqual(["窄屏溢出"]);
	});

	it("skips runSmoke when the build fails", async () => {
		let smokeCalls = 0;
		const result = await runEvalCase({
			evalCase: testCase({ checks: { validate: true, build: true, smoke: "optional" } }),
			variant: "candidate",
			repetition: 1,
			bundle: emptyBundle,
			deps: {
				prepareWorkspace: async () => {
					const workspace = await tempWorkspace();
					await writeFile(join(workspace, "index.html"), "<html></html>", "utf8");
					return { workspace, prompt: "p" };
				},
				runEngine: async () => ({ ok: true }),
				runBuild: async () => ({ targetFound: true, ok: false, tail: "boom", durationMs: 1 }),
				runSmoke: async () => {
					smokeCalls += 1;
					return { status: "passed", errors: [] };
				},
			},
		});
		expect(result.passed).toBe(false);
		expect(smokeCalls).toBe(0);
	});

	it("fails validation when index.html is missing", async () => {
		const result = await runEvalCase({
			evalCase: testCase(),
			variant: "baseline",
			repetition: 1,
			bundle: emptyBundle,
			deps: {
				prepareWorkspace: async () => ({ workspace: await tempWorkspace(), prompt: "p" }),
				runEngine: async () => ({ ok: true }),
				runBuild: async () => ({ targetFound: true, ok: true, tail: "", durationMs: 1 }),
			},
		});
		expect(result.passed).toBe(false);
		expect(result.checks.validate).toBe(false);
		expect(result.failureSignature).toBe("validation:missing-index");
	});
});
