// 恢复/修复提示构建（RSI 制品化）：默认文本与现有硬编码保持一致；制品文本可含 {{detail}}
// 占位符（未包含时把 detail 追加到末尾）。fix_playbook 作为参考要点注入到修复提示末尾（限长）。
import { truncateSummary } from "@nexbuild/platform-shared";

/** 修复手册注入上限（字符），避免把系统上下文撑爆。 */
export const FIX_PLAYBOOK_LIMIT = 3000;

/** 制品内使用的详情占位符。 */
export const DETAIL_PLACEHOLDER = "{{detail}}";

export function buildTemplatePrompt(template: string, detail: string): string {
	if (template.includes(DETAIL_PLACEHOLDER)) {
		return template.split(DETAIL_PLACEHOLDER).join(detail);
	}
	return `${template.trim()}\n\n${detail}`;
}

export function appendFixPlaybook(prompt: string, playbook: string | undefined | null): string {
	const trimmed = playbook?.trim() ?? "";
	if (trimmed === "") return prompt;
	return `${prompt}\n\n【历史修复要点（已验证的修复手册，仅作参考）】\n${truncateSummary(trimmed, FIX_PLAYBOOK_LIMIT)}`;
}

/** 默认构建修复提示中的详情部分（与原 buildGateRepairPrompt 的语义保持一致）。 */
export function defaultBuildRepairDetail(errorTail: string): string {
	const tail =
		errorTail.trim() === "" ? "（构建命令未输出错误详情，请先在工作区手动执行 npm run build 查看报错）" : errorTail;
	return [
		"构建错误摘要（可能截断，stderr 在前）：",
		tail,
		"请修复代码使构建恢复通过：在 package.json 所在目录（工作区根目录或 frontend/）重新执行 npm run build 并确保成功。",
		"只修复构建问题并把修改写入文件即可；不要提交代码、不要部署、不要启动开发服务器、不要修改构建配置脚本。",
	].join("\n");
}

export const DEFAULT_BUILD_REPAIR_TEMPLATE = [
	"【平台编译门：本轮收尾的 npm run build 失败，平台要求你立即修复】",
	DETAIL_PLACEHOLDER,
].join("\n");

/** 构建轮修复提示：制品 template 优先，playbook 追加在末尾。 */
export function buildBuildRepairPrompt(options: {
	errorTail: string;
	template?: string | null;
	playbook?: string | null;
}): string {
	const detail = defaultBuildRepairDetail(options.errorTail);
	const template = options.template?.trim() ? options.template : DEFAULT_BUILD_REPAIR_TEMPLATE;
	return appendFixPlaybook(buildTemplatePrompt(template, detail), options.playbook);
}

/** 默认静态契约修复提示的详情部分。 */
export function defaultValidationDetail(problems: readonly string[]): string {
	const list = problems.map((problem) => `- ${problem}`).join("\n");
	return [
		"静态契约校验问题列表：",
		list,
		"请补齐缺失的 index.html 或 index.html 中引用的本地文件（脚本/样式/静态资源），确保工作区可通过平台静态契约校验。",
		"只修复契约问题并把修改写入文件即可；不要提交代码、不要部署、不要启动开发服务器、不要修改平台管理的文件。",
	].join("\n");
}

export const DEFAULT_VALIDATION_REPAIR_TEMPLATE = [
	"【平台静态校验：本轮收尾的静态契约校验失败，平台要求你立即修复】",
	DETAIL_PLACEHOLDER,
].join("\n");

/** 静态契约校验失败后的修复提示。 */
export function buildValidationRepairPrompt(options: {
	problems: readonly string[];
	template?: string | null;
	playbook?: string | null;
}): string {
	const detail = defaultValidationDetail(options.problems);
	const template = options.template?.trim() ? options.template : DEFAULT_VALIDATION_REPAIR_TEMPLATE;
	return appendFixPlaybook(buildTemplatePrompt(template, detail), options.playbook);
}

/** 骨架轮未写入任何文件时的推进提示（first/final 两档），制品化后由 artifact 覆盖。 */
export const DEFAULT_SKELETON_NUDGE_FIRST = [
	"【平台校验：上一轮未写入任何文件，任务未完成】",
	"现在必须立即用写文件工具（write/edit）把业务代码真正落盘，禁止只输出计划或分析：",
	"1. 数据表：在 backend/src/db.ts 建齐所需表；2. 后端接口：在 backend/src/routes/ 新增路由并在 server.ts 挂载；",
	"3. 前端页面：在 frontend/src/pages/ 实现业务页面（用骨架自带的组件库），在 App.tsx 注册路由与菜单，接口调用走 src/api/；",
	"4. 完成后用 read 自查关键文件，再简短总结。",
].join("\n");

export const DEFAULT_SKELETON_NUDGE_FINAL = [
	"【平台最后警告：你已经连续两轮没有写入任何文件，下一轮是最后一次机会】",
	"不要再输出分析、计划或代码文本——那些不会被保存。从现在开始只做一件事：",
	"逐个调用 write 工具把文件写入磁盘，写完一个再写下一个，顺序如下：",
	"1. backend/src/db.ts（建表）；2. backend/src/routes/*.ts + server.ts（接口）；",
	"3. frontend/src/pages/*.tsx（页面）；4. frontend/src/App.tsx（路由与菜单）。",
	"全部写完后用 bash 运行一次构建验证，再简短总结。若本轮仍无文件写入，本次生成将直接失败。",
].join("\n");

export const DEFAULT_RECOVERY_PROMPT =
	"（系统恢复通知）上一轮生成因 worker 重启被中断。请检查工作区当前状态，从中断处继续完成用户最后一条消息提出的任务；不要重复已完成的修改，先用简短说明告知你的恢复计划。";

export function buildNudgePrompt(options: {
	first: boolean;
	firstTemplate?: string | null;
	finalTemplate?: string | null;
}): string {
	if (options.first) {
		return options.firstTemplate?.trim() ? options.firstTemplate : DEFAULT_SKELETON_NUDGE_FIRST;
	}
	return options.finalTemplate?.trim() ? options.finalTemplate : DEFAULT_SKELETON_NUDGE_FINAL;
}

export function buildRecoveryPrompt(template?: string | null): string {
	return template?.trim() ? template : DEFAULT_RECOVERY_PROMPT;
}
