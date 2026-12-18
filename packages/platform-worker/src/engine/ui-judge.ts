// 视觉/UX 评审（VLM judge）：版本化 rubric 制品 + 严格 JSON 输出解析 + 提示词构建。
// rubric 本身也是 RSI 制品（ui_judge_rubric），可被提案/配对评估/灰度优化；解析失败抛可读错误。

export const DEFAULT_UI_JUDGE_RUBRIC = `# 界面与体验评审规则（v1）
根据应用需求与截图（第一张为桌面视口，第二张为 375px 窄屏）严格评审，给出 0-5 分：
- 3 分 = 合格可用基线：页面完整、主要功能可见、无布局破损。
- 4 分 = 良好：视觉体系统一，层级/间距/对齐稳定，桌面与窄屏均可用，状态反馈完整。
- 5 分 = 可对外展示：有明确设计感与领域气质，信息呈现克制清晰，细节打磨到位。

评审维度：
1. 布局与层级：信息分组清晰、间距与对齐一致、无重叠/裁切/横向溢出，窄屏无功能丢失。
2. 配色与字体：对比度可读、主色克制统一、字号层级明确，避免花哨渐变、光晕或廉价感。
3. 组件与状态：按钮/表单/表格/弹窗/空态/加载态/错误态完整一致，图标按钮有可理解含义。
4. 内容与信息密度：首屏直接呈现核心任务，中文文案自然具体，无占位假文案或大面积无意义空白。
5. 响应式与可访问性：窄屏主操作可见可用，可点击元素有可访问名称，图片有替代文本。

只输出 JSON，不要 Markdown 围栏或额外解释：
{"score": <0-5 的数字>, "issues": ["具体问题（中文，指出位置/组件与改进建议，最多 5 条）"]}`;

export interface UiJudgeVerdict {
	/** 0-5 分（保留一位小数）。 */
	score: number;
	/** 具体问题列表（最多 5 条，每条 ≤ 200 字符）。 */
	issues: string[];
}

export const DEFAULT_VISUAL_POLISH_PROMPT = `你刚才交付的应用已通过构建与功能校验，但平台对真实渲染结果做了视觉验收，发现以下具体问题（含评分）：\n{{detail}}\n\n请直接修复这些问题并做一轮视觉 polish：\n1. 只改前端样式、布局、组件呈现与文案；不要改动已验证通过的接口路径、数据结构与核心业务逻辑。\n2. 优先解决清单中的布局溢出、对齐/间距不一致、层级混乱、配色/对比度、空态/加载态/错误态不完整、可访问性缺失等问题。\n3. 保持整套界面视觉语言统一（tokens 与组件库主题一致），桌面与 375px 窄屏都可用。\n4. 修复后重新检查改动文件，不要只输出报告。`;

/** Build the in-turn visual polish prompt from concrete review findings. */
export function buildVisualPolishPrompt(input: {
	issues: readonly string[];
	smokeErrors?: readonly string[];
	uiScore?: number;
	template?: string;
}): string {
	const lines: string[] = [];
	if (input.uiScore !== undefined) lines.push(`- 当前视觉评分：${input.uiScore}/5`);
	for (const issue of input.issues.slice(0, 10)) lines.push(`- ${issue}`);
	for (const error of (input.smokeErrors ?? []).slice(0, 6)) {
		if (!input.issues.includes(error)) lines.push(`- 运行错误：${error}`);
	}
	const detail = lines.length > 0 ? lines.join("\n") : "- 页面整体视觉完成度不足，需要提升布局层级、间距与配色质感";
	const template = input.template?.trim() ? input.template.trim() : DEFAULT_VISUAL_POLISH_PROMPT;
	if (template.includes("{{detail}}")) return template.replaceAll("{{detail}}", detail);
	return `${template}\n\n${detail}`;
}

/** Build the system prompt for the VLM judge from a (possibly artifact-overridden) rubric. */
export function buildUiJudgeSystemPrompt(rubric: string): string {
	const trimmed = rubric.trim() === "" ? DEFAULT_UI_JUDGE_RUBRIC : rubric.trim();
	return `${trimmed}\n\n输出必须是一个 JSON 对象，且只包含字段 score（0-5 的数字）与 issues（字符串数组）。`;
}

/** Build the user prompt describing the evaluated app and any deterministic findings. */
export function buildUiJudgeUserPrompt(input: {
	prompt?: string;
	heuristicIssues?: readonly string[];
	imageCount: number;
}): string {
	const lines: string[] = [
		`以下附带了 ${input.imageCount} 张应用截图（按顺序：桌面视口、窄屏 375px）。`,
		"请依据评审规则对界面质量打分并列出最关键的问题。",
	];
	const prompt = input.prompt?.trim();
	if (prompt !== undefined && prompt !== "") {
		lines.push("", `应用需求：${prompt.slice(0, 1200)}`);
	}
	if (input.heuristicIssues !== undefined && input.heuristicIssues.length > 0) {
		lines.push("", `自动布局检查已发现的问题：${input.heuristicIssues.slice(0, 6).join("；")}`);
	}
	return lines.join("\n");
}

function stripCodeFences(text: string): string {
	const fence = /```(?:json)?\s*([\s\S]*?)```/i.exec(text);
	return fence?.[1] ?? text;
}

function clampScore(value: unknown): number {
	const numeric = typeof value === "number" ? value : Number.parseFloat(String(value ?? ""));
	if (!Number.isFinite(numeric)) throw new Error("视觉评审缺少合法 score");
	const clamped = Math.max(0, Math.min(5, numeric));
	return Math.round(clamped * 10) / 10;
}

/** Parse the judge output (tolerates code fences; throws readable error on malformed output). */
export function parseUiJudgeResponse(text: string): UiJudgeVerdict {
	const cleaned = stripCodeFences(text).trim();
	const start = cleaned.indexOf("{");
	const end = cleaned.lastIndexOf("}");
	if (start < 0 || end <= start) throw new Error(`视觉评审返回非 JSON：${cleaned.slice(0, 160)}`);
	let payload: unknown;
	try {
		payload = JSON.parse(cleaned.slice(start, end + 1));
	} catch (error) {
		throw new Error(`视觉评审 JSON 解析失败：${error instanceof Error ? error.message : String(error)}`);
	}
	const record = payload as { score?: unknown; issues?: unknown };
	const score = clampScore(record.score);
	const issues: string[] = [];
	if (Array.isArray(record.issues)) {
		for (const item of record.issues) {
			if (issues.length >= 5) break;
			const textItem = typeof item === "string" ? item : item === null || item === undefined ? "" : String(item);
			const trimmed = textItem.trim();
			if (trimmed !== "") issues.push(trimmed.slice(0, 200));
		}
	}
	return { score, issues };
}
