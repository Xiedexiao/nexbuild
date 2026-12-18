// 轻量 Markdown 渲染（不引新依赖）：标题 / 列表 / 引用 / 表格 / 分隔线 / 链接 / 粗体、斜体、删除线 /
// 行内代码 / 围栏代码。围栏代码带语言标签 + 复制按钮 + highlight.js 着色（与代码 tab 同一 core 实例，
// 重复注册同名语言是幂等覆盖）；流式期间未闭合的代码块只渲染纯文本，闭合/定稿后一次性着色，
// 避免每个 delta 都跑高亮。流式光标注入最后一个段落末尾，未闭合 ``` 按代码块处理。
import { CheckOutlined, CopyOutlined } from "@ant-design/icons";
import hljs from "highlight.js/lib/core.js";
import bash from "highlight.js/lib/languages/bash.js";
import css from "highlight.js/lib/languages/css.js";
import javascript from "highlight.js/lib/languages/javascript.js";
import json from "highlight.js/lib/languages/json.js";
import markdown from "highlight.js/lib/languages/markdown.js";
import python from "highlight.js/lib/languages/python.js";
import sql from "highlight.js/lib/languages/sql.js";
import typescript from "highlight.js/lib/languages/typescript.js";
import xml from "highlight.js/lib/languages/xml.js";
import yaml from "highlight.js/lib/languages/yaml.js";
import { memo, type ReactNode, useEffect, useMemo, useRef, useState } from "react";
import { copyToClipboard } from "../../lib/clipboard";

for (const [name, language] of Object.entries({
	bash,
	css,
	javascript,
	json,
	markdown,
	python,
	sql,
	typescript,
	xml,
	yaml,
})) {
	hljs.registerLanguage(name, language);
}

const LANG_ALIASES: Record<string, string> = {
	cjs: "javascript",
	console: "bash",
	cts: "typescript",
	htm: "xml",
	html: "xml",
	js: "javascript",
	jsonc: "json",
	jsx: "javascript",
	md: "markdown",
	mjs: "javascript",
	mts: "typescript",
	py: "python",
	sh: "bash",
	shell: "bash",
	svg: "xml",
	ts: "typescript",
	tsx: "typescript",
	vue: "xml",
	yml: "yaml",
	zsh: "bash",
};
const HIGHLIGHT_CHAR_LIMIT = 100_000;

/** highlight.js 输出的是转义文本 + span token；用 DOMParser 只还原 span，其余节点压平为文本，
 *  与代码 tab 同一套安全约定，绝不把模型输出当 HTML 注入。 */
function highlightedHtmlToNodes(html: string): ReactNode[] {
	const parsed = new DOMParser().parseFromString(`<pre>${html}</pre>`, "text/html");
	const root = parsed.querySelector("pre");
	if (root === null) return [html];
	const renderNode = (node: ChildNode, key: string): ReactNode => {
		if (node.nodeType === Node.TEXT_NODE) return node.textContent;
		if (node instanceof HTMLSpanElement) {
			return (
				<span key={key} className={node.getAttribute("class") ?? undefined}>
					{Array.from(node.childNodes).map((child, index) => renderNode(child, `${key}-${index}`))}
				</span>
			);
		}
		return node.textContent;
	};
	return Array.from(root.childNodes).map((node, index) => renderNode(node, `h${index}`));
}

const CodeBlock = memo(function CodeBlock({ lang, code, live }: { lang: string; code: string; live: boolean }) {
	const [copied, setCopied] = useState(false);
	const resetRef = useRef(0);
	useEffect(() => () => window.clearTimeout(resetRef.current), []);
	const language = LANG_ALIASES[lang.toLowerCase()] ?? lang.toLowerCase();
	const highlighted = useMemo(() => {
		if (live || code.length > HIGHLIGHT_CHAR_LIMIT || hljs.getLanguage(language) === undefined) return null;
		try {
			return hljs.highlight(code, { language, ignoreIllegals: true }).value;
		} catch {
			return null;
		}
	}, [code, language, live]);
	const copy = async () => {
		if (!(await copyToClipboard(code))) return;
		setCopied(true);
		window.clearTimeout(resetRef.current);
		resetRef.current = window.setTimeout(() => setCopied(false), 1600);
	};
	return (
		<div className={`nb-md-codeblock${live ? " live" : ""}`}>
			<div className="nb-md-codebar">
				<span className="nb-md-codelang">
					{lang || "code"}
					{live && <span className="nb-live-dot" aria-hidden />}
				</span>
				<button type="button" className="nb-md-copy" onClick={() => void copy()}>
					{copied ? <CheckOutlined /> : <CopyOutlined />}
					{copied ? "已复制" : "复制"}
				</button>
			</div>
			<pre className="nb-md-code">
				<code>{highlighted !== null ? highlightedHtmlToNodes(highlighted) : code}</code>
			</pre>
		</div>
	);
});

