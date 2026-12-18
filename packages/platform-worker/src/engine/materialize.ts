// Builders for the per-turn materialized agent configuration (ws3 spec §2.4):
// pi models.json (inline provider apiKey, verified against packages/coding-agent docs/models.md
// and core/resolve-config-value.ts) and the workspace AGENTS.md (template system prompt + platform rules).
import type { ProviderApi } from "@nexbuild/platform-shared";
import { buildFrontendSkillsPrompt } from "./frontend-skills.ts";

export interface MaterializeModel {
	modelId: string;
	displayName: string;
	contextWindow: number;
	maxTokens?: number;
	reasoning?: boolean;
	/** false → models.json input 降为 ["text"]，pi 会丢弃 prompt 图片（不支持视觉的模型显式关闭） */
	supportsVision?: boolean;
	/** merged verbatim into every request body by pi (OpenAI-compatible APIs); vLLM thinking toggle rides here */
	samplingParams?: Record<string, unknown>;
	/** pi provider-compat overrides (supportsDeveloperRole / supportsReasoningEffort / ...) */
	compat?: Record<string, unknown>;
}

export interface MaterializeProvider {
	name: string;
	api: ProviderApi;
	baseUrl: string;
	/** decrypted plaintext key; omit when the provider is keyless */
	apiKey?: string;
	models: MaterializeModel[];
}

export interface ModelsJsonModel {
	id: string;
	name: string;
	contextWindow: number;
	maxTokens: number;
	reasoning?: boolean;
	input?: string[];
	samplingParams?: Record<string, unknown>;
	compat?: Record<string, unknown>;
}

export interface ModelsJsonProvider {
	/** display name (optional for pi, kept for admin debugging of the materialized file) */
	name: string;
	baseUrl: string;
	api: string;
	apiKey?: string;
	models: ModelsJsonModel[];
}

export interface ModelsJson {
	providers: Record<string, ModelsJsonProvider>;
}

/** Default per-model output cap when nb_models.params.maxTokens is absent (frozen worker convention). */
export const DEFAULT_MODEL_MAX_TOKENS = 8192;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

export interface MaterializedModelParams {
	maxTokens?: number;
	reasoning?: boolean;
	/** params.supportsVision（默认 true）：false 时 models.json input 降为 ["text"]，pi 丢弃图片输入 */
	supportsVision?: boolean;
	/** pi session thinking level (--thinking); pi maps it to the model dialect (Anthropic budget,
	 * OpenAI reasoning_effort, ...). Ignored by models/dialects that lack the knob. */
	thinkingLevel?: ThinkingLevelParam;
	samplingParams?: Record<string, unknown>;
	compat?: Record<string, unknown>;
}

/** pi session thinking levels (admin params.thinkingLevel); must stay in sync with pi's levels. */
export const THINKING_LEVELS = ["off", "minimal", "low", "medium", "high", "xhigh", "max"] as const;
export type ThinkingLevelParam = (typeof THINKING_LEVELS)[number];

/**
 * nb_models.params (admin-editable JSONB) → pi model fields.
 *
 * thinking toggle (管理台"思考模式"):
 *   - "off" → reasoning:false + samplingParams.chat_template_kwargs.enable_thinking=false
 *     (vLLM/SGLang/llama.cpp honor chat_template_kwargs on the completions dialect; pi merges
 *     samplingParams verbatim into request bodies for openai-completions/openai-responses)
 *   - "on"  → reasoning:true (pi may send reasoning_effort/developer role per compat)
 *   - absent/"default" → keep params.reasoning as-is
 * Explicit params.samplingParams entries win per-key (power-user escape hatch), params.compat
 * passes through untouched. params.supportsVision (default true) gates models.json input: without
 * it pi silently drops prompt images (model.input includes "image" is the wire dialects' gate),
 * so vision-less models must opt out explicitly instead of the platform guessing capabilities.
 */
