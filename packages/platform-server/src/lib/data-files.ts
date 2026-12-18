// Workspace data browser (workbench "数据库" tab): locate, classify and read the data files a
// generated app works with, plus a read-only SQLite inspector built on Node 24's stdlib node:sqlite.
//
// Scan layout inside WORKSPACES_DIR/{projectIdHash} (taskbook D2 data-browser addendum):
//   data/**                                        every regular file (unknown extensions -> "other")
//   backend/**/*.{json,sqlite,db,csv,txt,md}       backend-side data/config files
//   *.{json,sqlite,db,csv}                         top-level data files only
// Excluded directories are shared with the file tree (node_modules/.git/.sessions/.pi-agent/...).
// Reads are read-only by construction: text reads are byte-capped, SQLite is opened with
// `{ readOnly: true }` and every statement is a SELECT/PRAGMA. Nothing here ever writes.
//
// The SQLite inspector runs in a worker thread (sqlite-inspector.worker.ts): node:sqlite is a
// synchronous-only driver, and a 64 MB database plus a per-table COUNT(*) would otherwise block
// this replica's event loop — SSE heartbeats, liveness probe and every reverse proxy included.
import type { Dirent, Stats } from "node:fs";
import { existsSync, statSync } from "node:fs";
import { open, readdir, stat } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import type { DataFileDto, DataFileKind, ErrorCode } from "@nexbuild/platform-shared";
import { ApiError } from "./errors.ts";
import { WORKSPACE_EXCLUDED_DIRS } from "./files.ts";

/** Hard cap on listed data files (a runaway workspace must not blow up the response). */
export const DATA_FILE_MAX_FILES = 200;
/** Text/json/csv content cap; larger files come back truncated. */
export const DATA_FILE_CONTENT_MAX_BYTES = 512 * 1024;
/** SQLite files above this size are refused (opening a huge DB in the api process is not useful). */
export const SQLITE_MAX_BYTES = 64 * 1024 * 1024;
export const SQLITE_ROWS_DEFAULT_LIMIT = 50;
export const SQLITE_ROWS_MAX_LIMIT = 200;

const SQLITE_EXTENSIONS: ReadonlySet<string> = new Set([".sqlite", ".sqlite3", ".db"]);
const BACKEND_EXTENSIONS: ReadonlySet<string> = new Set([".json", ".sqlite", ".sqlite3", ".db", ".csv", ".txt", ".md"]);
const ROOT_EXTENSIONS: ReadonlySet<string> = new Set([".json", ".sqlite", ".sqlite3", ".db", ".csv"]);
const TEXT_EXTENSIONS: ReadonlySet<string> = new Set([".txt", ".md", ".log", ".yaml", ".yml", ".env", ".ini", ".toml"]);

/** Classify one file by extension into the frozen DATA_FILE_KINDS. */
export function dataFileKind(filePath: string): DataFileKind {
	const ext = path.extname(filePath).toLowerCase();
	if (ext === ".json") return "json";
	if (SQLITE_EXTENSIONS.has(ext)) return "sqlite";
	if (ext === ".csv") return "csv";
	if (TEXT_EXTENSIONS.has(ext)) return "text";
	return "other";
}

export function isSqlitePath(filePath: string): boolean {
	return SQLITE_EXTENSIONS.has(path.extname(filePath).toLowerCase());
}

/** Text-like kinds whose content is returned inline (binary kinds answer content=null). */
export function isTextLikeKind(kind: DataFileKind): boolean {
	return kind === "json" || kind === "csv" || kind === "text";
}

interface CandidateFile {
	absolute: string;
	relative: string;
}

async function collectFiles(
	root: string,
	dir: string,
	relativePrefix: string,
	accept: (name: string) => boolean,
	into: CandidateFile[],
): Promise<boolean> {
	let truncated = false;
	let children: Dirent[];
	try {
		children = await readdir(dir, { withFileTypes: true });
	} catch {
		return false; // unreadable / missing directory
	}
	children.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const child of children) {
		if (child.isDirectory()) {
			if (WORKSPACE_EXCLUDED_DIRS.has(child.name)) continue;
			const nested = await collectFiles(
				root,
				path.join(dir, child.name),
				`${relativePrefix}${child.name}/`,
				accept,
				into,
			);
			if (nested) truncated = true;
			continue;
		}
		if (!child.isFile()) continue; // symlinks and sockets are never listed
		if (!accept(child.name)) continue;
		if (into.length >= DATA_FILE_MAX_FILES) {
			truncated = true;
			continue;
		}
		const absolute = path.join(dir, child.name);
		into.push({ absolute, relative: `${relativePrefix}${child.name}` });
	}
	return truncated;
}

