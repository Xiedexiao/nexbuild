// 生成质量评测契约（RSI 飞轮）：case 定义、运行结果与比较门槛。纯类型 + 常量，浏览器无关。

export type SmokeExpectation = "required" | "optional" | "skip";

/** Evaluation mode: generate from scratch, modify an existing skeleton app, or repair a broken build. */
export type EvalCaseMode = "generate" | "modify" | "repair";

/** Code-level assertion evaluated through the verifier rule engine (pattern matched in matched files). */
export interface EvalPatternAssertion {
	/** relative glob (e.g. "backend/src/**\/*.ts"); undefined = scan all source files. */
	glob?: string;
	pattern: string;
	message?: string;
}

/** 接口行为验收（黑盒 HTTP）：在评测预览启动后对后端做确定性断言。 */
export interface EvalApiCheck {
	method?: "GET" | "POST" | "PUT" | "PATCH" | "DELETE";
	/** 以 / 开头的路径（如 /api/tasks）。 */
	path: string;
	/** JSON 请求体（POST/PUT/PATCH）。 */
	body?: unknown;
	/** 期望状态码；缺省要求 2xx。 */
	expectStatus?: number;
	/** 期望响应文本包含的子串（如创建后的任务标题）。 */
	expectText?: string;
}

export interface EvalCaseChecks {
	/** 静态契约校验是否作为失败门（default true）。 */
	validate: boolean;
	/** 构建门是否作为失败门（default true；无构建目标按失败计）。 */
	build: boolean;
	/** 浏览器冒烟期望：required 失败即失败；optional 只记录不失败；skip 不运行。 */
	smoke: SmokeExpectation;
	/** 任何命中此列表的失败签名都直接判失败（如回归拦截特定错误）。 */
	forbidSignatures?: string[];
	/** 行为/代码断言：必需存在的文件（工作区相对路径）。 */
	requireFiles?: string[];
	/** 必须命中至少一次的代码模式（如新增字段、保留旧路由）。 */
	requirePatterns?: EvalPatternAssertion[];
	/** 命中则失败的代码模式（如残留损坏引用）。 */
	forbidPatterns?: EvalPatternAssertion[];
	/** 接口行为验收（需要评测环境提供 runSmoke 预览服务）。 */
	apiChecks?: EvalApiCheck[];
}

export interface EvalCase {
	id: string;
	/** seed = 手工固定用例；mined = 由线上失败沉淀而来的回归用例。 */
	source: "seed" | "mined";
	/** 评估模式；缺省 = generate（从零生成）。modify = 在骨架上做多轮修改，repair = 一次性修复带构建错误的骨架。 */
	mode?: EvalCaseMode;
	/** repair 模式的默认破坏配方（由 prepareEvalWorkspace 应用）。 */
	repairSetup?: "broken-import";
	prompt: string;
	templateKey: string;
	/** 播种的骨架 key；null = 不播种（纯文件评测）。 */
	skeletonKey?: string | null;
	checks: EvalCaseChecks;
	maxRepairRounds: number;
	/** 单次构建门超时（毫秒，默认 8 分钟）。 */
	buildTimeoutMs?: number;
}

/** 策略制品覆盖集合：artifact kind -> 候选内容（缺省即内置/基线内容）。 */
export interface EvalVariantBundle {
	overrides: Record<string, string>;
}

export interface EvalCaseRunResult {
	caseId: string;
	variant: "baseline" | "candidate";
	repetition: number;
	passed: boolean;
	checks: {
		validate: boolean;
		build: boolean;
		smoke: "passed" | "failed" | "skipped" | "not-run";
	};
	repairRounds: number;
	inputTokens: number;
	outputTokens: number;
	durationMs: number;
	failureSignature?: string;
	error?: string;
	/** 界面启发式/VLM 评分 (0-5)；仅在 runSmoke 提供 uiScore 时填充。 */
	uiScore?: number;
	/** 界面/可访问性/视觉评审发现。 */
	uiIssues?: string[];
}

export function evalBundle(overrides: Record<string, string> = {}): EvalVariantBundle {
	return { overrides };
}
