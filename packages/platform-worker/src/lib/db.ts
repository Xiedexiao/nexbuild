// Postgres access via drizzle (node-postgres driver). The worker shares the frozen schema from
// @nexbuild/platform-shared/schema with platform-server.

import * as schema from "@nexbuild/platform-shared/schema";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

export type Db = NodePgDatabase<typeof schema>;

export interface DbHandle {
	db: Db;
	pool: pg.Pool;
}

export interface DbOptions {
	/**
	 * Pool size of THIS worker. Every replica holds `max` server-side connections, so worker
	 * replicas x max plus api replicas x their own max must stay under Postgres max_connections.
	 */
	max?: number;
	/**
	 * Server-side statement_timeout. The worker default is looser than the api's because it runs
	 * background batch work (orphan sweeps, event backfills) rather than request-path queries; a
	 * timeout here exists to stop a stuck statement from pinning a pool slot forever, not to bound
	 * user-visible latency. 0 disables it.
	 */
	statementTimeoutMs?: number;
	applicationName?: string;
}

export const DEFAULT_WORKER_DB_STATEMENT_TIMEOUT_MS = 60_000;

export function createDb(connectionString: string, options: DbOptions = {}): DbHandle {
	const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_WORKER_DB_STATEMENT_TIMEOUT_MS;
	const pool = new pg.Pool({
		connectionString,
		max: options.max ?? 10,
		connectionTimeoutMillis: 10_000,
		idleTimeoutMillis: 30_000,
		application_name: options.applicationName ?? "platform-worker",
		statement_timeout: statementTimeoutMs > 0 ? statementTimeoutMs : false,
	});
	pool.on("error", (error: Error) => {
		console.error("[pg pool] idle client error:", error.message);
	});
	return { db: drizzle(pool, { schema }), pool };
}

/** Minimal query surface waitForSchema needs (pg.Pool satisfies it; tests inject a fake). */
export interface SchemaProbe {
	query(text: string): Promise<unknown>;
}

export interface WaitForSchemaOptions {
	/** total budget before giving up; the worker exits when this is exceeded (default 30s) */
	timeoutMs?: number;
	/** delay between probes (default 1s) */
	intervalMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	onRetry?: (attempt: number, error: string) => void;
}

export const SCHEMA_PROBE_SQL = "SELECT 1 FROM nb_settings";
export const SCHEMA_WAIT_TIMEOUT_MS = 30_000;
export const SCHEMA_WAIT_INTERVAL_MS = 1_000;

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll `SELECT 1 FROM nb_settings` until the server-owned schema exists (migrations run in the api
 * container; the worker may start first). Throws once the timeout budget is spent so the caller can
 * exit(1) — docker restart policy retries with backoff.
 */
export async function waitForSchema(probe: SchemaProbe, options: WaitForSchemaOptions = {}): Promise<void> {
	const timeoutMs = options.timeoutMs ?? SCHEMA_WAIT_TIMEOUT_MS;
	const intervalMs = options.intervalMs ?? SCHEMA_WAIT_INTERVAL_MS;
	const sleep = options.sleep ?? defaultSleep;
	const now = options.now ?? Date.now;
	const deadline = now() + timeoutMs;
	let attempt = 0;
	for (;;) {
		attempt += 1;
		try {
			await probe.query(SCHEMA_PROBE_SQL);
			return;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (now() >= deadline) {
				throw new Error(`database schema not ready after ${Math.round(timeoutMs / 1000)}s: ${message}`);
			}
			options.onRetry?.(attempt, message);
			await sleep(Math.min(intervalMs, Math.max(0, deadline - now())));
		}
	}
}
