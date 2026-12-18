// 共享代码资产挖掘：从近期成功项目的真实工作区中收集小型、可复用的前端组件/hooks/utils 与
// 后端工具文件（排除骨架自带路径与大型业务页面），作为提案阶段的证据供 LLM 泛化生成
// skeleton:<key> 增量制品（运行时已支持 overlay + 配对评估 + 灰度回滚）。
import type { Dirent } from "node:fs";
import { readdir, readFile, stat } from "node:fs/promises";
import { join, relative, sep } from "node:path";
import { skeletonSourceDir } from "../engine/scaffold.ts";
import { workspacePath } from "../lib/workspace.ts";

const REUSABLE_ROOTS = [
	"frontend/src/components",
	"frontend/src/hooks",
	"frontend/src/utils",
	"frontend/src/lib",
	"backend/src/lib",
	"backend/src/utils",
	"backend/src/middleware",
] as const;
const ALLOWED_EXTENSIONS = new Set([".ts", ".tsx"]);
const MAX_FILE_BYTES = 4096;
const MAX_TOTAL_CANDIDATES = 6;

export interface ReusableCodeCandidate {
	/** Workspace-relative path (POSIX separators). */
	path: string;
	content: string;
	/** Number of successful projects in which this exact relative path was found. */
	projects: number;
}

function toPosix(path: string): string {
	return path.split(sep).join("/");
}

async function listRelativeFiles(root: string, dir = root): Promise<string[]> {
	const out: string[] = [];
	let entries: Dirent[];
	try {
		entries = await readdir(dir, { withFileTypes: true });
	} catch {
		return out;
	}
	for (const entry of entries) {
		if (entry.name === "node_modules" || entry.name.startsWith(".")) continue;
		const fullPath = join(dir, entry.name);
		if (entry.isDirectory()) {
			out.push(...(await listRelativeFiles(root, fullPath)));
		} else if (entry.isFile()) {
			out.push(toPosix(relative(root, fullPath)));
		}
	}
	return out;
}

async function readSmallText(path: string, maxBytes: number): Promise<string | null> {
	try {
		const info = await stat(path);
		if (!info.isFile() || info.size <= 0 || info.size > maxBytes) return null;
		return await readFile(path, "utf8");
	} catch {
		return null;
	}
}

/**
 * Collect reusable code candidates from recent successful project workspaces. Missing workspaces
 * (projects owned by another worker node) are skipped silently; never throws.
 */
export async function collectReusableCodeCandidates(args: {
	workspacesDir: string;
	projectIds: readonly string[];
	skeletonKey: string;
	maxFiles?: number;
}): Promise<ReusableCodeCandidate[]> {
	const maxFiles = args.maxFiles ?? MAX_TOTAL_CANDIDATES;
	if (maxFiles <= 0 || args.projectIds.length === 0) return [];
	let skeletonPaths: Set<string>;
	try {
		skeletonPaths = new Set(await listRelativeFiles(skeletonSourceDir(args.skeletonKey)));
	} catch {
		skeletonPaths = new Set();
	}
	const byPath = new Map<string, { content: string; projects: number; firstSeen: number }>();
	let seenIndex = 0;
	for (const projectId of args.projectIds) {
		const workspace = workspacePath(args.workspacesDir, projectId);
		for (const root of REUSABLE_ROOTS) {
			const absoluteRoot = join(workspace, root);
			const files = await listRelativeFiles(absoluteRoot);
			for (const rel of files) {
				const path = `${root}/${rel}`;
				if (skeletonPaths.has(path)) continue;
				if (!ALLOWED_EXTENSIONS.has(path.slice(path.lastIndexOf(".")))) continue;
				if (/(?:^|\/)(?:pages?|routes?)\//i.test(path)) continue;
				const content = await readSmallText(join(workspace, path), MAX_FILE_BYTES);
				if (content === null || content.trim() === "") continue;
				// Skip obvious business-specific pages or hardcoded skeleton defaults.
				if (/from ["'](?:react-router-dom|antd)["']/.test(content) && /useNavigate|Routes/.test(content)) continue;
				const existing = byPath.get(path);
				if (existing === undefined) {
					byPath.set(path, { content, projects: 1, firstSeen: seenIndex });
					seenIndex += 1;
				} else {
					existing.projects += 1;
				}
			}
		}
	}
	return [...byPath.entries()]
		.map(([path, entry]) => ({ path, content: entry.content, projects: entry.projects, firstSeen: entry.firstSeen }))
		.sort((a, b) => b.projects - a.projects || a.firstSeen - b.firstSeen)
		.slice(0, maxFiles)
		.map((candidate) => ({
			path: candidate.path,
			content: candidate.content,
			projects: candidate.projects,
		}));
}
