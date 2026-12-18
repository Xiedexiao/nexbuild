// Disk-level fallback for the "no file written" gates: models (qwen3 especially) often write files
// through bash (`cat > f <<EOF`, `node -e writeFileSync`) instead of the write/edit tools. Those
// writes never produce a write/edit tool event, so the tool-event bookkeeping alone misreports a
// productive run as "未写入任何文件". This scan finds source files modified after the prompt was sent.
import type { Dirent } from "node:fs";
import { readdir, stat } from "node:fs/promises";
import { extname, join } from "node:path";

/** Generated/installed trees: build output and dependency installs are not "the model wrote code". */
const SKIPPED_DIRS = new Set(["node_modules", "dist", "build", "coverage"]);

const SOURCE_EXTENSIONS = new Set([
	".ts",
	".tsx",
	".js",
	".jsx",
	".mjs",
	".cjs",
	".vue",
	".css",
	".scss",
	".less",
	".html",
	".json",
	".sql",
	".yml",
	".yaml",
	".toml",
	".env",
]);

/** Written by installs/builds, not by the model's implementation work. */
const SKIPPED_FILES = new Set(["package-lock.json"]);

/** Bounded walk: a pathological workspace must not stall turn finalization. */
const MAX_VISITED_ENTRIES = 20_000;

/**
 * Workspace-relative POSIX paths of source files whose mtime is after `sinceMs`. Dot-prefixed
 * entries are skipped (platform state: .sessions, .pi-agent, .pi-home, .npmrc, .nb-deps-pending).
 * Returns at most `limit` paths; unreadable entries are ignored.
 */
export async function findSourceFilesChangedSince(root: string, sinceMs: number, limit = 200): Promise<string[]> {
	const changed: string[] = [];
	const pending: string[] = [""];
	let visited = 0;
	while (pending.length > 0 && changed.length < limit && visited < MAX_VISITED_ENTRIES) {
		const rel = pending.pop() as string;
		let entries: Dirent[];
		try {
			entries = await readdir(join(root, rel), { withFileTypes: true });
		} catch {
			continue;
		}
		for (const entry of entries) {
			visited += 1;
			if (entry.name.startsWith(".")) continue;
			const childRel = rel === "" ? entry.name : `${rel}/${entry.name}`;
			if (entry.isDirectory()) {
				if (!SKIPPED_DIRS.has(entry.name)) pending.push(childRel);
				continue;
			}
			if (!entry.isFile() || SKIPPED_FILES.has(entry.name)) continue;
			if (!SOURCE_EXTENSIONS.has(extname(entry.name).toLowerCase())) continue;
			try {
				if ((await stat(join(root, childRel))).mtimeMs > sinceMs) changed.push(childRel);
			} catch {
				// vanished between readdir and stat
			}
			if (changed.length >= limit) break;
		}
	}
	return changed.sort();
}