/** 行内 token：`code`、**bold**、~~del~~、*italic*、[label](url)。
 *  链接只放行 http(s)/mailto/根相对/# 锚点，javascript: 等一律按纯文本渲染。
 *  不支持 _下划线_ 变体：模型输出里 snake_case 标识符太常见，避免误伤。
 *  按行切分后逐行匹配：token 不跨行，字符类无需排除换行符。 */
const INLINE_PATTERN =
	/(`[^`]+`)|(\*\*[^*]+\*\*)|(~~[^~]+~~)|(\*[^*]+\*)|(\[[^\]]+\]\((?:https?:\/\/|mailto:|\/|#)[^)\s]*\))/g;

function renderInlineLine(text: string, keyPrefix: string): ReactNode[] {
	const nodes: ReactNode[] = [];
	const pattern = new RegExp(INLINE_PATTERN.source, "g");
	let last = 0;
	let index = 0;
	let match = pattern.exec(text);
	while (match !== null) {
		if (match.index > last) nodes.push(text.slice(last, match.index));
		const token = match[0];
		const key = `${keyPrefix}-${index}`;
		index += 1;
		if (token.startsWith("`")) {
			nodes.push(
				<code className="nb-md-inline" key={key}>
					{token.slice(1, -1)}
				</code>,
			);
		} else if (token.startsWith("**")) {
			nodes.push(<strong key={key}>{renderInline(token.slice(2, -2), key)}</strong>);
		} else if (token.startsWith("~~")) {
			nodes.push(<del key={key}>{renderInline(token.slice(2, -2), key)}</del>);
		} else if (token.startsWith("*")) {
			nodes.push(<em key={key}>{renderInline(token.slice(1, -1), key)}</em>);
		} else {
			const close = token.indexOf("](");
			const label = token.slice(1, close);
			const url = token.slice(close + 2, -1);
			nodes.push(
				<a key={key} href={url} target="_blank" rel="noreferrer">
					{renderInline(label, key)}
				</a>,
			);
		}
		last = match.index + token.length;
		match = pattern.exec(text);
	}
	if (last < text.length) nodes.push(text.slice(last));
	return nodes;
}

/** 行内渲染入口：按行切分（token 不跨行），行间保留换行符，由段落 pre-wrap 呈现。 */
function renderInline(text: string, keyPrefix: string): ReactNode[] {
	const lines = text.split("\n");
	if (lines.length === 1) return renderInlineLine(lines[0]!, keyPrefix);
	const nodes: ReactNode[] = [];
	lines.forEach((line, lineIndex) => {
		if (lineIndex > 0) nodes.push("\n");
		nodes.push(...renderInlineLine(line, `${keyPrefix}-l${lineIndex}`));
	});
	return nodes;
}

type TableAlign = "left" | "center" | "right";

type Block =
	| { type: "code"; lang: string; code: string; closed: boolean }
	| { type: "heading"; level: number; text: string }
	| { type: "quote"; blocks: Block[] }
	| { type: "list"; ordered: boolean; start: number; items: Block[][] }
	| { type: "table"; header: string[]; align: TableAlign[]; rows: string[][] }
	| { type: "hr" }
	| { type: "paragraph"; text: string };

const FENCE = /^ {0,3}```(.*)$/;
const FENCE_CLOSE = /^ {0,3}```\s*$/;
const HEADING = /^ {0,3}(#{1,6})\s+(.+?)\s*#*\s*$/;
const HR = /^ {0,3}(-{3,}|\*{3,}|_{3,})\s*$/;
const QUOTE = /^ {0,3}>\s?(.*)$/;
const LIST_ITEM = /^(\s*)([-*+]|\d{1,9}[.)])\s+(.*)$/;

function indentOf(line: string): number {
	const match = /^\s*/.exec(line);
	return match === null ? 0 : match[0].length;
}

function splitRow(line: string): string[] {
	let text = line.trim();
	if (text.startsWith("|")) text = text.slice(1);
	if (text.endsWith("|")) text = text.slice(0, -1);
	return text.split("|").map((cell) => cell.trim());
}

