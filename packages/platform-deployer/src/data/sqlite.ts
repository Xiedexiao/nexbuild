// SQLite inspection for the 数据库 tab: Node 24's built-in node:sqlite (DatabaseSync, readOnly) is
// used against a temporary copy of the fetched volume file, so the app's own database is never
// opened by the deployer and never locked by the platform.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import type { SqliteRowsDto, SqliteTablesDto } from "@nexbuild/platform-shared";

export interface SqliteTableInfo {
	name: string;
	rowCount: number | null;
}

export interface SqliteInspection {
	tables: SqliteTablesDto["tables"];
	schema: SqliteTablesDto["schema"];
}

/** SQLite value -> JSON primitive (the DTO only allows string | number | null). */
export function toJsonValue(value: unknown): string | number | null {
	if (value === null || value === undefined) return null;
	if (typeof value === "number" || typeof value === "string") return value;
	if (typeof value === "bigint") return value.toString();
	if (value instanceof Uint8Array) return `[blob ${value.byteLength} bytes]`;
	if (typeof value === "boolean") return value ? 1 : 0;
	return String(value);
}

function quoteIdentifier(name: string): string {
	return `"${name.replaceAll('"', '""')}"`;
}

function isInternalTable(name: string): boolean {
	return name.startsWith("sqlite_");
}

/**
 * Open a sqlite file read-only on a scratch copy and read its schema. The copy keeps the platform
 * strictly read-only with respect to the app's volume; a companion -wal file (when present) is
 * copied next to it so recently committed rows are visible.
 */
export async function withSqliteCopy<T>(
	fileName: string,
	data: Buffer,
	walData: Buffer | null,
	fn: (db: DatabaseSync) => T,
): Promise<T> {
	const dir = await mkdtemp(join(tmpdir(), "nb-sqlite-"));
	const dbPath = join(dir, fileName);
	try {
		await writeFile(dbPath, data);
		if (walData !== null) await writeFile(`${dbPath}-wal`, walData);
		const db = new DatabaseSync(dbPath, { readOnly: true, enableForeignKeyConstraints: false });
		try {
			return fn(db);
		} finally {
			db.close();
		}
	} finally {
		await rm(dir, { recursive: true, force: true }).catch(() => undefined);
	}
}

export function inspectSqlite(db: DatabaseSync, path: string): SqliteInspection {
	const objects = db
		.prepare("SELECT name, type, sql FROM sqlite_master WHERE type IN ('table','view') ORDER BY name")
		.all() as { name: string; type: string; sql: string | null }[];
	const tables: SqliteTablesDto["tables"] = [];
	const schema: SqliteTablesDto["schema"] = [];
	for (const object of objects) {
		if (isInternalTable(object.name)) continue;
		let rowCount: number | null = null;
		try {
			const row = db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(object.name)}`).get() as
				| { count: number | bigint }
				| undefined;
			rowCount = row === undefined ? null : Number(row.count);
		} catch {
			rowCount = null; // virtual/sharded tables may refuse COUNT(*)
		}
		tables.push({ name: object.name, rowCount });
		schema.push({ name: object.name, sql: object.sql ?? null });
	}
	void path;
	return { tables, schema };
}

export interface ReadRowsInput {
	table: string;
	limit: number;
	offset: number;
}

export function readSqliteRows(db: DatabaseSync, path: string, input: ReadRowsInput): SqliteRowsDto {
	const known = db
		.prepare("SELECT name FROM sqlite_master WHERE type IN ('table','view') AND name = ?")
		.get(input.table) as { name: string } | undefined;
	if (known === undefined) throw new Error(`table not found: ${input.table}`);
	const totalRow = db.prepare(`SELECT COUNT(*) AS count FROM ${quoteIdentifier(input.table)}`).get() as
		| { count: number | bigint }
		| undefined;
	const total = totalRow === undefined ? null : Number(totalRow.count);
	const statement = db.prepare(
		`SELECT * FROM ${quoteIdentifier(input.table)} LIMIT ${Math.max(0, Math.floor(input.limit))} OFFSET ${Math.max(0, Math.floor(input.offset))}`,
	);
	const rows = statement.all() as Record<string, unknown>[];
	const columns =
		rows.length > 0 ? Object.keys(rows[0] as Record<string, unknown>) : statement.columns().map((c) => c.name);
	return {
		path,
		table: input.table,
		columns,
		rows: rows.map((row) => columns.map((column) => toJsonValue(row[column]))),
		total,
		offset: input.offset,
		limit: input.limit,
		truncated: total !== null ? input.offset + rows.length < total : rows.length === input.limit,
	};
}
