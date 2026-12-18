// Lazy-output detection (platform rule enforcement aid). A weak model may paste complete code
// files as plain text into its reply without ever calling write/edit — the runner's round-end
// NO_OUTPUT nudge only fires after the whole round settles, burning the round. The engine-side
// extension runs this detector on every assistant message and steers the model back to real
// tool use at the FIRST dump. Dependency-free like platform-ext (loaded via jiti in pi).

/** Structural subset of a pi assistant message — avoids coupling the detector to a pi package version. */
export interface LazyCheckMessage {
	role?: unknown;
	content?: unknown;
}

/**
 * Code-shaped line heuristics. Deliberately broad: an explanatory reply quoting one line of code
 * must NOT trigger this, a pasted source file (10+ such lines) must.
 */
const CODE_LINE_PATTERN =
	/^\s*(?:[{}()[\]]+\s*$|import\s|export\s|from\s+['"]|function\s|async\s+function\s|const\s|let\s|interface\s|type\s+\w+\s*=|return\s|if\s*\(|for\s*\(|while\s*\(|<div|<\/div|@[a-z]+\b|def\s|async\s+def\s)/;

/** Minimum evidence before we accuse the model: total text length and distinct code-shaped lines. */
const MIN_TEXT_LENGTH = 300;
const MIN_CODE_LINES = 5;

/**
 * True when an assistant message looks like a lazy dump: substantial text carrying code-shaped
 * lines but not a single tool call. Text-only progress notes / summaries never reach the threshold.
 */
export function isLazyCodeDump(message: LazyCheckMessage): boolean {
	if (message.role !== "assistant" || !Array.isArray(message.content)) return false;
	let text = "";
	let hasToolCall = false;
	for (const part of message.content) {
		if (part === null || typeof part !== "object") continue;
		const typed = part as { type?: string; text?: string };
		if (typed.type === "toolCall") hasToolCall = true;
		if (typed.type === "text" && typeof typed.text === "string") text += `\n${typed.text}`;
	}
	if (hasToolCall || text.length < MIN_TEXT_LENGTH) return false;
	const codeLines = text.split("\n").filter((line) => CODE_LINE_PATTERN.test(line)).length;
	return codeLines >= MIN_CODE_LINES;
}

/** Steer message queued when a lazy dump is detected (pi.sendUserMessage deliverAs:"steer"). */
export const LAZY_OUTPUT_STEER = [
	"【平台提示：检测到你在回复正文中粘贴了完整代码，但没有调用写文件工具】",
	"粘贴在回复里的代码不会被保存到任何文件，本轮会被平台判定为未实现。请立即改用 write/edit 工具",
	"把代码写入对应文件（每个文件一次工具调用），之后不要再把完整代码作为文本输出。",
].join("\n");