/** GFM 表格分隔行（--- / :---: / ---:）→ 每列对齐方式；不是分隔行返回 null。 */
function tableSeparator(line: string): TableAlign[] | null {
	if (!line.includes("-")) return null;
	const cells = splitRow(line);
	if (cells.length === 0) return null;
	const align: TableAlign[] = [];
	for (const cell of cells) {
		if (!/^:?-{3,}:?$/.test(cell)) return null;
		const left = cell.startsWith(":");
		const right = cell.endsWith(":");
		align.push(left && right ? "center" : right ? "right" : "left");
	}
	return align;
}

function isBlockStart(lines: string[], index: number): boolean {
	const line = lines[index]!;
	if (FENCE.test(line) || HEADING.test(line) || HR.test(line) || QUOTE.test(line) || LIST_ITEM.test(line)) {
		return true;
	}
	return line.includes("|") && index + 1 < lines.length && tableSeparator(lines[index + 1]!) !== null;
}

/** 行级块解析：围栏代码 / 标题 / 分隔线 / 引用 / 列表（含嵌套）/ 表格 / 段落。
 *  depth 限制嵌套递归，病态输入退化为段落而不是栈溢出。 */
function parseBlocks(lines: string[], depth = 0): Block[] {
	const blocks: Block[] = [];
	let i = 0;
	while (i < lines.length) {
		const line = lines[i]!;
		if (line.trim() === "") {
			i += 1;
			continue;
		}
		const fence = FENCE.exec(line);
		if (fence !== null) {
			const lang = fence[1]!.trim();
			const body: string[] = [];
			let closed = false;
			i += 1;
			while (i < lines.length) {
				if (FENCE_CLOSE.test(lines[i]!)) {
					closed = true;
					i += 1;
					break;
				}
				body.push(lines[i]!);
				i += 1;
			}
			blocks.push({ type: "code", lang, code: body.join("\n"), closed });
			continue;
		}
		const heading = HEADING.exec(line);
		if (heading !== null) {
			blocks.push({ type: "heading", level: Math.min(heading[1]!.length, 4), text: heading[2]! });
			i += 1;
			continue;
		}
		if (HR.test(line)) {
			blocks.push({ type: "hr" });
			i += 1;
			continue;
		}
		if (QUOTE.test(line)) {
			const inner: string[] = [];
			while (i < lines.length) {
				const quoted = QUOTE.exec(lines[i]!);
				if (quoted !== null) {
					inner.push(quoted[1]!);
					i += 1;
					continue;
				}
				// 懒延续：引用行后紧跟的非空普通行仍算引用内容（模型输出常见）。
				if (lines[i]!.trim() !== "" && inner.length > 0 && !isBlockStart(lines, i)) {
					inner.push(lines[i]!);
					i += 1;
					continue;
				}
				break;
			}
			blocks.push({ type: "quote", blocks: parseBlocks(inner, depth + 1) });
			continue;
		}
		const listMatch = LIST_ITEM.exec(line);
		if (listMatch !== null && depth < 4) {
			const baseIndent = listMatch[1]!.length;
			const ordered = /\d/.test(listMatch[2]!);
			const start = ordered ? Number.parseInt(listMatch[2]!, 10) : 1;
			const items: Block[][] = [];
			let current: string[] = [];
			while (i < lines.length) {
				const itemLine = lines[i]!;
				const itemMatch = LIST_ITEM.exec(itemLine);
				if (itemMatch !== null && itemMatch[1]!.length <= baseIndent) {
					if (itemMatch[1]!.length < baseIndent) break; // 外层列表接管
					if (current.length > 0) items.push(parseBlocks(current, depth + 1));
					current = [itemMatch[3]!];
					i += 1;
					continue;
				}
				if (itemLine.trim() === "") {
					// 空行后仍是缩进延续或同级项 → 松散列表继续；否则列表结束。
					const next = lines[i + 1];
					const continues =
						next !== undefined &&
						(next.trim() === "" ||
							indentOf(next) > baseIndent ||
							(LIST_ITEM.test(next) && indentOf(next) === baseIndent));
					if (continues) {
						current.push("");
						i += 1;
						continue;
					}
					break;
				}
				if (indentOf(itemLine) > baseIndent) {
					current.push(itemLine.slice(Math.min(indentOf(itemLine), baseIndent + 2)));
					i += 1;
					continue;
				}
				break;
			}
			if (current.length > 0) items.push(parseBlocks(current, depth + 1));
			blocks.push({ type: "list", ordered, start, items });
			continue;
		}
		if (line.includes("|") && i + 1 < lines.length) {
			const align = tableSeparator(lines[i + 1]!);
			if (align !== null) {
				const header = splitRow(line);
				const rows: string[][] = [];
				i += 2;
				while (i < lines.length && lines[i]!.trim() !== "" && lines[i]!.includes("|")) {
					rows.push(splitRow(lines[i]!));
					i += 1;
				}
				blocks.push({ type: "table", header, align, rows });
				continue;
			}
		}
		const paragraph: string[] = [line];
		i += 1;
		while (i < lines.length && lines[i]!.trim() !== "" && !isBlockStart(lines, i)) {
			paragraph.push(lines[i]!);
			i += 1;
		}
		blocks.push({ type: "paragraph", text: paragraph.join("\n") });
	}
	return blocks;
}

