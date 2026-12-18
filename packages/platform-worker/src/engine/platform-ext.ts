// NexBuild platform extension — loaded into every pi engine process via `-e` (ws3 spec §2.10).
// Runs INSIDE the pi CLI process (jiti loads the compiled .js or this .ts directly), so it must
// stay dependency-free at runtime: only node builtins and ./guards.ts. All pi imports are
// type-only and erased at compile time.
//
// Responsibilities:
// 1. ask_user tool → ctx.ui.select/confirm/input → extension_ui_request over the RPC wire. The
//    worker recognizes its own dialogs by the NB_ASK_TITLE_PREFIX marker in the title; everything
//    else (technical permission prompts) is auto-approved by the worker.
// 2. tool_call guards: file paths must stay inside the workspace; bash commands pass the blacklist.
//    Blocks are reported to the timeline via a prefixed ctx.ui.notify (fire-and-forget).
// 3. project_trust: workspaces are platform-managed, so trust is granted without prompting.

import { existsSync } from "node:fs";
import { join } from "node:path";
import type { TSchema } from "@earendil-works/pi-ai";
import type { ExtensionAPI } from "@earendil-works/pi-coding-agent";
import {
	checkBashCommand,
	checkPathInsideWorkspace,
	GUARDED_PATH_TOOLS,
	NB_ASK_TITLE_PREFIX,
	NB_POLICY_NOTIFY_PREFIX,
} from "./guards.ts";
import { isLazyCodeDump, LAZY_OUTPUT_STEER } from "./lazy-output.ts";

// Mirrors DEPS_PENDING_MARKER in ./scaffold.ts (kept literal here: this extension must stay
// dependency-free and cannot import the worker's scaffold module).
const DEPS_PENDING_MARKER = ".nb-deps-pending";
const NPM_INSTALL_PATTERN = /\bnpm\s+(?:install|i|ci)\b/i;
// node_modules is a platform-managed symlink to the shared golden tree; deleting or
// reinstalling it caused multi-minute wasted reinstalls and races with the preinstall.
const RM_NODE_MODULES_PATTERN = /\brm\s+(-[a-z]+\s+)*[^|\n;]*node_modules\b/i;

interface AskUserInput {
	question: string;
	options?: string[];
	kind: "select" | "confirm" | "input";
}

const NO_RESPONSE_TEXT = "（用户未响应，采用默认：请按你的最佳判断继续完成任务）";

const askUserParameters = {
	type: "object",
	properties: {
		question: {
			type: "string",
			description: "The question to show the user. Ask one focused question at a time.",
		},
		options: {
			type: "array",
			items: { type: "string" },
			description: "Choices for kind=select (2-6 short options). Omit for confirm/input.",
		},
		kind: {
			type: "string",
			enum: ["select", "confirm", "input"],
			description: "select = pick from options, confirm = yes/no, input = free-form text.",
		},
	},
	required: ["question", "kind"],
	additionalProperties: false,
} as unknown as TSchema;

