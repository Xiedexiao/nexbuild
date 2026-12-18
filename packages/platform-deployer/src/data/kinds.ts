// Data-file classification + path containment for the workbench 数据库 tab (read-only view of a
// published app's data volume). Pure helpers so the caps and containment rules are unit-testable.
import { DATA_FILE_KINDS, type DataFileKind } from "@nexbuild/platform-shared";

const EXTENSION_KINDS: Record<string, DataFileKind> = {
	json: "json",
	jsonl: "json",
	ndjson: "json",
	geojson: "json",
	db: "sqlite",
	sqlite: "sqlite",
	sqlite3: "sqlite",
	db3: "sqlite",
	csv: "csv",
	tsv: "csv",
	txt: "text",
	log: "text",
	md: "text",
	yml: "text",
	yaml: "text",
	toml: "text",
	ini: "text",
	conf: "text",
	cfg: "text",
	env: "text",
	xml: "text",
	html: "text",
	css: "text",
	js: "text",
	mjs: "text",
	ts: "text",
	sql: "text",
	sh: "text",
};

/** Where app data lives inside the runtime container (frozen by the container spec). */
export const APP_DATA_MOUNT = "/data";
/** Directory names never listed (build/dependency noise, not user data). */
export const SKIP_DIR_SEGMENTS = new Set([
	"node_modules",
	".git",
	".cache",
	".npm",
	".local",
	"__pycache__",
	".venv",
	".sessions",
	".pi-agent",
]);

export const DATA_LIST_MAX_FILES = 200;
export const DATA_LIST_MAX_DEPTH = 1;
export const DATA_LIST_MAX_STREAM_BYTES = 8 * 1024 * 1024;
export const DATA_TEXT_MAX_BYTES = 512 * 1024;
export const DATA_SQLITE_MAX_BYTES = 32 * 1024 * 1024;
export const DATA_ROWS_MAX_LIMIT = 200;
export const DATA_ROWS_DEFAULT_LIMIT = 50;

export function classifyDataFile(path: string): DataFileKind {
	const name = path.slice(path.lastIndexOf("/") + 1);
	const dot = name.lastIndexOf(".");
	if (dot <= 0) return "other";
	const kind = EXTENSION_KINDS[name.slice(dot + 1).toLowerCase()];
	return kind !== undefined && DATA_FILE_KINDS.includes(kind) ? kind : "other";
}

/** json/csv/text can be returned inline; sqlite and binaries are listed but never inlined. */
export function isInlineTextKind(kind: DataFileKind): boolean {
	return kind === "json" || kind === "csv" || kind === "text";
}

/**
 * Normalize a caller-supplied relative path and reject anything that could escape /data:
 * absolute paths, "..", empty segments, backslashes, NUL bytes.
 */
export function normalizeDataRelativePath(input: string): string | null {
	if (input === "" || input.includes("\0") || input.includes("\\")) return null;
	const trimmed = input.replace(/^\.\//, "").replace(/^\/+/, "");
	if (trimmed === "") return null;
	const segments: string[] = [];
	for (const segment of trimmed.split("/")) {
		if (segment === "" || segment === ".") continue;
		if (segment === "..") return null;
		segments.push(segment);
	}
	if (segments.length === 0) return null;
	return segments.join("/");
}

/** Absolute container path for a validated relative path. */
export function dataContainerPath(relative: string): string {
	return `${APP_DATA_MOUNT}/${relative}`;
}

/** Depth relative to /data: a top-level file is 0, a file in a subdirectory is 1. */
export function dataRelativeDepth(entryName: string, rootName: string): number {
	const normalized = entryName.replace(/^\.\//, "").replace(/\/$/, "");
	const prefix = rootName.replace(/\/$/, "");
	const rest =
		normalized === prefix
			? ""
			: normalized.startsWith(`${prefix}/`)
				? normalized.slice(prefix.length + 1)
				: normalized;
	if (rest === "") return -1;
	return rest.split("/").length - 1;
}

/** true when any path segment is on the skip list (node_modules etc.). */
export function hasSkippedSegment(path: string): boolean {
	return path.split("/").some((segment) => SKIP_DIR_SEGMENTS.has(segment));
}