export interface WorkspaceDataScan {
	files: DataFileDto[];
	truncated: boolean;
}

/**
 * Scan the workspace data roots. Returns workspace-relative posix paths, sorted, capped at
 * DATA_FILE_MAX_FILES; `truncated` is true when the cap (or an unreadable subtree) hid files.
 */
export async function scanWorkspaceDataFiles(workspaceRoot: string): Promise<WorkspaceDataScan> {
	const candidates: CandidateFile[] = [];
	let truncated = false;
	const acceptAll = (): boolean => true;

	const dataDir = path.join(workspaceRoot, "data");
	truncated = (await collectFiles(workspaceRoot, dataDir, "data/", acceptAll, candidates)) || truncated;

	const backendDir = path.join(workspaceRoot, "backend");
	truncated =
		(await collectFiles(
			workspaceRoot,
			backendDir,
			"backend/",
			(name) => BACKEND_EXTENSIONS.has(path.extname(name).toLowerCase()),
			candidates,
		)) || truncated;

	// Top-level data files only (no recursion): json/sqlite/db/csv.
	let rootChildren: Dirent[] = [];
	try {
		rootChildren = await readdir(workspaceRoot, { withFileTypes: true });
	} catch {
		rootChildren = [];
	}
	rootChildren.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
	for (const child of rootChildren) {
		if (!child.isFile()) continue;
		if (!ROOT_EXTENSIONS.has(path.extname(child.name).toLowerCase())) continue;
		if (candidates.length >= DATA_FILE_MAX_FILES) {
			truncated = true;
			break;
		}
		candidates.push({ absolute: path.join(workspaceRoot, child.name), relative: child.name });
	}

	const files: DataFileDto[] = [];
	for (const candidate of candidates) {
		let info: Stats;
		try {
			info = await stat(candidate.absolute);
		} catch {
			continue; // vanished mid-scan
		}
		files.push({
			path: candidate.relative,
			size: info.size,
			kind: dataFileKind(candidate.relative),
			modifiedAt: info.mtime !== undefined ? info.mtime.toISOString() : null,
			source: "workspace",
		});
	}
	files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
	return { files, truncated };
}

/**
 * Containment check for a requested data path. Only the scanned roots are addressable: data/**,
 * backend/** and top-level json/sqlite/db/csv files. Absolute paths, ".." segments and anything
 * resolving outside the workspace are rejected with 400 VALIDATION.
 */
export function resolveDataFilePath(workspaceRoot: string, relativePath: string): string {
	const requested = relativePath.trim();
	if (requested.length === 0) throw ApiError.validation("path is required");
	if (path.isAbsolute(requested) || /^[a-zA-Z]:/.test(requested)) {
		throw ApiError.validation("path must be relative to the project workspace");
	}
	const segments = requested.split(/[\\/]+/).filter((segment) => segment.length > 0);
	if (segments.some((segment) => segment === "." || segment === "..")) {
		throw ApiError.validation("path must not contain . or .. segments");
	}
	const normalized = segments.join("/");
	if (normalized.length === 0) throw ApiError.validation("path is required");
	const ext = path.extname(normalized).toLowerCase();

	const inData = segments[0] === "data";
	const inBackend = segments[0] === "backend";
	if (inData) {
		if (segments.length < 2) throw ApiError.validation("path must point to a file below data/");
	} else if (inBackend) {
		if (segments.length < 2) throw ApiError.validation("path must point to a file below backend/");
		if (!BACKEND_EXTENSIONS.has(ext)) {
			throw ApiError.validation(`backend data files must be one of ${[...BACKEND_EXTENSIONS].join(", ")}`);
		}
	} else if (segments.length > 1 || !ROOT_EXTENSIONS.has(ext)) {
		throw ApiError.validation("only data/**, backend/** and top-level json/sqlite/db/csv files are browseable");
	}
	for (const segment of segments.slice(0, -1)) {
		if (WORKSPACE_EXCLUDED_DIRS.has(segment)) {
			throw ApiError.validation(`path is inside an excluded directory: ${segment}`);
		}
	}

	const rootResolved = path.resolve(workspaceRoot);
	const resolved = path.resolve(rootResolved, normalized);
	if (resolved !== rootResolved && !resolved.startsWith(`${rootResolved}${path.sep}`)) {
		throw ApiError.validation("path escapes the project workspace");
	}
	return resolved;
}

