// 预览 lane 的前缀无关化（外部反代把平台挂到任意子路径时，预览必须仍然可用）。
//
// 问题：worker 的 vite dev server 以平台自身的绝对路径 /preview/{id}/ 为 base，它生成的所有
// URL 都是「base + 路径」的根绝对地址——index.html 的 script/link、模块的 import 说明符与
// new URL 第一参数、注入 CSS 的 url()、HMR 客户端自己的 base 常量。外部 nginx 只配了
//   location /nexbuild/ { proxy_pass http://平台:3100/; }
// 时，这些地址解析到 https://域名/preview/... （前缀之外）→ 404，预览 iframe 空白。
//
// 方案：在 api 的预览代理里按响应改写这些 URL，让浏览器按**实际加载它的文档/模块**解析：
//   - 文档相对（"src/main.tsx"）：HTML 属性、注入 CSS 的 url()、资源模块的 default 导出——
//     这些值由文档（iframe 文档，正好是挂载点）解析；
//   - 模块相对（"./dep.ts"、"../@vite/client"）：import 说明符与 new URL(..., import.meta.url)——
//     这些按**模块自身 URL** 解析，而模块 URL 天然带前缀；
//   - 运行时表达式（仅裸 base 常量：vite HMR 客户端与 import.meta.env.BASE_URL）：
//     new URL(<相对>, import.meta.url).pathname —— 模块 URL 带前缀，因此客户端拼接出来的
//     ws 地址/HMR 模块地址自动落在正确前缀下（字符串形式的相对 base 会被它当绝对路径拼接，故
//     必须用表达式）。
//
// 根路径部署时每条改写都是等价变换（相对解析得到的绝对地址与改写前完全相同），因此本模块对
// 现有部署零影响，只是让同一份代码在任意挂载前缀下也成立。
import { posix } from "node:path";

