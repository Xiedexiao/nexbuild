// 失败签名归一化（RSI 飞轮）：把构建错误 tail、Playwright 冒烟错误、静态契约问题、轮失败原因
// 归一化为稳定的短签名（剥离路径/行号/哈希/数字），供失败聚类与评估断言共用。纯函数，无 IO。

/** 签名总长度上限（入 DB 与集群聚合键使用）。 */
export const SIGNATURE_LIMIT = 160;

function clip(text: string, limit = SIGNATURE_LIMIT): string {
	const trimmed = text.trim().replace(/\s+/g, " ");
	if (trimmed.length <= limit) return trimmed;
	return `${trimmed.slice(0, limit - 1)}…`;
}

/** 把 Windows/Unix 路径、行号、十六进制哈希、长数字替换成占位符，保留可读错误形态。 */
export function normalizeSignatureText(raw: string): string {
	const normalized = raw
		.replace(/[A-Za-z]:\\[^\s"')]+/g, "<path>")
		.replace(/(?:\.{0,2}\/)?(?:[\w.-]+\/)+[\w.-]+\.(?:[cm]?[jt]sx?|json|css|html?|vue|svelte)/g, "<file>")
		.replace(/\b[\w.-]+\.(?:[cm]?[jt]sx?|json|css|html?)/g, "<file>")
		.replace(/:\d+:\d+/g, ":<pos>")
		.replace(/\bline\s+\d+\b/gi, "line <n>")
		.replace(/0x[0-9a-f]+/gi, "<hex>")
		.replace(/\b[0-9a-f]{12,}\b/gi, "<hash>")
		.replace(/\b\d{3,}\b/g, "<n>")
		.replace(/\s+/g, " ")
		.trim();
	return normalized;
}

/** First meaningful line of an error tail (skipping stack frames / empty lines / npm banners). */
export function firstMeaningfulLine(raw: string): string {
	for (const line of raw.split(/\r?\n/)) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		if (/^at\s+/.test(trimmed)) continue;
		if (/^npm (?:error|ERR!)/i.test(trimmed)) continue;
		if (/^>/.test(trimmed)) continue;
		if (/^failed to compile/i.test(trimmed)) continue;
		return trimmed;
	}
	return "";
}

/** Normalize a build error tail into a stable signature: `build:<kind>[:<detail>]`. */
export function buildErrorSignature(tail: string): string {
	const text = tail.trim();
	if (text === "") return "build:empty";
	if (/cannot find module|could not resolve|failed to resolve import|module not found/i.test(text)) {
		const pkg = text.match(/["']([^"']+)["']/)?.[1] ?? "";
		if (/^\.{0,2}\//.test(pkg) || pkg === "") return "build:cannot-find-module:<relative>";
		const bare = pkg.startsWith("@") ? pkg.split("/").slice(0, 2).join("/") : pkg.split("/")[0];
		return clip(`build:cannot-find-module:${bare}`);
	}
	if (/cannot find package|err_module_not_found/i.test(text)) return "build:missing-package";
	const tsCode = text.match(/\bTS(\d{4})\b/);
	if (tsCode !== null) return `build:ts${tsCode[1]}`;
	if (/unexpected token|transform failed|esbuild|parse error|syntax error/i.test(text)) return "build:transform-error";
	if (/type error|typescript error/i.test(text)) return "build:type-error";
	if (/vite:?build|rollup failed|error during build/i.test(text)) return "build:bundler-error";
	const line = firstMeaningfulLine(text);
	return clip(`build:other:${normalizeSignatureText(line).toLowerCase()}`);
}

/** Normalize one browser smoke error into a stable signature (`smoke:<kind>`). */
export function smokeErrorSignature(raw: string): string {
	const line = firstMeaningfulLine(raw).toLowerCase();
	if (line === "") return "smoke:empty";
	if (/uncaught|typeerror|referenceerror|syntaxerror|rangeerror/.test(line)) {
		const kind = line.match(/(typeerror|referenceerror|syntaxerror|rangeerror)/)?.[1] ?? "error";
		if (/reading ['"][^'"]+['"]/.test(line)) return `smoke:${kind}:property-access`;
		return `smoke:${kind}`;
	}
	if (/failed to load resource|net::err|resource load/i.test(line)) return "smoke:resource-load";
	if (/5\d\d\b|internal server error|bad gateway|service unavailable/i.test(line)) return "smoke:api-5xx";
	if (/mount|#root|root element/i.test(line)) return "smoke:mount-failed";
	if (/布局错误|横向溢出|overflow/i.test(line)) return "smoke:layout-overflow";
	if (/可访问性错误|accessib/i.test(line)) return "smoke:a11y";
	if (/console error|console\.error/.test(line)) return "smoke:console-error";
	return clip(`smoke:other:${normalizeSignatureText(line)}`);
}

/** Normalize smoke error list into deduplicated signatures. */
export function smokeErrorSignatures(errors: readonly string[]): string[] {
	return [...new Set(errors.map(smokeErrorSignature))].sort();
}

/** Normalize a browser client-error entry (iframe shim client-log) into `client:<kind>:<sig>`. */
export function clientErrorSignature(entry: { kind: string; message: string }): string {
	const base = smokeErrorSignature(entry.message);
	const suffix = base.startsWith("smoke:") ? base.slice("smoke:".length) : base;
	return clip(`client:${entry.kind}:${suffix}`);
}

/** Deduplicated client-error signatures for a batch of preview client-log entries. */
export function clientErrorSignatures(entries: readonly { kind: string; message: string }[]): string[] {
	return [...new Set(entries.map(clientErrorSignature))].sort();
}

/** Normalize static-contract validation problems into stable signatures. */
export function validationSignatures(problems: readonly string[]): string[] {
	const out = problems.map((problem) => {
		const text = problem.toLowerCase();
		if (/缺少\s*index\.html|missing index\.html/.test(text)) return "validation:missing-index";
		if (/引用的文件缺失|missing ref/.test(text)) return "validation:missing-ref";
		if (/超过.*上限|too large/.test(text)) return "validation:index-too-large";
		return clip(`validation:${normalizeSignatureText(firstMeaningfulLine(problem)).toLowerCase()}`);
	});
	return [...new Set(out)];
}

/**
 * Turn failure signature for the terminal outcome row. Uses the failure code when it is specific
 * enough, and refines ENGINE/VALIDATION with the error text shape.
 */
export function failureSignatureFor(code: string | null, errorText: string): string {
	const effectiveCode = (code ?? "ENGINE").toUpperCase();
	if (effectiveCode === "VALIDATION") {
		const trimmed = errorText.replace(/^静态契约校验失败：/, "").trim();
		if (/缺少\s*index\.html/.test(trimmed)) return "validation:missing-index";
		if (/引用的文件缺失/.test(trimmed)) return "validation:missing-ref";
		if (/超过.*上限/.test(trimmed)) return "validation:index-too-large";
		return clip(`validation:${normalizeSignatureText(firstMeaningfulLine(trimmed)).toLowerCase()}`);
	}
	if (effectiveCode === "BUILD") {
		return buildErrorSignature(errorText);
	}
	if (effectiveCode === "VERIFIER") {
		const rule = errorText
			.match(/验证规则未通过（([^）]+)）/)?.[1]
			?.split(/[、,]/)[0]
			?.trim();
		return clip(`verifier:${rule !== undefined && rule !== "" ? rule : "unknown"}`);
	}
	if (effectiveCode === "NO_OUTPUT" || effectiveCode === "EMPTY_RUN") return `fail:${effectiveCode.toLowerCase()}`;
	if (effectiveCode === "ENGINE") {
		if (/(?:^|\s)(?:502|503|504|429)\b|<!doctype html|<html|模型网关\/上游服务暂时不可用/i.test(errorText)) {
			return "fail:upstream";
		}
		if (/引擎进程退出/.test(errorText)) return "fail:engine-exit";
		if (/引擎未确认 prompt|引擎拒绝 prompt|无法向引擎提交 prompt/.test(errorText)) return "fail:engine-prompt";
		if (/没有可用的模型|没有启用的供应商模型/.test(errorText)) return "fail:model-unavailable";
		if (/取消/.test(errorText)) return "fail:cancelled";
	}
	return clip(
		`fail:${effectiveCode.toLowerCase()}:${normalizeSignatureText(firstMeaningfulLine(errorText)).toLowerCase()}`,
	);
}