export interface DataFileContent {
	path: string;
	kind: DataFileKind;
	size: number;
	content: string | null;
	truncated: boolean;
}

/** Read one data file: text-like kinds inline (byte-capped), binary kinds metadata-only. */
export async function readDataFileContent(absolute: string, relativePath: string): Promise<DataFileContent> {
	let info: Stats;
	try {
		info = await stat(absolute);
	} catch {
		throw ApiError.notFound(`data file not found: ${relativePath}`);
	}
	if (!info.isFile()) throw ApiError.validation(`path is not a file: ${relativePath}`);
	const kind = dataFileKind(relativePath);
	if (!isTextLikeKind(kind)) {
		return { path: relativePath, kind, size: info.size, content: null, truncated: info.size > 0 };
	}
	const truncated = info.size > DATA_FILE_CONTENT_MAX_BYTES;
	const handle = await open(absolute, "r");
	try {
		const readLength = Math.min(info.size, DATA_FILE_CONTENT_MAX_BYTES);
		const buffer = Buffer.alloc(readLength);
		const { bytesRead } = await handle.read(buffer, 0, readLength, 0);
		return {
			path: relativePath,
			kind,
			size: info.size,
			content: buffer.subarray(0, bytesRead).toString("utf8"),
			truncated,
		};
	} finally {
		await handle.close();
	}
}

export interface SqliteTableInfo {
	name: string;
	rowCount: number | null;
	sql: string | null;
}

/** Quote a SQLite identifier (double quotes, embedded quotes doubled). */
export function quoteSqliteIdentifier(name: string): string {
	return `"${name.replace(/"/g, '""')}"`;
}

// ---------------------------------------------------------------------------
// Synchronous inspection core. Everything below this banner runs INSIDE the
// inspector worker thread (sqlite-inspector.worker.ts); see runSqliteInspection.
// ---------------------------------------------------------------------------

/** One inspection request; `absolute`/`relativePath` are pre-validated by resolveDataFilePath. */
export type SqliteInspection =
	| { op: "tables"; absolute: string; relativePath: string }
	| { op: "rows"; absolute: string; relativePath: string; table: string; limit: number; offset: number };

export type SqliteInspectionResult = SqliteTableInfo[] | SqliteRowsResult;

/** ApiError flattened for postMessage; rebuilt on the calling thread so routes see a real ApiError. */
export interface SerializedApiError {
	apiError: true;
	statusCode: number;
	code: ErrorCode;
	message: string;
	details: unknown;
	retryable: boolean | undefined;
}

export function serializeApiError(error: unknown): SerializedApiError | { apiError: false; message: string } {
	if (error instanceof ApiError) {
		return {
			apiError: true,
			statusCode: error.statusCode,
			code: error.code,
			message: error.message,
			details: error.details,
			retryable: error.retryable,
		};
	}
	return { apiError: false, message: error instanceof Error ? error.message : String(error) };
}

export function reviveApiError(error: SerializedApiError | { apiError: false; message: string }): ApiError {
	if (error.apiError) {
		return new ApiError(error.statusCode, error.code, error.message, error.details, error.retryable);
	}
	return ApiError.internal(error.message);
}

/** Guard the file (exists, regular, size cap) and only then open it read-only. */
function openSqliteReadOnly(absolute: string, relativePath: string): DatabaseSync {
	let info: Stats;
	try {
		info = statSync(absolute);
	} catch {
		throw ApiError.notFound(`data file not found: ${relativePath}`);
	}
	if (!info.isFile()) throw ApiError.validation(`path is not a file: ${relativePath}`);
	if (info.size > SQLITE_MAX_BYTES) {
		throw ApiError.validation(
			`sqlite file is too large to inspect (${info.size} bytes; limit ${SQLITE_MAX_BYTES} bytes)`,
		);
	}
	try {
		return new DatabaseSync(absolute, { readOnly: true });
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		throw ApiError.validation(`not a readable sqlite database: ${reason}`);
	}
}

