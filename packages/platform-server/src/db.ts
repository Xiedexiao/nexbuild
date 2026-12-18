// Top-level db module: pg pool + drizzle instance and the migration folder resolution.
// Kept at src/ top level so `new URL("../drizzle", import.meta.url)` resolves to
// packages/platform-server/drizzle from BOTH src/ (tests, dev) and dist/ (production),
// exactly as the taskbook prescribes.
import { fileURLToPath } from "node:url";
import * as schema from "@nexbuild/platform-shared/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import { Pool } from "pg";
import type { Db } from "./deps.ts";

/** Absolute path of the generated drizzle migrations directory (package root /drizzle). */
export function migrationsFolder(): string {
	return fileURLToPath(new URL("../drizzle", import.meta.url));
}

export interface DbHandle {
	pool: Pool;
	db: Db;
	/** statement_timeout every pooled session is started with (0 = unset); migrations restore it. */
	readonly statementTimeoutMs: number;
	close(): Promise<void>;
}

export interface DbHandleOptions {
	/** Pool size of THIS process. Replicas x max must stay under Postgres max_connections. */
	max?: number;
	/** Server-side statement_timeout in ms, applied on connect. 0 (default) leaves it unset. */
	statementTimeoutMs?: number;
	/** How long to wait for a free connection before erroring, instead of queueing indefinitely. */
	connectionTimeoutMillis?: number;
	idleTimeoutMillis?: number;
	/** pg_stat_activity label, so a saturated backend can be attributed to a service. */
	applicationName?: string;
}

export function createDbHandle(databaseUrl: string, options: DbHandleOptions = {}): DbHandle {
	const statementTimeoutMs = options.statementTimeoutMs ?? 0;
	const pool = new Pool({
		connectionString: databaseUrl,
		max: options.max ?? 10,
		connectionTimeoutMillis: options.connectionTimeoutMillis ?? 10_000,
		idleTimeoutMillis: options.idleTimeoutMillis ?? 30_000,
		application_name: options.applicationName ?? "platform-server",
		// Without a server-side timeout a single slow query holds its pool slot forever; `max` of them
		// make the whole replica stop answering — including /health/live, which then gets the replica
		// killed and restarted in a loop. 0/false leaves the server default (unbounded) in place.
		statement_timeout: statementTimeoutMs > 0 ? statementTimeoutMs : false,
	});
	pool.on("error", (error: Error) => {
		console.error("[pg pool] idle client error:", error.message);
	});
	const db = drizzle(pool, { schema });
	return {
		pool,
		db,
		statementTimeoutMs,
		async close() {
			await pool.end();
		},
	};
}
