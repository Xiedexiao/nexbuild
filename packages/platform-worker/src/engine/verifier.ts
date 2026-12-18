// 逃逸缺陷验证器（RSI 制品 verifier_rule:<id>）：受控静态检查规则引擎。
// 规则 JSON：{ type: "require-file"|"forbid-pattern"|"require-pattern", path?, glob?, pattern?,
//             message?, mode: "shadow"|"enforce" (默认 shadow) }。
// shadow 只记录 finding（写 outcome，不阻断）；enforce 违规会使本轮以 VERIFIER 失败（用于评估通过后人工升级）。
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative } from "node:path";

export type VerifierRuleType = "require-file" | "forbid-pattern" | "require-pattern";
export type VerifierRuleMode = "shadow" | "enforce";

export interface VerifierRule {
	id: string;
	type: VerifierRuleType;
	path?: string;
	glob?: string;
	pattern?: string;
	message?: string;
	mode: VerifierRuleMode;
}

export interface VerifierFinding {
	ruleId: string;
	type: VerifierRuleType;
	mode: VerifierRuleMode;
	message: string;
	path?: string;
}

const VERIFIER_RULE_TYPES: readonly VerifierRuleType[] = ["require-file", "forbid-pattern", "require-pattern"];
const SKIP_DIRS = new Set([
	"node_modules",
	".git",
	".pi-agent",
	".pi-home",
	".sessions",
	".nb-snapshots",
	".nb-preview-logs",
	"dist",
	"build",
	".next",
	"coverage",
]);
const SOURCE_EXTENSIONS = [".ts", ".tsx", ".js", ".jsx", ".css", ".html"];
const MAX_SCAN_FILES = 2000;
const MAX_FILE_BYTES = 512 * 1024;

