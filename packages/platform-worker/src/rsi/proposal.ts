// 候选提案契约（RSI）：构建提案 prompt、校验并解析 LLM 的结构化 JSON 输出。
// 白名单限制候选只能触碰策略制品（prompt/规则/工作流/skills），不得改评测集、评分器或源码。
import { parseSkeletonArtifact } from "../engine/skeleton-artifact.ts";
import { parseVerifierRule } from "../engine/verifier.ts";
import type { FailureCluster } from "./cluster.ts";
import type { ReusableCodeCandidate } from "./code-assets.ts";

export const MAX_PROPOSAL_PATCHES = 2;
export const MAX_PATCH_CONTENT_CHARS = 20_000;

/** Allowed artifact kinds for RSI candidate patches (whitelist; everything else is rejected). */
const ALLOWED_KIND =
	/^(platform_rules|frontend_workflow|frontend_skill:[a-z0-9-]+|template_system_prompt:[a-z0-9-]+|template_scaffold_prompt:[a-z0-9-]+|repair_prompt:(?:build|validation)|nudge_prompt:skeleton_(?:first|final)|recovery_prompt|planning_prompt|self_review_prompt|modify_prompt|visual_polish_prompt|ui_judge_rubric|fix_playbook|model_params_policy|skeleton:[a-z0-9-]+|verifier_rule:[a-z0-9-]+)$/;

export function isAllowedPatchKind(kind: string): boolean {
	return ALLOWED_KIND.test(kind);
}

export interface ProposedPatch {
	kind: string;
	content: string;
	rationale: string;
	expectedMetric?: string;
}

export interface ParsedProposal {
	summary: string;
	patches: ProposedPatch[];
}

/** Extract the first JSON object from a model reply (tolerates fenced code blocks). */
export function extractJsonObject(text: string): unknown {
	const fenced = text.match(/```(?:json)?\s*([\s\S]*?)```/i);
	if (fenced !== null) {
		try {
			return JSON.parse(fenced[1].trim());
		} catch {
			// fall through to brace scanning
		}
	}
	const start = text.indexOf("{");
	const end = text.lastIndexOf("}");
	if (start === -1 || end === -1 || end <= start) throw new Error("回复中未找到 JSON 对象");
	return JSON.parse(text.slice(start, end + 1));
}

/** Validate and normalize a proposal response; throws with a readable reason on invalid output. */
export function parseProposalResponse(text: string): ParsedProposal {
	const raw = extractJsonObject(text);
	if (typeof raw !== "object" || raw === null) throw new Error("提案 JSON 不是对象");
	const record = raw as Record<string, unknown>;
	const summary = typeof record.summary === "string" ? record.summary.trim() : "";
	const rawPatches = record.patches;
	if (!Array.isArray(rawPatches) || rawPatches.length === 0) throw new Error("提案缺少 patches");
	const patches: ProposedPatch[] = [];
	for (const item of rawPatches.slice(0, MAX_PROPOSAL_PATCHES)) {
		if (typeof item !== "object" || item === null) continue;
		const entry = item as Record<string, unknown>;
		const kind = typeof entry.kind === "string" ? entry.kind.trim() : "";
		const content = typeof entry.content === "string" ? entry.content : "";
		const rationale = typeof entry.rationale === "string" ? entry.rationale.trim() : "";
		if (!isAllowedPatchKind(kind)) {
			throw new Error(`候选制品 kind 不在白名单内：${JSON.stringify(kind)}`);
		}
		if (content.trim() === "") throw new Error(`候选 ${kind} 内容为空`);
		if (content.length > MAX_PATCH_CONTENT_CHARS) {
			throw new Error(`候选 ${kind} 超过最大长度 ${MAX_PATCH_CONTENT_CHARS}（${content.length}）`);
		}
		validatePatchContent(kind, content);
		patches.push({
			kind,
			content,
			rationale: rationale === "" ? "未提供理由" : rationale,
			...(typeof entry.expectedMetric === "string" && entry.expectedMetric.trim() !== ""
				? { expectedMetric: entry.expectedMetric.trim() }
				: {}),
		});
	}
	if (patches.length === 0) throw new Error("提案没有有效 patches");
	return { summary: summary === "" ? "根据失败聚类生成的策略补丁" : summary, patches };
}

export interface ArtifactExcerpt {
	kind: string;
	version: number | null;
	content: string;
}

/** Kind-specific content validation for structured artifacts (JSON shapes). */
export function validatePatchContent(kind: string, content: string): void {
	if (kind === "model_params_policy") {
		let parsed: unknown;
		try {
			parsed = JSON.parse(content);
		} catch {
			throw new Error("model_params_policy 必须是合法 JSON");
		}
		if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
			throw new Error("model_params_policy 必须是 JSON 对象");
		}
		return;
	}
	if (kind.startsWith("skeleton:")) {
		// parseSkeletonArtifact throws readable errors; also bound file count.
		const parsed = parseSkeletonArtifact(content);
		if (Object.keys(parsed.files).length > 50) throw new Error("skeleton 候选最多新增 50 个文件");
		return;
	}
	if (kind.startsWith("verifier_rule:")) {
		const rule = parseVerifierRule(kind, content);
		if (rule.mode === "enforce") {
			throw new Error("RSI 提案的 verifier_rule 必须使用 mode=shadow（先 shadow 观察，再人工升级 enforce）");
		}
	}
}

