// Workspace filesystem access: directory listing and safe file reads (GET /projects/:id/files).
// The workspace root is WORKSPACES_DIR/{sha256hex(projectId).slice(0,24)}; all reads must stay
// inside it after path.resolve.
import type { Dirent, Stats } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { WorkspaceFileContentDto, WorkspaceFileDto } from "@nexbuild/platform-shared";
import { ApiError } from "./errors.ts";
import { workspaceDirName } from "./ids.ts";

export const WORKSPACE_EXCLUDED_DIRS: ReadonlySet<string> = new Set([
	"node_modules",
	".git",
	".sessions",
	".pi-agent",
	".pi-home",
	"dist",
]);

/** 平台管理的根文件不出现在代码区文件树（AGENTS.md 是引擎系统提示词、.mcp.json 内嵌解密密钥）。 */
export const WORKSPACE_EXCLUDED_FILES: ReadonlySet<string> = new Set([
	"AGENTS.md",
	".npmrc",
	".mcp.json",
	".nb-deps-pending",
]);

/** Text file reads are capped at 1MB (taskbook); larger files return truncated content. */
export const MAX_FILE_CONTENT_BYTES = 1024 * 1024;
export const MAX_LIST_ENTRIES = 10_000;

export function workspaceDirFor(workspacesDir: string, projectId: string): string {
	return path.join(workspacesDir, workspaceDirName(projectId));
}

function toPosix(relativePath: string): string {
	return relativePath.split(path.sep).join("/");
}

/** Flat, sorted file tree under root; excluded directories are skipped entirely. */
export async function listWorkspaceFiles(root: string, limit: number = MAX_LIST_ENTRIES): Promise<WorkspaceFileDto[]> {
	const entries: WorkspaceFileDto[] = [];
	let rootStat: Stats | undefined;
	try {
		rootStat = await stat(root);
	} catch {
		return entries; // workspace not created yet (no turn has run)
	}
	if (rootStat === undefined || !rootStat.isDirectory()) return entries;

	const stack: string[] = [root];
	while (stack.length > 0 && entries.length < limit) {
		const dir = stack.pop();
		if (dir === undefined) break;
		let children: Dirent[];
		try {
			children = await readdir(dir, { withFileTypes: true });
		} catch {
			continue; // unreadable directory — skip
		}
		children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const child of children) {
			if (entries.length >= limit) break;
			const full = path.join(dir, child.name);
			const relative = toPosix(path.relative(root, full));
			if (child.isDirectory()) {
				if (WORKSPACE_EXCLUDED_DIRS.has(child.name)) continue;
				entries.push({ path: relative, size: 0, dir: true });
				stack.push(full);
			} else if (child.isFile()) {
				if (dir === root && WORKSPACE_EXCLUDED_FILES.has(child.name)) continue;
				let size = 0;
				try {
					size = (await stat(full)).size;
				} catch {
					// vanished mid-walk; report 0
				}
				entries.push({ path: relative, size, dir: false });
			} else if (child.isSymbolicLink()) {
				// list but never follow symlinks (they could escape the workspace)
				entries.push({ path: relative, size: 0, dir: false });
			}
		}
	}
	entries.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return entries;
}

/** Resolve a user-supplied relative path inside root; throws on escape attempts. */
export function resolveInsideWorkspace(root: string, relativePath: string): string {
	const rootResolved = path.resolve(root);
	const resolved = path.resolve(root, relativePath);
	if (resolved !== rootResolved && !resolved.startsWith(`${rootResolved}${path.sep}`)) {
		throw ApiError.validation("path escapes the project workspace");
	}
	return resolved;
}

/** Read a workspace file as UTF-8, truncated to maxBytes. */
export async function readWorkspaceFileContent(
	root: string,
	relativePath: string,
	maxBytes: number = MAX_FILE_CONTENT_BYTES,
): Promise<WorkspaceFileContentDto> {
	if (relativePath.length === 0 || relativePath === "/" || relativePath === ".") {
		throw ApiError.validation("path must point to a file");
	}
	const resolved = resolveInsideWorkspace(root, relativePath);
	// 平台管理文件/目录不通过该端点读出：.mcp.json 与 .pi-agent/models.json 内嵌解密后的密钥，
	// AGENTS.md 是引擎提示词。按 notFound 处理，不泄露存在性。
	const segments = toPosix(path.normalize(relativePath)).split("/");
	if (
		WORKSPACE_EXCLUDED_DIRS.has(segments[0] ?? "") ||
		(segments.length === 1 && WORKSPACE_EXCLUDED_FILES.has(segments[0] ?? ""))
	) {
		throw ApiError.notFound(`file not found: ${relativePath}`);
	}
	let fileStat: Stats;
	try {
		fileStat = await stat(resolved);
	} catch {
		throw ApiError.notFound(`file not found: ${relativePath}`);
	}
	if (fileStat.isDirectory()) {
		throw ApiError.validation(`path is a directory: ${relativePath}`);
	}
	const size = fileStat.size;
	const truncated = size > maxBytes;
	const handle = await open(resolved, "r");
	try {
		const readLength = Math.min(size, maxBytes);
		const buffer = Buffer.alloc(readLength);
		const { bytesRead } = await handle.read(buffer, 0, readLength, 0);
		return {
			path: toPosix(path.normalize(relativePath)),
			content: buffer.subarray(0, bytesRead).toString("utf8"),
			size,
			truncated,
		};
	} finally {
		await handle.close();
	}
}
