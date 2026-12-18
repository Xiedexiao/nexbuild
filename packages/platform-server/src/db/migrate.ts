// Schema migrations: drizzle-kit generated SQL under packages/platform-server/drizzle/
// (0000 = full frozen schema, 0001 = additive perf indexes), applied at startup with the
// drizzle-orm/node-postgres migrator under a session-level advisory lock so concurrent
// api/worker boots serialize instead of racing on the same DDL.
// NOTE: replaces the earlier hand-written INIT_SQL approach per orchestrator ruling #9
// (single migration system: drizzle.config.ts + drizzle-kit generate).
//
// The lock, the statement_timeout override and the DDL all run on ONE dedicated session. Two
// reasons: `SET statement_timeout` is session-scoped, so the pool's request timeout has to be
// lifted on the very connection the migrator uses (CREATE INDEX over a grown table can legitimately
// exceed it), and `pg_advisory_lock` blocks until acquired — which would itself be killed by that
// timeout if it were still in force. Several api replicas boot at once after a rolling deploy, so a
// late replica can wait a while for the first one to finish.
//
// The timeout is restored before the client goes back to the pool: a session that kept
// statement_timeout=0 would silently serve every later request unbounded.
import * as schema from "@nexbuild/platform-shared/schema";
import { drizzle } from "drizzle-orm/node-postgres";
import { migrate } from "drizzle-orm/node-postgres/migrator";
import { type DbHandle, migrationsFolder } from "../db.ts";

/** Arbitrary fixed lock id identifying the NexBuild schema migration. */
export const MIGRATION_ADVISORY_LOCK_ID = 742400001;

export async function runMigrations(handle: DbHandle): Promise<void> {
	const client = await handle.pool.connect();
	let locked = false;
	try {
		await client.query("SET statement_timeout = 0");
		await client.query("SELECT pg_advisory_lock($1)", [MIGRATION_ADVISORY_LOCK_ID]);
		locked = true;
		await migrate(drizzle(client, { schema }), { migrationsFolder: migrationsFolder() });
	} finally {
		if (locked) {
			await client.query("SELECT pg_advisory_unlock($1)", [MIGRATION_ADVISORY_LOCK_ID]).catch(() => {});
		}
		await client.query(`SET statement_timeout = ${Math.max(0, handle.statementTimeoutMs)}`).catch(() => {});
		client.release();
	}
}
