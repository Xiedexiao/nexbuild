// 轮末视觉验收（生产）：构建通过后临时起静态+后端预览，用 Playwright 做冒烟/布局/可访问性检查，
// 可选截图交给 VLM 按 ui_judge_rubric 打分；返回 uiScore/uiIssues 供 outcome 记录与自动 polish 决策。
import type { ProviderApi } from "@nexbuild/platform-shared";
import type { ModelRow, ProviderRow } from "@nexbuild/platform-shared/schema";
import { runEvalPreviewSmoke } from "../eval/preview-server.ts";
import { callChatVisionModel } from "../rsi/llm.ts";
import { buildUiJudgeSystemPrompt, buildUiJudgeUserPrompt, parseUiJudgeResponse } from "./ui-judge.ts";

export interface VisualReviewResult {
	status: "passed" | "failed" | "skipped";
	/** 0-5 分（启发式或 VLM；浏览器不可用时 undefined）。 */
	uiScore?: number;
	/** 具体视觉/布局/可访问性问题（写入 outcome 并驱动自动 polish）。 */
	uiIssues: string[];
	/** 浏览器运行时错误（JS/网络/挂载）；用于决定是否需要修复轮。 */
	smokeErrors: string[];
}

export interface VisualReviewInput {
	workspace: string;
	model: ModelRow;
	provider: ProviderRow;
	apiKey: string | null;
	rubric: string;
}

/** Whether the review result warrants an automatic visual polish round. */
export function shouldTriggerVisualPolish(result: VisualReviewResult): boolean {
	if (result.status === "skipped") return false;
	if (result.uiIssues.length > 0) return true;
	if (result.uiScore !== undefined && result.uiScore < 3.5) return true;
	return result.smokeErrors.length > 0;
}

function visualSupported(model: ModelRow): boolean {
	const params = (model.params ?? {}) as Record<string, unknown>;
	return params.supportsVision !== false;
}

/**
 * Run visual review for one built workspace. Never throws: browser/setup failures degrade to
 * heuristic issues or skipped status so a turn never fails because review itself broke.
 */
export async function reviewBuiltApp(input: VisualReviewInput): Promise<VisualReviewResult> {
	const wantsVisual = visualSupported(input.model);
	const smoke = await runEvalPreviewSmoke({
		workspace: input.workspace,
		captureScreenshots: wantsVisual,
	});
	const uiIssues = [...(smoke.uiIssues ?? [])];
	let uiScore = smoke.uiScore;
	if (wantsVisual && smoke.screenshots !== undefined && smoke.screenshots.length > 0) {
		try {
			const reply = await callChatVisionModel({
				api: input.provider.api as ProviderApi,
				baseUrl: input.provider.baseUrl,
				apiKey: input.apiKey,
				modelId: input.model.modelId,
				system: buildUiJudgeSystemPrompt(input.rubric),
				user: buildUiJudgeUserPrompt({
					heuristicIssues: uiIssues,
					imageCount: smoke.screenshots.length,
				}),
				images: smoke.screenshots,
				timeoutMs: 60_000,
			});
			const verdict = parseUiJudgeResponse(reply);
			uiScore = verdict.score;
			uiIssues.unshift(...verdict.issues);
		} catch {
			// VLM unavailable or returned malformed output: keep deterministic heuristic score.
		}
	}
	const environmentFailure = /评测预览启动失败|Chromium|未安装|无法定位|浏览器启动失败|无法创建页面/;
	const appSmokeErrors =
		smoke.status === "failed" ? smoke.errors.filter((error) => !environmentFailure.test(error)) : [];
	const effectiveStatus: VisualReviewResult["status"] =
		smoke.status === "failed" && appSmokeErrors.length === 0 && (smoke.uiIssues ?? []).length === 0
			? "skipped"
			: smoke.status;
	return {
		status: effectiveStatus,
		...(uiScore !== undefined ? { uiScore } : {}),
		uiIssues: [...new Set(uiIssues)],
		smokeErrors: appSmokeErrors,
	};
}