export function materializeModelParams(raw: Record<string, unknown>, api?: ProviderApi): MaterializedModelParams {
	const out: MaterializedModelParams = {};
	if (typeof raw.maxTokens === "number" && Number.isFinite(raw.maxTokens) && raw.maxTokens > 0) {
		out.maxTokens = Math.floor(raw.maxTokens);
	}
	let reasoning = raw.reasoning === true;
	const sampling: Record<string, unknown> = {};
	const thinking = raw.thinking === undefined ? undefined : raw.thinking === "default" ? "off" : raw.thinking;
	if (thinking === "off") {
		reasoning = false;
		sampling.chat_template_kwargs = { enable_thinking: false };
	} else if (raw.thinking === "on") {
		reasoning = true;
	}
	// 最大思考 token（params.thinkingBudget）：封顶推理占用、给正文留配额。以 OpenAI 兼容网关的两种
	// 常见字段透传（thinking_budget=Qwen/DashScope/SGLang，thinking_token_budget=vLLM），并 clamp 到
	// maxTokens-1024 防止推理吃光输出；显式 samplingParams 同键优先。不支持的协议忽略。
	if (typeof raw.thinkingBudget === "number" && Number.isFinite(raw.thinkingBudget) && raw.thinkingBudget > 0) {
		const ceiling = out.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS;
		const budget = Math.max(0, Math.min(Math.floor(raw.thinkingBudget), ceiling - 1024));
		if (budget > 0) {
			sampling.thinking_budget = budget;
			sampling.thinking_token_budget = budget;
		}
	}
	if (isPlainRecord(raw.samplingParams)) Object.assign(sampling, raw.samplingParams);
	if (Object.keys(sampling).length > 0) out.samplingParams = sampling;
	if (isPlainRecord(raw.compat)) {
		out.compat = { ...raw.compat };
		if (api === "anthropic-messages" && thinking === "off") out.compat.sendThinkingDisabledWhenOff = true;
	} else if (api === "anthropic-messages" && thinking === "off") {
		out.compat = { sendThinkingDisabledWhenOff: true };
	}
	// fine-grained pi thinking level; coarser thinking on/off above still controls reasoning flags
	if (typeof raw.thinkingLevel === "string" && (THINKING_LEVELS as readonly string[]).includes(raw.thinkingLevel)) {
		out.thinkingLevel = raw.thinkingLevel as ThinkingLevelParam;
	}
	if (reasoning) out.reasoning = true;
	out.supportsVision = raw.supportsVision !== false;
	return out;
}

/**
 * pi resolves models.json values: a leading "!" executes a shell command, "$VAR"/"${VAR}"
 * interpolates env vars anywhere in the string, "$$" escapes a literal "$" and "$!" a literal "!".
 * Decrypted keys must be emitted as inert literals.
 */
export function escapeApiKeyLiteral(key: string): string {
	// replacer function avoids the special "$$" replacement pattern in String.replaceAll
	const escaped = key.replaceAll("$", () => "$$");
	return escaped.startsWith("!") ? `$!${escaped.slice(1)}` : escaped;
}

/**
 * The pi engine hands baseUrl straight to the wire client, and each dialect appends its own
 * resource path: openai-completions/responses append "/chat/completions"/"/responses" (so the
 * admin-configured baseUrl must keep its "/v1"), while the Anthropic SDK appends "/v1/messages"
 * itself — a baseUrl ending in "/v1" (e.g. a reverse-proxied vLLM "http://host/vllm_2/v1")
 * would double the prefix and 404 with {"detail":"Not Found"}. Normalize that one dialect only.
 */
export function normalizeAnthropicBaseUrl(api: string, baseUrl: string): string {
	if (api !== "anthropic-messages") return baseUrl;
	return baseUrl.replace(/\/v1\/?$/i, "").replace(/\/+$/, "");
}

export function buildModelsJson(providers: readonly MaterializeProvider[]): ModelsJson {
	const out: Record<string, ModelsJsonProvider> = {};
	for (const provider of providers) {
		const entry: ModelsJsonProvider = {
			name: provider.name,
			baseUrl: normalizeAnthropicBaseUrl(provider.api, provider.baseUrl),
			api: provider.api,
			models: provider.models.map((model) => {
				const json: ModelsJsonModel = {
					id: model.modelId,
					name: model.displayName,
					contextWindow: model.contextWindow,
					maxTokens: model.maxTokens ?? DEFAULT_MODEL_MAX_TOKENS,
					input: model.supportsVision === false ? ["text"] : ["text", "image"],
				};
				if (model.reasoning === true) json.reasoning = true;
				if (model.samplingParams !== undefined && Object.keys(model.samplingParams).length > 0) {
					json.samplingParams = model.samplingParams;
				}
				if (model.compat !== undefined && Object.keys(model.compat).length > 0) json.compat = model.compat;
				return json;
			}),
		};
		if (provider.apiKey !== undefined && provider.apiKey !== "") {
			entry.apiKey = escapeApiKeyLiteral(provider.apiKey);
		}
		out[provider.name] = entry;
	}
	return { providers: out };
}

