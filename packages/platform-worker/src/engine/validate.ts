// Static contract validation (taskbook §6, pure): after a successful generation turn the workspace
// must be servable — an index.html at the static root (workspace root, frontend/, or web/), at most
// MAX_INDEX_HTML_BYTES large, with every locally-referenced src/href file present. External refs
// (http(s)://, //cdn, data:, mailto:, anchors) are skipped. Vite's public/ dir is honored for
// site-absolute refs (/favicon.ico → <root>/public/favicon.ico). No repair round in v1: a failed
// contract turns the turn failed with the missing list (readable for the user to fix by chatting).
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";

export const MAX_INDEX_HTML_BYTES = 5 * 1024 * 1024;

/** Minimal fs surface so the validator is unit-testable without touching disk. */
export interface ValidateFs {
	/** null when the path does not exist (or is not a file) */
	statSize(path: string): Promise<number | null>;
	readFile(path: string): Promise<string | null>;
}

export const nodeValidateFs: ValidateFs = {
	async statSize(path: string): Promise<number | null> {
		try {
			const info = await stat(path);
			return info.isFile() ? info.size : null;
		} catch {
			return null;
		}
	},
	async readFile(path: string): Promise<string | null> {
		try {
			return await readFile(path, "utf8");
		} catch {
			return null;
		}
	},
};

export type WorkspaceValidation =
	| { kind: "ok"; staticRoot: string; checkedReferences: number }
	| { kind: "skipped"; reason: string }
	| { kind: "failed"; problems: string[] };

/** Candidate static roots, in priority order (single-page layouts put index.html at the ws root). */
export const STATIC_ROOT_CANDIDATES: readonly string[] = [".", "frontend", "web"];

const EXTERNAL_REF_PATTERN = /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:|\/\/)/;

/** True for refs the platform cannot serve from the workspace (absolute URLs, protocols, anchors). */
export function isExternalReference(ref: string): boolean {
	if (ref === "" || ref.startsWith("#")) return true;
	// http:, https:, data:, mailto:, tel:, blob:, //cdn... — anything with a scheme or protocol-relative
	return EXTERNAL_REF_PATTERN.test(ref);
}

/**
 * Coarse src/href extraction ("粗查" per taskbook): quoted attribute values only. Good enough for
 * generated single-page apps; not a full HTML parser.
 */
export function extractLocalReferences(html: string): string[] {
	const refs: string[] = [];
	const pattern = /\b(?:src|href)\s*=\s*("([^"]*)"|'([^']*)')/gi;
	for (const match of html.matchAll(pattern)) {
		const raw = match[2] ?? match[3] ?? "";
		const trimmed = raw.trim();
		if (trimmed === "" || isExternalReference(trimmed)) continue;
		refs.push(trimmed);
	}
	return refs;
}

/** Strip query/hash so "/app.js?v=2" checks "/app.js". */
export function stripRefSuffix(ref: string): string {
	const cut = ref.search(/[?#]/);
	return cut >= 0 ? ref.slice(0, cut) : ref;
}

export interface StaticRootReport {
	checkedReferences: number;
	missing: string[];
	indexTooLarge: boolean;
}

/** Validate one candidate static root; null when it has no index.html. */
export async function validateStaticRoot(rootDir: string, fs: ValidateFs): Promise<StaticRootReport | null> {
	const indexSize = await fs.statSize(join(rootDir, "index.html"));
	if (indexSize === null) return null;
	const report: StaticRootReport = {
		checkedReferences: 0,
		missing: [],
		indexTooLarge: indexSize > MAX_INDEX_HTML_BYTES,
	};
	if (report.indexTooLarge) return report;
	const html = (await fs.readFile(join(rootDir, "index.html"))) ?? "";
	for (const ref of extractLocalReferences(html)) {
		const path = stripRefSuffix(ref);
		if (path === "") continue;
		// site-absolute refs resolve against the static root; vite also serves them from public/
		const relative = path.startsWith("/") ? path.slice(1) : path;
		report.checkedReferences += 1;
		const direct = await fs.statSize(join(rootDir, relative));
		if (direct !== null) continue;
		const fromPublic = await fs.statSize(join(rootDir, "public", relative));
		if (fromPublic !== null) continue;
		report.missing.push(path);
	}
	return report;
}

/**
 * Full workspace contract check. "skipped" is a pass for build-type projects (package.json present
 * but no root-level index.html — e.g. backend-only or non-vite layouts); their servability is
 * enforced by the publish pipeline instead.
 */
export async function validateWorkspaceContract(
	ws: string,
	fs: ValidateFs = nodeValidateFs,
): Promise<WorkspaceValidation> {
	let hasPackageJson = false;
	for (const candidate of STATIC_ROOT_CANDIDATES) {
		const root = candidate === "." ? ws : join(ws, candidate);
		if ((await fs.statSize(join(root, "package.json"))) !== null) hasPackageJson = true;
		const report = await validateStaticRoot(root, fs);
		if (report === null) continue;
		const label = candidate === "." ? "工作区根目录" : `${candidate}/`;
		if (report.indexTooLarge) {
			return {
				kind: "failed",
				problems: [`${label}index.html 超过 ${Math.round(MAX_INDEX_HTML_BYTES / 1024 / 1024)}MB 上限`],
			};
		}
		if (report.missing.length > 0) {
			const list = report.missing.slice(0, 20).join("、");
			const more = report.missing.length > 20 ? ` 等 ${report.missing.length} 项` : "";
			return { kind: "failed", problems: [`${label}index.html 引用的文件缺失：${list}${more}`] };
		}
		return { kind: "ok", staticRoot: root, checkedReferences: report.checkedReferences };
	}
	if (hasPackageJson) {
		return { kind: "skipped", reason: "构建型项目（无根级 index.html），发布管线负责产物校验" };
	}
	return { kind: "failed", problems: ["缺少 index.html（已检查工作区根目录、frontend/、web/）"] };
}