export interface ProposalPromptInput {
	clusters: readonly FailureCluster[];
	artifacts: readonly ArtifactExcerpt[];
	allowedKinds: readonly string[];
	/** 从近期成功项目提炼出的可复用代码候选（用于 skeleton:<key> 提案）。 */
	codeCandidates?: readonly ReusableCodeCandidate[];
}

const SYSTEM_PROMPT = `你是 NexBuild 平台的生成策略优化器。你的任务是根据线上失败聚类，提出最小的策略制品补丁来提升生成一次通过率。
硬性约束：
1. 只能修改允许的制品（kind 白名单）：补丁的 content 是完整替换正文，不是 diff；保持原语言（中文）与原有结构。
2. 修改必须最小化：只增补/修正与失败簇直接相关的规则，不得删除既有平台安全约束、构建约束或写盘强制规则。
3. 不要提出无法通过评估验证的空泛建议；每处修改要在 rationale 说明针对的失败签名，expectedMetric 说明预期改善的指标。
4. 只输出 JSON（不要 Markdown 代码围栏外的解释），格式：
{"summary":"一句话","patches":[{"kind":"platform_rules","content":"完整新正文","rationale":"理由","expectedMetric":"预期指标"}]}
5. patches 最多 ${MAX_PROPOSAL_PATCHES} 条；单条 content 不超过 ${MAX_PATCH_CONTENT_CHARS} 字符。
6. 特殊制品格式：
   - repair_prompt:build|validation、nudge_prompt:skeleton_first|final：纯文本提示，可用 {{detail}} 占位符表示错误详情。
   - planning_prompt（首轮开工前计划）、self_review_prompt（交付前自查）、modify_prompt（多轮修改约束）：纯文本阶段提示；默认未启用，提案后经评估再生效。
   - ui_judge_rubric：Markdown 评审规则文本（视觉/UX 评分标准与输出 JSON 约定）；用于评测期 VLM 截图评分，内容不得要求输出非 JSON。
   - visual_polish_prompt：轮末视觉验收发现问题时自动追问模型的 polish 提示模板，可用 {{detail}} 占位具体问题清单。
   - fix_playbook：Markdown 修复要点清单（按失败签名归纳，供后续修复轮参考）。
   - model_params_policy：JSON对象 {"paramRules":[{"onFailure":["NO_OUTPUT"],"params":{"thinking":"off","maxTokens":32768}}],"upstreamRetry":{"enabled":true,"maxRetries":1,"backoffMs":2000,"fallbackModel":true},"routing":{"enabled":false,"minSamples":4,"explorationBonus":0.1}}。
   - skeleton:<key>：JSON对象 {"files":{"相对路径":"文件内容"}}（仅新增/覆盖小型共享文件，≤50 个）。若提供了可复用代码候选，可将其泛化为与领域无关的通用组件/工具/请求封装后提议（去除具体业务名、路由与接口路径硬编码），无效候选不要强行采用。
   - verifier_rule:<id>：JSON对象 {"type":"require-file|forbid-pattern|require-pattern","path":"...","glob":"...","pattern":"正则","message":"...","mode":"shadow"}；提案必须 mode=shadow，用于拦截逃逸缺陷。`;

/** Build the pinned proposal prompt (system + user). */
export function buildProposalPrompt(input: ProposalPromptInput): { system: string; user: string } {
	const clusterLines = input.clusters.map(
		(cluster, index) =>
			`${index + 1}. [${cluster.signature}] code=${cluster.code ?? "?"} count=${cluster.count} samples=${JSON.stringify(cluster.sampleErrors.slice(0, 2))}`,
	);
	const artifactBlocks = input.artifacts.map((artifact) => {
		const excerpt =
			artifact.content.length > 6000
				? `${artifact.content.slice(0, 6000)}\n…(截断，共 ${artifact.content.length} 字符)`
				: artifact.content;
		return `### kind=${artifact.kind} (version=${artifact.version ?? "builtin"})\n${excerpt}`;
	});
	const candidateBlocks = (input.codeCandidates ?? []).map((candidate) => {
		const excerpt =
			candidate.content.length > 2500 ? `${candidate.content.slice(0, 2500)}\n…(截断)` : candidate.content;
		return `#### ${candidate.path}（出现于 ${candidate.projects} 个成功项目）\n${excerpt}`;
	});
	const user = [
		"近 7 天失败聚类（按频次排序）：",
		clusterLines.join("\n"),
		"",
		`允许修改的制品 kind 白名单：${input.allowedKinds.join(", ")}`,
		"",
		...(candidateBlocks.length > 0
			? ["来自近期成功项目的可复用代码候选（可泛化为 skeleton 共享组件/工具）：", candidateBlocks.join("\n\n"), ""]
			: []),
		"当前生效的策略制品正文：",
		artifactBlocks.join("\n\n"),
		"",
		"请输出 JSON 提案。",
	].join("\n");
	return { system: SYSTEM_PROMPT, user };
}