/**
 * Run `fn` against a read-only handle, always closing it. SQLite defers the file-header check
 * until the first statement, so any driver error here is reported as a readable 400 instead of
 * escaping as a 500 (the checked ApiErrors pass through untouched).
 */
function withSqlite<T>(absolute: string, relativePath: string, fn: (db: DatabaseSync) => T): T {
	const db = openSqliteReadOnly(absolute, relativePath);
	try {
		return fn(db);
	} catch (error) {
		if (error instanceof ApiError) throw error;
		const reason = error instanceof Error ? error.message : String(error);
		throw ApiError.validation(`not a readable sqlite database: ${reason}`);
	} finally {
		db.close();
	}
}

function listSqliteTables(db: DatabaseSync): { name: string; sql: string | null }[] {
	const rows = db
		.prepare("SELECT name, sql FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name")
		.all() as { name: string; sql: string | null }[];
	return rows.map((row) => ({ name: String(row.name), sql: row.sql === null ? null : String(row.sql) }));
}

function countRows(db: DatabaseSync, table: string): number | null {
	try {
		const countRow = db.prepare(`SELECT COUNT(*) AS c FROM ${quoteSqliteIdentifier(table)}`).get() as
			| { c: number | bigint }
			| undefined;
		return countRow === undefined ? null : Number(countRow.c);
	} catch {
		return null; // virtual/shadow tables can refuse a count
	}
}

/** Tables + per-table row counts (read-only). */
function readTablesSync(absolute: string, relativePath: string): SqliteTableInfo[] {
	return withSqlite(absolute, relativePath, (db) =>
		listSqliteTables(db).map((table) => ({
			name: table.name,
			rowCount: countRows(db, table.name),
			sql: table.sql,
		})),
	);
}

function readRowsSync(
	absolute: string,
	relativePath: string,
	table: string,
	limit: number,
	offset: number,
): SqliteRowsResult {
	return withSqlite(absolute, relativePath, (db) => {
		const known = listSqliteTables(db).map((item) => item.name);
		if (!known.includes(table)) {
			throw ApiError.validation(`unknown table: ${table}`);
		}
		const statement = db.prepare(`SELECT * FROM ${quoteSqliteIdentifier(table)} LIMIT ? OFFSET ?`);
		const columns = statement.columns().map((column) => column.name);
		const rawRows = statement.all(limit, offset) as Record<string, unknown>[];
		const rows = rawRows.map((row) => columns.map((column) => toSqliteCellValue(row[column])));
		const total = countRows(db, table);
		return {
			columns,
			rows,
			total,
			offset,
			limit,
			truncated: total !== null && offset + rawRows.length < total,
		};
	});
}

/** Dispatch one inspection synchronously. Worker-thread entry point; throws ApiError. */
export function runSqliteInspectionSync(inspection: SqliteInspection): SqliteInspectionResult {
	if (inspection.op === "tables") return readTablesSync(inspection.absolute, inspection.relativePath);
	return readRowsSync(
		inspection.absolute,
		inspection.relativePath,
		inspection.table,
		inspection.limit,
		inspection.offset,
	);
}

// ---------------------------------------------------------------------------
// Worker dispatch (runs on the api event loop, but never blocks it)
// ---------------------------------------------------------------------------

/**
 * node:sqlite only ships a synchronous driver, so inspecting a database on the api thread freezes
 * every concurrent request on that replica — SSE heartbeats, /health/live and all reverse proxies
 * included — for as long as the queries take (a 64 MB file plus one COUNT(*) per table is easily
 * hundreds of milliseconds, and the liveness probe then gets the replica killed). The work is
 * therefore handed to a short-lived worker thread and the event loop only awaits the reply.
 */
export const SQLITE_INSPECTOR_CONCURRENCY = 2;
/** Wall-clock budget per inspection; a pathological file must not pin a thread forever. */
export const SQLITE_INSPECTOR_TIMEOUT_MS = 15_000;

const inspectorCompiled = new URL("./sqlite-inspector.worker.js", import.meta.url);
const inspectorSource = new URL("./sqlite-inspector.worker.ts", import.meta.url);
/** dist/ runs the compiled worker; tests and `npm run dev` run the .ts source (Node strips types). */
const INSPECTOR_WORKER_URL = existsSync(fileURLToPath(inspectorCompiled)) ? inspectorCompiled : inspectorSource;