function isRecord(value: unknown): value is Record<string, unknown> {
	return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Parse one verifier_rule:<id> artifact content; throws readable Chinese error on bad shape. */
export function parseVerifierRule(kind: string, content: string): VerifierRule {
	const id = kind.startsWith("verifier_rule:") ? kind.slice("verifier_rule:".length) : kind;
	let raw: unknown;
	try {
		raw = JSON.parse(content);
	} catch (error) {
		throw new Error(`verifier_rule:${id} 不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
	}
	if (!isRecord(raw)) throw new Error(`verifier_rule:${id} 必须是 JSON 对象`);
	const type = raw.type;
	if (typeof type !== "string" || !(VERIFIER_RULE_TYPES as readonly string[]).includes(type)) {
		throw new Error(`verifier_rule:${id} 的 type 非法（要求 ${VERIFIER_RULE_TYPES.join("/")}）`);
	}
	const ruleType = type as VerifierRuleType;
	const mode = raw.mode === "enforce" ? "enforce" : "shadow";
	const out: VerifierRule = { id, type: ruleType, mode };
	if (typeof raw.path === "string" && raw.path.trim() !== "") out.path = raw.path.trim();
	if (typeof raw.glob === "string" && raw.glob.trim() !== "") out.glob = raw.glob.trim();
	if (typeof raw.pattern === "string" && raw.pattern.trim() !== "") out.pattern = raw.pattern;
	if (typeof raw.message === "string" && raw.message.trim() !== "") out.message = raw.message.trim();
	if (ruleType === "require-file" && out.path === undefined) {
		throw new Error(`verifier_rule:${id} (require-file) 缺少 path`);
	}
	if (ruleType !== "require-file") {
		if (out.pattern === undefined) throw new Error(`verifier_rule:${id} (${ruleType}) 缺少 pattern`);
		try {
			new RegExp(out.pattern);
		} catch (error) {
			throw new Error(
				`verifier_rule:${id} 的 pattern 不是合法正则：${error instanceof Error ? error.message : String(error)}`,
			);
		}
	}
	return out;
}

/** Extract valid verifier rules from active artifacts; invalid rules are skipped (never crash a turn). */
export function extractVerifierRules(artifacts: readonly { kind: string; content: string }[]): VerifierRule[] {
	const out: VerifierRule[] = [];
	for (const artifact of artifacts) {
		if (!artifact.kind.startsWith("verifier_rule:")) continue;
		try {
			out.push(parseVerifierRule(artifact.kind, artifact.content));
		} catch {
			// 非法规则不阻断生成；由 RSI 提案校验/管理台修正
		}
	}
	return out.sort((a, b) => a.id.localeCompare(b.id));
}

/** Convert a small glob subset (`**`, `*`, `?`, `{a,b}`) into a RegExp matching posix paths. */
export function globToRegExp(glob: string): RegExp {
	let out = "";
	for (let i = 0; i < glob.length; i += 1) {
		const char = glob[i];
		if (char === "*") {
			if (glob[i + 1] === "*") {
				// `**/` matches zero or more directories
				if (glob[i + 2] === "/") {
					out += "(?:.*/)?";
					i += 2;
				} else {
					out += ".*";
					i += 1;
				}
			} else {
				out += "[^/]*";
			}
			continue;
		}
		if (char === "?") {
			out += "[^/]";
			continue;
		}
		if (char === "{") {
			const end = glob.indexOf("}", i);
			if (end > i) {
				const options = glob
					.slice(i + 1, end)
					.split(",")
					.map((part) => part.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"));
				out += `(?:${options.join("|")})`;
				i = end;
				continue;
			}
		}
		out += char === "/" ? "/" : char.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
	}
	return new RegExp(`^${out}$`);
}

/** Recursively list workspace source files (relative posix paths), skipping heavy/platform dirs. */
export async function listWorkspaceSourceFiles(workspace: string): Promise<string[]> {
	const files: string[] = [];
	const walk = async (dir: string): Promise<void> => {
		if (files.length >= MAX_SCAN_FILES) return;
		let entries: Dirent[];
		try {
			entries = await readdir(dir, { withFileTypes: true });
		} catch {
			return;
		}
		for (const entry of entries) {
			if (files.length >= MAX_SCAN_FILES) return;
			const absolute = join(dir, entry.name);
			if (entry.isDirectory()) {
				if (SKIP_DIRS.has(entry.name)) continue;
				await walk(absolute);
				continue;
			}
			if (!entry.isFile()) continue;
			if (!SOURCE_EXTENSIONS.some((ext) => entry.name.endsWith(ext))) continue;
			files.push(relative(workspace, absolute).replaceAll("\\", "/"));
		}
	};
	await walk(workspace);
	return files.sort();
}

/** Evaluate rules against a workspace; returns findings (shadow + enforce), never throws. */
export async function evaluateVerifierRules(
	workspace: string,
	rules: readonly VerifierRule[],
): Promise<VerifierFinding[]> {
	if (rules.length === 0) return [];
	const findings: VerifierFinding[] = [];
	let files: string[] | undefined;
	const loadFiles = async (): Promise<string[]> => {
		if (files === undefined) files = await listWorkspaceSourceFiles(workspace);
		return files;
	};
	for (const rule of rules) {
		const message = rule.message ?? `验证规则 ${rule.id} 未通过`;
		try {
			if (rule.type === "require-file") {
				const target = join(workspace, rule.path ?? "");
				let exists = false;
				try {
					exists = (await stat(target)).isFile();
				} catch {
					exists = false;
				}
				if (!exists) {
					findings.push({
						ruleId: rule.id,
						type: rule.type,
						mode: rule.mode,
						message: `${message}（缺少文件：${rule.path ?? ""}）`,
						...(rule.path !== undefined ? { path: rule.path } : {}),
					});
				}
				continue;
			}
			const regex = new RegExp(rule.pattern ?? "");
			const matcher = rule.glob === undefined ? undefined : globToRegExp(rule.glob);
			const candidates = (await loadFiles()).filter((file) => matcher === undefined || matcher.test(file));
			let matched = false;
			for (const file of candidates) {
				let text: string;
				try {
					const info = await stat(join(workspace, file));
					if (info.size > MAX_FILE_BYTES) continue;
					text = await readFile(join(workspace, file), "utf8");
				} catch {
					continue;
				}
				if (!regex.test(text)) continue;
				matched = true;
				if (rule.type === "forbid-pattern") {
					findings.push({
						ruleId: rule.id,
						type: rule.type,
						mode: rule.mode,
						message: `${message}（命中文件：${file}）`,
						path: file,
					});
				}
				break;
			}
			if (rule.type === "require-pattern" && !matched) {
				findings.push({
					ruleId: rule.id,
					type: rule.type,
					mode: rule.mode,
					message: `${message}（未找到匹配内容${rule.glob === undefined ? "" : `，glob=${rule.glob}`}）`,
					...(rule.glob !== undefined ? { path: rule.glob } : {}),
				});
			}
		} catch {
			// 单条规则评估失败不影响其它规则与本轮终态
		}
	}
	return findings;
}

/** Findings that should block success (enforce mode only). */
export function enforcedViolations(findings: readonly VerifierFinding[]): VerifierFinding[] {
	return findings.filter((finding) => finding.mode === "enforce");
}