export default function nexbuildPlatformExtension(pi: ExtensionAPI): void {
	// Platform-managed workspaces are trusted by definition; never prompt (RPC mode has no TUI).
	pi.on("project_trust", async () => ({ trusted: "yes" as const }));

	// Lazy-dump steering (see lazy-output.ts): when an assistant message pastes substantial code
	// as plain text without a single tool call, queue a steer message immediately instead of
	// letting the round burn down to the runner's round-end NO_OUTPUT nudge. At most once per
	// agent turn — a model ignoring the first steer will ignore the second, and unbounded nudges
	// would loop the conversation.
	let lazySteeredThisTurn = false;
	pi.on("turn_start", () => {
		lazySteeredThisTurn = false;
	});
	pi.on("message_end", async (event, ctx) => {
		if (lazySteeredThisTurn) return undefined;
		const message = (event as { message?: { role?: unknown; content?: unknown } }).message;
		if (message === undefined || !isLazyCodeDump(message)) return undefined;
		lazySteeredThisTurn = true;
		ctx.ui.notify(`${NB_POLICY_NOTIFY_PREFIX} 检测到粘贴代码未落盘，已注入写盘纠正提示`, "warning");
		pi.sendUserMessage(LAZY_OUTPUT_STEER, { deliverAs: "steer" });
		return undefined;
	});

	pi.registerTool({
		name: "ask_user",
		label: "Ask User",
		description:
			"Ask the user a question and wait for the answer. Use it whenever a product decision, " +
			"missing requirement, or preference is needed. kind=select requires 2-6 options.",
		promptSnippet: "ask_user: ask the user a question (select/confirm/input) when a decision is needed",
		parameters: askUserParameters,
		async execute(_toolCallId, params, _signal, _onUpdate, ctx) {
			const input = params as Partial<AskUserInput>;
			const question =
				typeof input.question === "string" && input.question.trim() !== ""
					? input.question.trim()
					: "请确认下一步操作";
			const title = `${NB_ASK_TITLE_PREFIX} ${question}`;
			let answerText: string;
			if (input.kind === "select") {
				const options = Array.isArray(input.options) ? input.options.filter((o) => typeof o === "string") : [];
				const selected = await ctx.ui.select(title, options.length > 0 ? options : ["继续"]);
				answerText = selected === undefined ? NO_RESPONSE_TEXT : selected;
			} else if (input.kind === "confirm") {
				const confirmed = await ctx.ui.confirm(title, question);
				answerText = confirmed ? "是（用户已确认）" : "否（用户拒绝）";
			} else {
				const value = await ctx.ui.input(title, "请输入…");
				answerText = value === undefined || value.trim() === "" ? NO_RESPONSE_TEXT : value.trim();
			}
			return {
				content: [{ type: "text" as const, text: `用户回答：${answerText}` }],
				details: { question, kind: input.kind ?? "input", answer: answerText },
			};
		},
	});

	pi.on("tool_call", async (event, ctx) => {
		const toolName = event.toolName;
		const input = (event as { input?: unknown }).input as Record<string, unknown> | undefined;

		if (GUARDED_PATH_TOOLS.includes(toolName) && typeof input?.path === "string") {
			const verdict = checkPathInsideWorkspace(input.path, ctx.cwd);
			if (verdict !== null) {
				ctx.ui.notify(
					`${NB_POLICY_NOTIFY_PREFIX} ${verdict.reason} (tool=${toolName}, path=${input.path})`,
					"warning",
				);
				return { block: true, reason: verdict.reason };
			}
		}

		if (toolName === "bash" && typeof input?.command === "string") {
			const verdict = checkBashCommand(input.command);
			if (verdict !== null) {
				const snippet = input.command.length > 120 ? `${input.command.slice(0, 120)}…` : input.command;
				ctx.ui.notify(`${NB_POLICY_NOTIFY_PREFIX} ${verdict.reason} (command=${snippet})`, "warning");
				return { block: true, reason: verdict.reason };
			}
			// node_modules is a platform-managed symlink to the shared golden tree; deleting or
			// reinstalling it caused multi-minute wasted reinstalls and races with the preinstall.
			if (RM_NODE_MODULES_PATTERN.test(input.command)) {
				const reason =
					"node_modules 由平台以符号链接托管：禁止删除或重装；新增依赖直接修改 package.json 后单次 npm install";
				const snippet = input.command.length > 120 ? `${input.command.slice(0, 120)}…` : input.command;
				ctx.ui.notify(`${NB_POLICY_NOTIFY_PREFIX} ${reason} (command=${snippet})`, "warning");
				return { block: true, reason };
			}
			// While the platform's background dependency preinstall is materializing node_modules,
			// a concurrent self-install races it (two writers on one tree, I/O contention on slow
			// mounts). Make the model wait-retry its build instead of installing itself.
			if (NPM_INSTALL_PATTERN.test(input.command) && existsSync(join(ctx.cwd, DEPS_PENDING_MARKER))) {
				const reason = "平台依赖预装进行中：请先继续完成代码写入，不要等待或自行安装依赖，最后再做一次构建验证";
				const snippet = input.command.length > 120 ? `${input.command.slice(0, 120)}…` : input.command;
				ctx.ui.notify(`${NB_POLICY_NOTIFY_PREFIX} ${reason} (command=${snippet})`, "warning");
				return { block: true, reason };
			}
		}

		return undefined;
	});
}