let inspectorSlotsInUse = 0;
const inspectorWaiters: (() => void)[] = [];

async function acquireInspectorSlot(): Promise<void> {
	if (inspectorSlotsInUse < SQLITE_INSPECTOR_CONCURRENCY) {
		inspectorSlotsInUse += 1;
		return;
	}
	// Wait for a hand-off: the releaser transfers its slot rather than freeing and re-taking it, so a
	// caller slipping in between cannot over-subscribe the cap.
	await new Promise<void>((resolve) => inspectorWaiters.push(resolve));
}

function releaseInspectorSlot(): void {
	const next = inspectorWaiters.shift();
	if (next !== undefined) next();
	else inspectorSlotsInUse -= 1;
}

type InspectorReply =
	| { ok: true; result: SqliteInspectionResult }
	| { ok: false; error: SerializedApiError | { apiError: false; message: string } };

function inspectInWorker(inspection: SqliteInspection): Promise<SqliteInspectionResult> {
	return new Promise<SqliteInspectionResult>((resolve, reject) => {
		const worker = new Worker(INSPECTOR_WORKER_URL, { workerData: inspection });
		let settled = false;
		let timer: ReturnType<typeof setTimeout> | undefined;
		const finish = (error: unknown, result?: SqliteInspectionResult): void => {
			if (settled) return;
			settled = true;
			if (timer !== undefined) clearTimeout(timer);
			void worker.terminate();
			if (error !== null && error !== undefined) reject(error);
			else resolve(result as SqliteInspectionResult);
		};
		timer = setTimeout(() => {
			finish(
				new ApiError(
					504,
					"UPSTREAM",
					`sqlite inspection timed out after ${SQLITE_INSPECTOR_TIMEOUT_MS}ms`,
					undefined,
					true,
				),
			);
		}, SQLITE_INSPECTOR_TIMEOUT_MS);
		worker.once("message", (reply: InspectorReply) => {
			if (reply.ok) finish(null, reply.result);
			else finish(reviveApiError(reply.error));
		});
		worker.once("error", (error: Error) => {
			finish(ApiError.validation(`not a readable sqlite database: ${error.message}`));
		});
		// Natural termination flushes the posted message first, so reaching this unsettled means the
		// thread died before replying (OOM kill, uncaught throw during module load).
		worker.once("exit", (code: number) => {
			finish(ApiError.internal(`sqlite inspector exited with code ${code}`));
		});
	});
}

async function runSqliteInspection(inspection: SqliteInspection): Promise<SqliteInspectionResult> {
	await acquireInspectorSlot();
	try {
		return await inspectInWorker(inspection);
	} finally {
		releaseInspectorSlot();
	}
}

/** Tables + per-table row counts (read-only). Runs off the event loop; see SQLITE_INSPECTOR_*. */
export async function readSqliteTables(absolute: string, relativePath: string): Promise<SqliteTableInfo[]> {
	const result = await runSqliteInspection({ op: "tables", absolute, relativePath });
	return result as SqliteTableInfo[];
}

export type SqliteCellValue = string | number | null;

/** JSON-safe projection of a sqlite value (blobs and huge integers become strings). */
export function toSqliteCellValue(value: unknown): SqliteCellValue {
	if (value === null || value === undefined) return null;
	if (typeof value === "number" || typeof value === "string") return value;
	if (typeof value === "bigint") {
		const asNumber = Number(value);
		return Number.isSafeInteger(asNumber) ? asNumber : value.toString();
	}
	if (value instanceof Uint8Array) return `[blob ${value.byteLength} bytes]`;
	if (typeof value === "boolean") return value ? 1 : 0;
	return String(value);
}

export interface SqliteRowsResult {
	columns: string[];
	rows: SqliteCellValue[][];
	total: number | null;
	offset: number;
	limit: number;
	truncated: boolean;
}

/**
 * Rows of one table. The table name must exist in sqlite_master (double-quoted afterwards, so an
 * arbitrary identifier can never reach the statement text). Runs off the event loop.
 */
export async function readSqliteRows(
	absolute: string,
	relativePath: string,
	table: string,
	limit: number,
	offset: number,
): Promise<SqliteRowsResult> {
	const result = await runSqliteInspection({ op: "rows", absolute, relativePath, table, limit, offset });
	return result as SqliteRowsResult;
}
