// Postgres access via drizzle (node-postgres) + schema readiness gate. The deployer shares the
// frozen schema from @nexbuild/platform-shared/schema; platform-server owns migrations.
import * as schema from "@nexbuild/platform-shared/schema";
import { drizzle, type NodePgDatabase } from "drizzle-orm/node-postgres";
import pg from "pg";

export type Db = NodePgDatabase<typeof schema>;

export interface DbHandle {
	db: Db;
	pool: pg.Pool;
}

export interface DbOptions {
	/** Pool size of this deployer. One deployer per node, so this is small by design. */
	max?: number;
	/**
	 * Server-side statement_timeout; 0 disables. The deployer's reconcile pass reads the whole
	 * nb_deployments table and writes observations every 30s — a stuck statement must not pin a pool
	 * slot forever, but the budget is looser than the api's because nothing here is request-path.
	 */
	statementTimeoutMs?: number;
	applicationName?: string;
}

export const DEFAULT_DEPLOYER_DB_STATEMENT_TIMEOUT_MS = 60_000;

export function createDb(connectionString: string, options: DbOptions = {}): DbHandle {
	const statementTimeoutMs = options.statementTimeoutMs ?? DEFAULT_DEPLOYER_DB_STATEMENT_TIMEOUT_MS;
	const pool = new pg.Pool({
		connectionString,
		max: options.max ?? 5,
		connectionTimeoutMillis: 10_000,
		idleTimeoutMillis: 30_000,
		application_name: options.applicationName ?? "platform-deployer",
		statement_timeout: statementTimeoutMs > 0 ? statementTimeoutMs : false,
	});
	pool.on("error", (error: Error) => {
		console.error("[pg pool] idle client error:", error.message);
	});
	return { db: drizzle(pool, { schema }), pool };
}

/**
 * Schema readiness probe: every object this deployer reads or writes must exist before the queue
 * consumer and the reconciler start.
 *   nb_deployments            platform-server migration 0003
 *   nb_deployments.node_id    migration 0006 (clustering: which node owns the container)
 *   nb_deploy_nodes           migration 0006 (the node registry this process heartbeats into)
 * Both branches are `WHERE false`, so the planner folds them away and nothing is scanned — but the
 * parse step still fails on a missing table or column, which is the only thing we care about. Without
 * node_id in the probe a deployer that boots before the api finishes migrating logs a boot-reconcile
 * error and skips that pass (observed live: it self-heals 30s later, but the noise is avoidable).
 */
export const DEPLOY_SCHEMA_PROBE_SQL =
	"SELECT 1 FROM nb_deploy_nodes WHERE false UNION ALL SELECT 1 FROM nb_deployments WHERE false AND node_id IS NOT NULL";

export interface SchemaProbe {
	query(text: string): Promise<unknown>;
}

export interface WaitOptions {
	timeoutMs?: number;
	intervalMs?: number;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	onRetry?: (attempt: number, error: string) => void;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Poll until `nb_deployments` exists. Unlike the worker's bounded 30s gate this one may wait
 * forever (`timeoutMs=0`): the deployer is deployed before platform-server's 0003 migration lands in
 * some environments, and a crash-loop there would be noise. Queue consumers are only created after
 * this resolves, so commands stay queued in Redis instead of being failed.
 */
export async function waitForDeploySchema(probe: SchemaProbe, options: WaitOptions = {}): Promise<void> {
	const timeoutMs = options.timeoutMs ?? 0;
	const intervalMs = options.intervalMs ?? 5_000;
	const sleep = options.sleep ?? defaultSleep;
	const now = options.now ?? Date.now;
	const deadline = timeoutMs > 0 ? now() + timeoutMs : Number.POSITIVE_INFINITY;
	let attempt = 0;
	for (;;) {
		attempt += 1;
		try {
			await probe.query(DEPLOY_SCHEMA_PROBE_SQL);
			return;
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			if (now() >= deadline) {
				throw new Error(`nb_deployments not ready after ${Math.round(timeoutMs / 1000)}s: ${message}`);
			}
			options.onRetry?.(attempt, message);
			await sleep(Math.min(intervalMs, Math.max(1, deadline - now())));
		}
	}
}