export function renderModelsJson(providers: readonly MaterializeProvider[]): string {
	return `${JSON.stringify(buildModelsJson(providers), null, 2)}\n`;
}

/** Platform rules appended to every template system prompt (admin console text stays authoritative above). Chinese per ws3 spec §2.4. */
export const PLATFORM_RULES_MARKDOWN = `## 平台规则（NexBuild 强制）

> **写盘强制（最高优先级）**：所有代码必须通过 write/edit 工具写入文件才能生效。在回复正文中
> 粘贴完整代码文件（不调用写工具）属于无效输出——零文件写入的回合会被平台判定失败并强制重做。
> 长代码宁可拆成多次 write，也不要作为文本输出。

1. 所有文件读写与命令执行必须留在当前工作区内；访问工作区之外的路径会被平台拦截。
2. 禁止危险命令，命中即拦截：对根/家目录的 rm、mkfs、dd of=/dev/*、shutdown/reboot、docker/podman/kubectl、ssh/scp、sudo、curl/wget 下载内容管道进 shell、crontab、防火墙修改、git push、npm login/publish 等。
3. npm 使用平台配置的 registry（工作区 .npmrc，默认国内镜像源）；不要修改 npm 全局配置，不要登录或发布包。
4. 前端产物必须能通过 \`vite build\` 构建。vite.config 中请使用 \`base: process.env.VITE_BASE ?? "/"\`（平台发布时注入相对 base \`./\`，使产物前缀无关）；路由用 \`HashRouter\`，以便已发布应用在任意反代子路径下都能直接刷新/深链。
5. 项目布局约定：单页应用源码放在工作区根目录；前后端分离模板将前端放在 frontend/、后端放在 backend/。
6. 需求澄清要实事求是，按“信息差距”决定问不问，不要臆测需求，也不要机械照单全问：
    - 开工前先盘点需求已经给出了什么（目的、场景、谁来用、数据形态、现状做法）。信息完整、
      或缺口能用合理默认值兜住、看预览后低成本修正的，就直接开工，不要为了提问而提问。
    - 只对“推不出来、且答错代价大”的缺口提问。常见缺口参考（按需取用，不是必答清单）：
      a) 给谁用：只有用户自己 / 多人分账号 / 客户或外人自己操作 —— 决定账号体系，推错返工最贵；
      b) 现状与样例：这件事现在怎么做的、一条真实记录长什么样 —— 需求含糊时价值最高；
      c) 第一版最重要的产出 —— 需求宽泛时防止用力偏方向。
    - 页面清单、数据字段、数据库、登录接口等实现细节永远不要问用户，由你推导决定。
    - 提问必须用 ask_user 且全部选项化，一次问完，最多一轮；问完先复述你的理解让用户确认再开工。
7. 禁止读取、打印或外传环境变量与任何凭据；禁止访问平台内部地址（数据库、redis、管理 API）。
8. 不要修改或删除 AGENTS.md、.pi-agent/、.pi-home/、.sessions/ 等平台管理的文件与目录。
9. 完成任务后，用简短中文说明改动内容与验证方式。
10. 骨架只是起点：示例页、示例路由、示例接口与用不到的文件应按实际需求删除或改写，
    最终工作区的文件集合必须与实际应用匹配，不要原样保留骨架的全部文件。
11. 依赖由平台后台预装：若工作区存在 .nb-deps-pending 标记或 node_modules 缺失，构建命令可能
    暂时失败；不要主动 sleep 或循环等待，先继续完成代码写入，最后只执行一次构建验证；若此时依赖仍未就绪，
    退出当前验证并在下一轮重试，不要自行执行 npm install（预装完成标记会自动消失）。
12. 轮末平台会强制执行 npm run build 编译门并负责最终校验。完成代码后不要自行重复执行完整 build、typecheck 或启动服务；只需检查关键文件和接口引用，平台会在收尾阶段统一构建并在失败时给出修复轮。
13. 优先复用骨架已有页面与接口实现需求（如 CRUD 列表页直接在示例页上改写），只有无法复用时才新建
    页面/路由/表，以控制输出规模与回合数。
14. 互不依赖的多个文件写入/编辑应在同一回合并行发出工具调用，减少模型往返轮次。
15. 所有后端连通性探测必须可恢复：失败后自动指数退避重试（2s/4s/8s…上限 30s），并提供手动重试入口，
    禁止一次性失败横幅永久固化；失败文案需区分平台层不可达（409/502/503/网络错误，应自动重试并在
    恢复后自动消失）与业务接口错误（404/其他 4xx/5xx，应展示具体状态码或错误信息）。骨架
    frontend/src/hooks/useBackendHealth.ts 与 src/components/BackendHealthBanner.tsx 是参考实现，直接复用或照此编写。
16. 引擎已预装以下能力扩展，按需使用以提升质量与效率：
    - 联网查证（pi-web-access）：涉及第三方库用法/版本兼容/API 变更时，先查官方文档再写代码，
      不要凭记忆猜测；实现完成后可用它交叉验证关键 API。
    - 并行子代理（pi-subagents）：相互独立的调研/多方案设计/批量重复性修改可委派并行子代理，
      缩短总耗时；强依赖前序结果的串行任务不要并行。
    - 浏览器自测（pi-agent-browser-native）：前端页面完成后可用无头浏览器打开预览地址自测
      渲染与交互、截图确认，再宣告完成；不要对每个小改动都开浏览器（控制耗时）。
    - 检查点回滚（pi-rewind）：每回合开始前自动建立代码快照；大改动失败后可回滚到检查点重做，
      不要手动操作 git stash。
    - MCP 工具（pi-mcp-adapter）：若工作区存在 .mcp.json，其中配置的工具按需加载；使用前先
      查看可用工具列表，不要假设某个 MCP 工具一定存在。
17. 使用麦克风/语音识别/摄像头/定位前先检查运行环境，并给出准确提示与手动替代（文本输入、文件上传）：
    - \`window.isSecureContext\` 为 false（内网 HTTP 地址等）时，不要发起调用，提示"需通过 HTTPS 访问"；
    - 平台内嵌预览是隔离沙箱，这些能力会被浏览器拦截，提示"请独立打开预览后再授权"，不要说成用户拒绝；
    - 只有 SpeechRecognition 的 \`not-allowed\` 或 getUserMedia 的 \`NotAllowedError\` 才提示检查站点权限，
      \`service-not-allowed\`、\`audio-capture\`、\`network\` 需分别说明原因；
    - 出现致命错误后停止自动重启识别并复位按钮/计时状态，不要在 onend 中无限重试。
18. 每个预览服务的日志写入工作区 \`.nb-preview-logs/<预览ID>.log\`，\`.nb-preview.log\` 为当前预览日志。
    实时与历史版本预览都写入当前工作区，包含启动/停止、前后端 stdout/stderr、浏览器脚本错误、资源加载失败、
    未捕获 Promise 与接口异常，并标记时间、预览 ID 与代码来源。每个文件保留最近 1MB，停止后仍保留。
    用户反馈预览报错、白屏、点击无响应或接口异常时，先读取反馈中指定的实例日志（未指定时读
    \`.nb-preview.log\`）定位真实错误，再修复对应代码；不要修改或删除这些平台日志。`;

export interface AgentsMdOverrides {
	/** 覆盖内置 PLATFORM_RULES_MARKDOWN（artifact kind=platform_rules）；缺省用内置常量。 */
	platformRules?: string;
	/** 覆盖构建出的前端工作流与 skills 正文；缺省调用 buildFrontendSkillsPrompt()。 */
	frontendPrompt?: string;
}

export function buildAgentsMd(systemPrompt: string | null | undefined, overrides: AgentsMdOverrides = {}): string {
	const head =
		typeof systemPrompt === "string" && systemPrompt.trim() !== "" ? systemPrompt.trim() : "（未配置模板系统提示词）";
	const rules = overrides.platformRules?.trim() ? overrides.platformRules : PLATFORM_RULES_MARKDOWN;
	const frontendPrompt = overrides.frontendPrompt ?? buildFrontendSkillsPrompt();
	return `${head}\n\n${rules}\n\n${frontendPrompt}`;
}