function renderBlocks(blocks: Block[], keyPrefix: string, streaming: boolean): ReactNode[] {
	const nodes: ReactNode[] = [];
	const caret = <span className="nb-stream-cursor" key="caret" aria-hidden />;
	let caretPlaced = false;
	blocks.forEach((block, index) => {
		const key = `${keyPrefix}-${index}`;
		const isLast = index === blocks.length - 1;
		switch (block.type) {
			case "code":
				nodes.push(<CodeBlock key={key} lang={block.lang} code={block.code} live={!block.closed} />);
				break;
			case "heading": {
				const Heading = `h${block.level}` as "h1" | "h2" | "h3" | "h4";
				nodes.push(<Heading key={key}>{renderInline(block.text, key)}</Heading>);
				break;
			}
			case "quote":
				nodes.push(<blockquote key={key}>{renderBlocks(block.blocks, key, false)}</blockquote>);
				break;
			case "list": {
				const items = block.items.map((itemBlocks, itemIndex) => {
					const itemKey = `${key}-${itemIndex}`;
					const first = itemBlocks[0];
					const onlyParagraph = itemBlocks.length === 1 && first !== undefined && first.type === "paragraph";
					return (
						<li key={itemKey}>
							{onlyParagraph && first.type === "paragraph"
								? renderInline(first.text, itemKey)
								: renderBlocks(itemBlocks, itemKey, false)}
						</li>
					);
				});
				nodes.push(
					block.ordered ? (
						<ol key={key} start={block.start}>
							{items}
						</ol>
					) : (
						<ul key={key}>{items}</ul>
					),
				);
				break;
			}
			case "table":
				nodes.push(
					<div className="nb-md-tablewrap" key={key}>
						<table>
							<thead>
								<tr>
									{block.header.map((cell, cellIndex) => (
										// biome-ignore lint/suspicious/noArrayIndexKey: 表头列顺序固定
										<th key={cellIndex} style={{ textAlign: block.align[cellIndex] ?? "left" }}>
											{renderInline(cell, `${key}-h${cellIndex}`)}
										</th>
									))}
								</tr>
							</thead>
							<tbody>
								{block.rows.map((row, rowIndex) => (
									// biome-ignore lint/suspicious/noArrayIndexKey: 表格行按解析顺序渲染，流式期间只追加
									<tr key={rowIndex}>
										{row.map((cell, cellIndex) => (
											// biome-ignore lint/suspicious/noArrayIndexKey: 表格列顺序固定
											<td key={cellIndex} style={{ textAlign: block.align[cellIndex] ?? "left" }}>
												{renderInline(cell, `${key}-${rowIndex}-${cellIndex}`)}
											</td>
										))}
									</tr>
								))}
							</tbody>
						</table>
					</div>,
				);
				break;
			case "hr":
				nodes.push(<hr key={key} />);
				break;
			case "paragraph":
				nodes.push(
					<p key={key}>
						{renderInline(block.text, key)}
						{streaming && isLast && caret}
					</p>,
				);
				if (streaming && isLast) caretPlaced = true;
				break;
		}
	});
	// 末尾不是段落（代码块/列表等）时光标独立成行，保证流式期间始终有视觉锚点。
	if (streaming && !caretPlaced) nodes.push(caret);
	return nodes;
}

/** 把 assistant 消息文本渲染为 ReactNode；streaming=true 时在末尾注入流式光标。 */
export function renderRichText(text: string, streaming = false): ReactNode {
	const blocks = parseBlocks(text.replace(/\r\n?/g, "\n").split("\n"));
	return renderBlocks(blocks, "md", streaming);
}
