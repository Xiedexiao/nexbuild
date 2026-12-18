// F5 source export: workspace scan + ZIP streaming.
// The workspace root is WORKSPACES_DIR/{sha256(projectId)[:24]} (frozen convention, see lib/files.ts).
// Excluded from the archive: generated/dependency/agent state directories (node_modules, .git,
// .sessions, .pi-home, .pi-agent, dist) and platform-managed root files (AGENTS.md, .npmrc,
// .mcp.json, .nb-deps-pending) —— 与代码区的隐藏口径一致，导出物只含应用源码。
// Symlinks are skipped, never followed: a link escaping the workspace must not leak host files
// into a downloadable archive.
import type { Dirent } from "node:fs";
import { createReadStream } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import path from "node:path";
import type { Readable } from "node:stream";
import { MAX_LIST_ENTRIES, WORKSPACE_EXCLUDED_DIRS, WORKSPACE_EXCLUDED_FILES } from "./files.ts";
import { createZipStream, type ZipSourceFile } from "./zip.ts";

/** Directories never copied into the export (superset of the workspace-tree exclusions). */
export const EXPORT_EXCLUDED_DIRS: ReadonlySet<string> = new Set([...WORKSPACE_EXCLUDED_DIRS, ".pi-home"]);

/**
 * Store-only ZIP limits: the 16-bit entry count and the 32-bit size fields have no zip64 escape
 * here, so the scan refuses an over-large workspace up front rather than letting the writer throw
 * after the HTTP response has already started streaming.
 */
export const EXPORT_MAX_FILES = MAX_LIST_ENTRIES;
const MAX_ENTRY_BYTES = 0xffffffff;

export interface ExportFile {
	/** Posix path relative to the workspace root; also the ZIP entry name. */
	path: string;
	absolutePath: string;
	size: number;
	mtime: Date;
}

export interface ExportScan {
	root: string;
	files: ExportFile[];
	totalBytes: number;
	/** True when the workspace holds more files than the store-only writer can index. */
	truncated: boolean;
	/** First file whose size exceeds the store-only writer's 4 GiB address space. */
	oversizedFile: string | null;
}

function toPosix(relativePath: string): string {
	return relativePath.split(path.sep).join("/");
}

/** Depth-first, name-sorted scan of the exportable files; [] when the root does not exist yet. */
export async function scanWorkspaceForExport(root: string, limit: number = MAX_LIST_ENTRIES): Promise<ExportScan> {
	const files: ExportFile[] = [];
	let totalBytes = 0;
	let truncated = false;
	let oversizedFile: string | null = null;
	const empty = (): ExportScan => ({ root, files, totalBytes, truncated, oversizedFile });
	let rootStat: Awaited<ReturnType<typeof stat>> | undefined;
	try {
		rootStat = await stat(root);
	} catch {
		return empty(); // no turn has produced a workspace yet
	}
	if (rootStat === undefined || !rootStat.isDirectory()) return empty();

	const stack: string[] = [root];
	while (stack.length > 0) {
		const dir = stack.pop();
		if (dir === undefined) break;
		let children: Dirent[];
		try {
			children = await readdir(dir, { withFileTypes: true });
		} catch {
			continue; // unreadable directory: skip rather than fail the whole export
		}
		children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
		for (const child of children) {
			if (files.length >= limit) {
				truncated = true;
				break;
			}
			if (child.isSymbolicLink()) continue;
			const absolutePath = path.join(dir, child.name);
			if (child.isDirectory()) {
				if (EXPORT_EXCLUDED_DIRS.has(child.name)) continue;
				stack.push(absolutePath);
				continue;
			}
			if (!child.isFile()) continue;
			// 平台管理的根文件（AGENTS.md 引擎提示词、.mcp.json 内嵌密钥等）不进导出包，与代码区口径一致。
			if (dir === root && WORKSPACE_EXCLUDED_FILES.has(child.name)) continue;
			let size = 0;
			let mtime = new Date(0);
			try {
				const info = await stat(absolutePath);
				size = info.size;
				mtime = info.mtime;
			} catch {
				continue; // vanished mid-walk (a generation turn may be running)
			}
			const relativePath = toPosix(path.relative(root, absolutePath));
			if (size > MAX_ENTRY_BYTES && oversizedFile === null) oversizedFile = relativePath;
			files.push({ path: relativePath, absolutePath, size, mtime });
			totalBytes += size;
		}
		if (truncated) break;
	}
	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { root, files, totalBytes, truncated, oversizedFile };
}

async function* zipSources(files: ExportFile[]): AsyncGenerator<ZipSourceFile> {
	for (const file of files) {
		yield {
			path: file.path,
			size: file.size,
			mtime: file.mtime,
			read: () => createReadStream(file.absolutePath),
		};
	}
}

/**
 * Store-only ZIP of the scanned files. No content-length is advertised anywhere: a generation
 * turn may still be writing the workspace while the archive streams, so the response is chunked.
 */
export function createWorkspaceZipStream(scan: ExportScan): Readable {
	return createZipStream(zipSources(scan.files));
}