/** URL token 的结束字符：引号/空白/标签/括号/反斜杠（CSS-in-JS 里的 \" 转义引号）。 */
const TOKEN_END = /["'`\s<>()\\]/;

/** 模块 URL 语义的上下文：import 说明符、import()/from 与 new URL 的第一参数。 */
const MODULE_URL_CONTEXT = /(?:\bfrom|\bimport|\bnew\s+URL)\s*\(?\s*["']$/;

export interface PreviewRelativeOptions {
	/** 预览前端的挂载绝对路径（`/preview/{id}/`，恒带尾斜杠）。 */
	mountBase: string;
	/** 产生该响应的请求路径（含 query，如 `/preview/{id}/src/main.tsx?t=1`）。 */
	requestPath: string;
	/** 响应 content-type：html/css 走文档规则，javascript 走模块规则。 */
	contentType: string;
}

interface TokenContext {
	/** mount base 之后的路径部分（不含 query/hash，可能为空串 = 裸 base 常量）。 */
	pathPart: string;
	/** token 自带的 `?query`/`#hash` 后缀，原样保留。 */
	suffix: string;
	/** token 之前的文本（最多 32 字符），用于判断模块 URL 语义。 */
	before: string;
	/** token 恰为完整字符串字面量时的引号字符，否则为空串。 */
	quote: string;
}

/** 改写结果：wrap=true 时替换范围含两侧引号（表达式），否则只替换 token 本身。 */
interface TokenReplacement {
	text: string;
	wrap: boolean;
}

/**
 * 把响应体里所有「以 mount base 开头」的根绝对 URL 改写成相对形式（见文件头注释）。
 * 未命中 mount base 的地址（应用自己的 /api/... 等）一律不动。
 */
export function relativizePreviewBody(body: string, options: PreviewRelativeOptions): string {
	if (!body.includes(options.mountBase)) return body;
	const isModule = options.contentType.includes("javascript");
	const moduleDir = moduleDirectory(options.requestPath);
	// 模块自身 URL 到 mount base 的相对路径：裸 base 常量用它构造运行时表达式。
	const baseFromModule = asDotPath(posix.relative(moduleDir, options.mountBase));
	return replaceMountBaseTokens(body, options.mountBase, (token) => {
		if (!isModule) {
			// 文档规则：HTML 属性与注入 CSS 都由文档（iframe 文档 = 挂载点）解析。
			return { text: `./${token.pathPart}${token.suffix}`, wrap: false };
		}
		if (token.pathPart === "" && token.suffix === "") {
			// 裸 base 常量：必须保持「带前缀的绝对地址」语义（vite 客户端会把它拼进 ws 地址与
			// HMR 模块地址），相对字符串会被当成绝对路径拼接，故完整字面量改成运行时表达式。
			if (token.quote !== "") return { text: runtimeBaseExpression(baseFromModule), wrap: true };
			return { text: baseFromModule, wrap: false };
		}
		const target = `${options.mountBase}${token.pathPart}`;
		if (MODULE_URL_CONTEXT.test(token.before)) {
			return { text: `${asDotPath(posix.relative(moduleDir, target))}${token.suffix}`, wrap: false };
		}
		// 值语义（资源模块 default 导出、CSS 文本里的 url() 等）：由文档解析。
		return { text: `./${token.pathPart}${token.suffix}`, wrap: false };
	});
}

/** `(new URL("../", import.meta.url).pathname)`：浏览器侧按模块自身 URL 补出任意挂载前缀。 */
export function runtimeBaseExpression(baseFromModule: string): string {
	return `(new URL(${JSON.stringify(baseFromModule)}, import.meta.url).pathname)`;
}

/**
 * 逐 token 替换：命中 mount base 后，向后吞掉 URL 字符（遇 TOKEN_END 停），并把尾部 `?`/`#`
 * 之后的 query/hash 原样保留。
 */
function replaceMountBaseTokens(
	body: string,
	mountBase: string,
	pick: (token: TokenContext) => TokenReplacement,
): string {
	let out = "";
	let cursor = 0;
	for (;;) {
		const at = body.indexOf(mountBase, cursor);
		if (at === -1) break;
		const rest = body.slice(at + mountBase.length);
		const stop = rest.search(TOKEN_END);
		const tail = stop === -1 ? rest : rest.slice(0, stop);
		const split = tail.search(/[?#]/);
		const pathPart = split === -1 ? tail : tail.slice(0, split);
		const suffix = split === -1 ? "" : tail.slice(split);
		const tokenEnd = at + mountBase.length + tail.length;
		const quote = completeLiteralQuote(body, at, tokenEnd);
		const replacement = pick({
			pathPart,
			suffix,
			before: body.slice(Math.max(0, at - 32), at),
			quote,
		});
		const start = replacement.wrap && quote !== "" ? at - 1 : at;
		const end = replacement.wrap && quote !== "" ? tokenEnd + 1 : tokenEnd;
		out += body.slice(cursor, start);
		out += replacement.text;
		cursor = end;
	}
	return out + body.slice(cursor);
}

/** token 恰为完整字符串字面量（两侧是同种未转义引号）时返回该引号，否则空串。 */
function completeLiteralQuote(body: string, start: number, end: number): string {
	const quote = body.charAt(start - 1);
	if (quote !== '"' && quote !== "'" && quote !== "`") return "";
	if (body.charAt(end) !== quote) return "";
	if (body.charAt(start - 2) === "\\") return "";
	return quote;
}

/** 请求路径的目录：`/preview/{id}/src/main.tsx?t=1` -> `/preview/{id}/src`。 */
function moduleDirectory(requestPath: string): string {
	const cut = requestPath.search(/[?#]/);
	const pathname = cut === -1 ? requestPath : requestPath.slice(0, cut);
	return pathname.endsWith("/") ? pathname : posix.dirname(pathname);
}

/** 相对路径的浏览器可用形式：`""` -> "./"，`..` -> "../"，`a/b` -> "./a/b"。 */
function asDotPath(relative: string): string {
	if (relative === "") return "./";
	if (relative === "..") return "../";
	return relative.startsWith(".") ? relative : `./${relative}`;
}
