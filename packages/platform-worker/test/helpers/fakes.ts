// In-memory fakes for the turn-runner / orphan-sweep tests.
//
// The fake DB is drizzle-SHAPED and evaluates real WHERE conditions (eq / ne / and / or / inArray /
// sql comparisons) instead of replaying canned answers: the guard `WHERE id = ? AND state = 'queued'`
// that the cancel/claim race depends on must actually skip rows, otherwise the regression tests
// would prove nothing. Conditions it cannot understand throw instead of silently matching.

import type { DeploymentJob } from "@nexbuild/platform-shared";
import type {
	ConversationRow,
	DeploymentRow,
	PreviewRow,
	ProjectRow,
	ReleaseRow,
	TurnRow,
} from "@nexbuild/platform-shared/schema";
import {
	codeSnapshots,
	conversations,
	deployments,
	deployNodes,
	interactions,
	messages,
	models,
	previews,
	projects,
	providers,
	releases,
	settings,
	templates,
	tokenUsage,
	turns,
	users,
} from "@nexbuild/platform-shared/schema";
import type { Redis } from "ioredis";
import type { Db } from "../../src/lib/db.ts";
import type { AppendedEvent, EventInput, EventSink } from "../../src/lib/events.ts";
import type { Logger } from "../../src/lib/log.ts";
import type { DeployQueue } from "../../src/publish/deploy.ts";

type Row = Record<string, unknown>;

export const silentLog: Logger = { info: () => {}, warn: () => {}, error: () => {} };

const NAME = Symbol.for("drizzle:Name");

function tableName(table: unknown): string {
	const name = (table as Record<symbol, unknown> | undefined)?.[NAME];
	if (typeof name !== "string") throw new Error(`fake-db: not a drizzle table: ${String(table)}`);
	return name;
}

const COLUMNS = Symbol.for("drizzle:Columns");

/** Drizzle columns carry the SQL name (conversation_id); fake rows use the TS key (conversationId). */
function rowKey(column: { name: string; table?: unknown }): string {
	const columns = (column.table as Record<symbol, Record<string, { name?: string }>> | undefined)?.[COLUMNS];
	if (columns !== undefined) {
		for (const [key, value] of Object.entries(columns)) {
			if (value?.name === column.name) return key;
		}
	}
	return column.name;
}

function isColumn(node: unknown): node is { name: string; table?: unknown } {
	return (
		typeof node === "object" &&
		node !== null &&
		typeof (node as { name?: unknown }).name === "string" &&
		typeof (node as { dataType?: unknown }).dataType === "string"
	);
}

function isTable(node: unknown): node is Record<symbol, unknown> {
	return (
		typeof node === "object" &&
		node !== null &&
		(node as Record<symbol, unknown>)[Symbol.for("drizzle:IsDrizzleTable")] === true
	);
}

function isRawValue(node: unknown): boolean {
	return node instanceof Date || ["string", "number", "boolean", "bigint"].includes(typeof node);
}

function isParam(node: unknown): node is { value: unknown } {
	return typeof node === "object" && node !== null && "encoder" in (node as object) && "value" in (node as object);
}

function isSql(node: unknown): node is { queryChunks: unknown[] } {
	return typeof node === "object" && node !== null && Array.isArray((node as { queryChunks?: unknown }).queryChunks);
}

function chunkText(node: unknown): string {
	if (typeof node !== "object" || node === null) return "";
	const value = (node as { value?: unknown }).value;
	if (Array.isArray(value)) return value.map((part) => String(part)).join("");
	return typeof value === "string" ? value : "";
}

/** Only a StringChunk carrying empty text is a padding chunk; columns/params are always kept. */
function isEmptyTextChunk(node: unknown): boolean {
	return Array.isArray((node as { value?: unknown } | null)?.value) && chunkText(node).trim() === "";
}

/** Value lookup for one or more joined rows, keyed by (drizzle table name, TS column key). */
export interface EvalContext {
	get(column: { name: string; table?: unknown }): unknown;
}

export function contextFor(parts: { table: string; row: Row }[]): EvalContext {
	const index = new Map<string, unknown>();
	for (const part of parts) {
		for (const [key, value] of Object.entries(part.row)) index.set(`${part.table}:${key}`, value);
	}
	return {
		get: (column) => index.get(`${tableNameFromColumn(column)}:${rowKey(column)}`),
	};
}

export function rowContext(row: Row): EvalContext {
	return { get: (column) => row[rowKey(column)] };
}

function tableNameFromColumn(column: { name: string; table?: unknown }): string {
	try {
		return tableName(column.table);
	} catch {
		return "";
	}
}

/**
 * Evaluate one drizzle SQL condition against a row context. Drizzle wraps `and`/`or` groups in an
 * extra parenthesised SQL chunk, so groups are unwrapped before deciding what the node is.
 * Throws on shapes the fake does not model.
 */
export function evaluateCondition(condition: unknown, target: EvalContext | Row): boolean {
	const context: EvalContext =
		typeof (target as EvalContext).get === "function" ? (target as EvalContext) : rowContext(target as Row);
	if (condition === undefined || condition === null) return true;
	if (!isSql(condition)) throw new Error(`fake-db: unsupported condition ${String(condition)}`);
	let chunks = condition.queryChunks.filter((chunk) => !isEmptyTextChunk(chunk));
	// unwrap "( ... )" groups built by and()/or()
	for (;;) {
		const first = chunkText(chunks[0]).trim();
		const last = chunkText(chunks[chunks.length - 1]).trim();
		if (chunks.length >= 3 && first === "(" && last === ")") {
			chunks = chunks.slice(1, -1).filter((chunk) => !isEmptyTextChunk(chunk));
			continue;
		}
		break;
	}
	if (chunks.length === 1) return evaluateCondition(chunks[0], context);
	const separators = chunks.filter((chunk) => {
		const text = chunkText(chunk).trim();
		return text === "and" || text === "or";
	});
	if (separators.length > 0) {
		const operator = chunkText(separators[0]).trim();
		const operands = chunks.filter((chunk) => !separators.includes(chunk));
		const results = operands.map((operand) => evaluateCondition(operand, context));
		return operator === "and" ? results.every(Boolean) : results.some(Boolean);
	}
	// leaf comparison: Column <op> Param | Column <op> Column | Column is [not] null
	const column = chunks.find(isColumn);
	if (column === undefined) {
		const described = chunks
			.map((chunk) => `${chunk?.constructor?.name ?? typeof chunk}(${chunkText(chunk)})`)
			.join(" ");
		throw new Error(`fake-db: condition without a column: ${described}`);
	}
	const value = context.get(column);
	const operator = chunks
		.filter((chunk) => !isColumn(chunk) && !isParam(chunk))
		.map(chunkText)
		.join("")
		.trim();
	if (operator === "is null") return value === null || value === undefined;
	if (operator === "is not null") return value !== null && value !== undefined;
	const param = chunks.find(isParam);
	// inArray binds its values as one array chunk of Params (or of raw values)
	const listChunk = chunks.find((chunk) => Array.isArray(chunk));
	// join conditions compare two columns (e.g. models.provider_id = providers.id)
	const otherColumn = chunks.find((chunk) => chunk !== column && isColumn(chunk)) as
		| { name: string; table?: unknown }
		| undefined;
	// sql`` templates interpolate plain values (Date/number/string) without a Param wrapper
	const rawValue = chunks.find(isRawValue);
	const expected =
		param?.value ??
		(listChunk as unknown[] | undefined)?.map((entry) => (isParam(entry) ? entry.value : entry)) ??
		(otherColumn === undefined ? undefined : context.get(otherColumn)) ??
		(rawValue as unknown);
	if (param === undefined && listChunk === undefined && otherColumn === undefined && rawValue === undefined) {
		throw new Error(`fake-db: unsupported operator "${operator}"`);
	}
	switch (operator) {
		case "=":
			return value === expected;
		case "<>":
		case "!=":
			return value !== expected;
		case "in":
			return Array.isArray(expected) && expected.includes(value);
		case "not in":
			return Array.isArray(expected) && !expected.includes(value);
		case "<":
		case ">":
		case "<=":
		case ">=":
			// SQL three-valued logic: a NULL comparison is unknown → no row matches.
			if (value === null || value === undefined || expected === null || expected === undefined) return false;
			return operator === "<"
				? compare(value, expected) < 0
				: operator === ">"
					? compare(value, expected) > 0
					: operator === "<="
						? compare(value, expected) <= 0
						: compare(value, expected) >= 0;
		default:
			throw new Error(`fake-db: unsupported operator "${operator}"`);
	}
}

function compare(left: unknown, right: unknown): number {
	const toNumber = (value: unknown): number => {
		if (value instanceof Date) return value.getTime();
		if (typeof value === "number") return value;
		if (typeof value === "string") return new Date(value).getTime();
		throw new Error(`fake-db: not comparable: ${String(value)}`);
	};
	return toNumber(left) - toNumber(right);
}

/**
 * Resolve one ON CONFLICT DO UPDATE set value against the existing row. Plain values pass through;
 * `sql` expressions are evaluated for the shapes the worker uses (`"col" + 1`) and anything else
 * throws instead of silently writing a wrong value into the fake row.
 */
function evaluateSetValue(row: Row, value: unknown): unknown {
	if (!isSql(value)) return value;
	let chunks: unknown[] = value.queryChunks.filter((chunk) => !isEmptyTextChunk(chunk));
	for (;;) {
		if (chunks.length !== 1 || !isSql(chunks[0])) break;
		chunks = (chunks[0] as { queryChunks: unknown[] }).queryChunks.filter((chunk) => !isEmptyTextChunk(chunk));
	}
	const column = chunks.find(isColumn);
	if (column === undefined) {
		throw new Error(`fake-db: unsupported set expression (no column): ${chunks.map(chunkText).join("")}`);
	}
	const operatorText = chunks
		.filter((chunk) => chunk !== column)
		.map(chunkText)
		.join("")
		.trim();
	const match = /^([+\-*/])\s*(-?\d+(?:\.\d+)?)$/.exec(operatorText);
	if (match === null) throw new Error(`fake-db: unsupported set expression "${operatorText}"`);
	const left = Number(row[rowKey(column)]);
	if (!Number.isFinite(left)) throw new Error(`fake-db: non-numeric column in set expression: ${rowKey(column)}`);
	const operand = Number(match[2]);
	switch (match[1]) {
		case "+":
			return left + operand;
		case "-":
			return left - operand;
		case "*":
			return left * operand;
		default:
			return left / operand;
	}
}

export interface RecordedUpdate {
	table: string;
	values: Row;
	matched: number;
}

export interface RecordedInsert {
	table: string;
	values: Row | Row[];
}

export interface FakeDbWrite {
	table: string;
	mode: "select" | "update" | "insert" | "delete";
	values?: Row;
}

export interface FakeDb {
	db: Db;
	rows(table: string): Row[];
	setRows(table: string, rows: Row[]): void;
	updates: RecordedUpdate[];
	inserts: RecordedInsert[];
	updatesFor(table: string): RecordedUpdate[];
	/** fires before a write executes, so a test can simulate a concurrent transaction winning */
	onWrite(hook: (write: FakeDbWrite) => void): void;
}

class Query {
	private fake: FakeDbState;
	private table = "";
	private joins: { table: string; condition: unknown }[] = [];
	private condition: unknown;
	private limitCount: number | undefined;
	private writeValues: Row | undefined;
	private shape: Record<string, unknown> | undefined;
	private returningRequested = false;
	private conflictTarget: unknown;
	private conflictSet: Row | undefined;
	private mode: "select" | "update" | "insert" | "delete" = "select";

	constructor(fake: FakeDbState, mode: Query["mode"]) {
		this.fake = fake;
		this.mode = mode;
	}

	from(table: unknown): this {
		this.table = tableName(table);
		return this;
	}

	/** projection shape of select({...}); nested-table projections (e.g. {model: models}) are honoured. */
	setShape(shape: unknown): void {
		this.shape = typeof shape === "object" && shape !== null ? (shape as Record<string, unknown>) : undefined;
	}

	innerJoin(table: unknown, condition: unknown): this {
		this.joins.push({ table: tableName(table), condition });
		return this;
	}

	leftJoin(table: unknown, condition: unknown): this {
		this.joins.push({ table: tableName(table), condition });
		return this;
	}

	where(condition: unknown): this {
		this.condition = condition;
		return this;
	}

	orderBy(..._columns: unknown[]): this {
		return this;
	}

	limit(count: number): this {
		this.limitCount = count;
		return this;
	}

	for(_mode: string): this {
		return this;
	}

	set(values: Row): this {
		this.writeValues = values;
		return this;
	}

	values(values: Row | Row[]): this {
		this.writeValues = values as Row;
		return this;
	}

	onConflictDoNothing(): this {
		return this;
	}

	/**
	 * Upsert modelling: a row whose conflict-target column already exists is UPDATED in place (the set
	 * values are applied, `sql` increments evaluated) instead of being inserted twice, exactly like
	 * Postgres ON CONFLICT. `onConflictDoNothing()` above stays a plain insert because nothing in the
	 * worker relies on its dedupe.
	 */
	onConflictDoUpdate(config?: { target?: unknown; set?: Row }): this {
		this.conflictTarget = config?.target;
		this.conflictSet = config?.set;
		return this;
	}

	returning(): this {
		this.returningRequested = true;
		return this;
	}

	catch<TResult = never>(
		onRejected?: ((reason: unknown) => TResult | PromiseLike<TResult>) | null,
	): Promise<unknown | TResult> {
		return this.then(undefined, onRejected);
	}

	finally(onFinally?: (() => void) | null): Promise<unknown> {
		return this.then(
			(value) => {
				onFinally?.();
				return value;
			},
			(reason) => {
				onFinally?.();
				throw reason;
			},
		);
	}

	// biome-ignore lint/suspicious/noThenProperty: drizzle builders are thenable; the fake mirrors that
	then<TResult1 = unknown, TResult2 = never>(
		onFulfilled?: ((value: unknown) => TResult1 | PromiseLike<TResult1>) | null,
		onRejected?: ((reason: unknown) => TResult2 | PromiseLike<TResult2>) | null,
	): Promise<TResult1 | TResult2> {
		return Promise.resolve()
			.then(() => this.execute())
			.then(onFulfilled, onRejected);
	}

	/** WHERE + INNER JOIN over the in-memory tables; each result keeps its per-table row parts. */
	private matched(): { table: string; row: Row }[][] {
		let combined: { table: string; row: Row }[][] = this.fake
			.table(this.table)
			.map((row) => [{ table: this.table, row }]);
		for (const join of this.joins) {
			const joined = this.fake.table(join.table);
			const next: { table: string; row: Row }[][] = [];
			for (const parts of combined) {
				const match = joined.find((other) =>
					evaluateCondition(join.condition, contextFor([...parts, { table: join.table, row: other }])),
				);
				if (match !== undefined) next.push([...parts, { table: join.table, row: match }]);
			}
			combined = next;
		}
		let matched = combined.filter((parts) => evaluateCondition(this.condition, contextFor(parts)));
		if (this.limitCount !== undefined) matched = matched.slice(0, this.limitCount);
		return matched;
	}

	/** Rows as the caller sees them: full flat rows for select(), shaped projections for select({...}). */
	private project(parts: { table: string; row: Row }[]): Row {
		const shape = this.shape;
		if (shape === undefined) {
			const merged: Row = {};
			for (const part of parts) for (const [key, value] of Object.entries(part.row)) merged[key] = value;
			return merged;
		}
		const projected: Row = {};
		for (const [key, value] of Object.entries(shape)) {
			if (isTable(value)) {
				const name = tableName(value);
				projected[key] = parts.find((part) => part.table === name)?.row ?? null;
				continue;
			}
			if (isColumn(value)) {
				projected[key] = contextFor(parts).get(value);
				continue;
			}
			projected[key] = undefined; // aggregates (max/coalesce) are not modelled
		}
		return projected;
	}

	/** Existing row this insert conflicts with (single-column unique target), or undefined. */
	private findConflictRow(entry: Row): Row | undefined {
		const target = this.conflictTarget;
		if (target === undefined || this.conflictSet === undefined) return undefined;
		const columns = Array.isArray(target) ? target : [target];
		return this.fake
			.table(this.table)
			.find((row) => columns.every((column) => isColumn(column) && row[rowKey(column)] === entry[rowKey(column)]));
	}

	private execute(): unknown {
		if (this.mode !== "select") {
			this.fake.notifyWrite({ table: this.table, mode: this.mode, values: this.writeValues });
		}
		if (this.mode === "select") return this.matched().map((parts) => this.project(parts));
		if (this.mode === "insert") {
			const list = Array.isArray(this.writeValues) ? this.writeValues : [this.writeValues ?? {}];
			const written: Row[] = [];
			let inserted = false;
			for (const entry of list) {
				const conflict = this.findConflictRow(entry);
				if (conflict !== undefined) {
					const applied: Row = {};
					for (const [key, value] of Object.entries(this.conflictSet ?? {})) {
						applied[key] = evaluateSetValue(conflict, value);
					}
					Object.assign(conflict, applied);
					this.fake.updates.push({ table: this.table, values: applied, matched: 1 });
					written.push(conflict);
					continue;
				}
				const row = { ...entry };
				this.fake.table(this.table).push(row);
				inserted = true;
				written.push(row);
			}
			// one insert record per statement, keeping the pre-upsert recording shape
			if (inserted) this.fake.inserts.push({ table: this.table, values: this.writeValues ?? {} });
			return this.returningRequested ? written : [];
		}
		const matched = this.matched();
		for (const parts of matched) {
			const base = parts.find((part) => part.table === this.table) ?? parts[0];
			if (base === undefined) continue;
			// `sql` set expressions (e.g. `row_version + 1`) are evaluated per matched row, so the fake
			// row holds the value Postgres would compute instead of the expression object
			const applied: Row = {};
			for (const [key, value] of Object.entries(this.writeValues ?? {})) {
				applied[key] = evaluateSetValue(base.row, value);
			}
			Object.assign(base.row, applied);
		}
		// recorded values stay raw (a test can assert which statement ran, `matched` says if it applied)
		this.fake.updates.push({ table: this.table, values: this.writeValues ?? {}, matched: matched.length });
		return this.returningRequested ? matched.map((parts) => this.project(parts)) : [];
	}
}

class FakeDbState {
	private tables = new Map<string, Row[]>();
	updates: RecordedUpdate[] = [];
	inserts: RecordedInsert[] = [];
	writeHook: ((write: FakeDbWrite) => void) | undefined;
	readonly db: Db;

	constructor(initial: Record<string, Row[]>) {
		for (const [name, rows] of Object.entries(initial))
			this.tables.set(
				name,
				rows.map((row) => ({ ...row })),
			);
		const proxy = {
			select: (shape?: Record<string, unknown>) => {
				const query = new Query(this, "select");
				query.setShape(shape);
				return query;
			},
			update: (table: unknown) => new Query(this, "update").from(table),
			insert: (table: unknown) => new Query(this, "insert").from(table),
			delete: (table: unknown) => new Query(this, "delete").from(table),
			transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(proxy),
		};
		this.db = proxy as unknown as Db;
	}

	table(name: string): Row[] {
		let rows = this.tables.get(name);
		if (rows === undefined) {
			rows = [];
			this.tables.set(name, rows);
		}
		return rows;
	}

	rows(name: string): Row[] {
		return this.table(name);
	}

	updatesFor(name: string): RecordedUpdate[] {
		return this.updates.filter((update) => update.table === name);
	}

	notifyWrite(write: FakeDbWrite): void {
		this.writeHook?.(write);
	}
}

export function createFakeDb(initial: Record<string, Row[]> = {}): FakeDb {
	const state = new FakeDbState(initial);
	return {
		db: state.db,
		rows: (name) => state.rows(name),
		setRows: (name, rows) => state.table(name).splice(0, state.table(name).length, ...rows),
		get updates() {
			return state.updates;
		},
		get inserts() {
			return state.inserts;
		},
		updatesFor: (name) => state.updatesFor(name),
		onWrite: (hook) => {
			state.writeHook = hook;
		},
	};
}

export const tableNames = {
	turns: tableName(turns),
	conversations: tableName(conversations),
	projects: tableName(projects),
	previews: tableName(previews),
	codeSnapshots: tableName(codeSnapshots),
	providers: tableName(providers),
	models: tableName(models),
	templates: tableName(templates),
	settings: tableName(settings),
	interactions: tableName(interactions),
	messages: tableName(messages),
	tokenUsage: tableName(tokenUsage),
	releases: tableName(releases),
	deployments: tableName(deployments),
	deployNodes: tableName(deployNodes),
	users: tableName(users),
};

export interface FakeRedis extends Redis {
	/** backing store; named keyMap because ioredis declares `keys(pattern)` as a method */
	keyMap: Map<string, string>;
}

/** Minimal redis surface used by the runner/sweep: SET (NX/EX/PX), GET, DEL, EXISTS, EVAL, DUPLICATE. */
export function createFakeRedis(initial: Record<string, string> = {}): FakeRedis {
	const keyMap = new Map<string, string>(Object.entries(initial));
	const fake = {
		keyMap,
		async set(key: string, value: string, ...args: unknown[]): Promise<string | null> {
			const nx = args.some((arg) => String(arg).toUpperCase() === "NX");
			if (nx && keyMap.has(key)) return null;
			keyMap.set(key, value);
			return "OK";
		},
		async get(key: string): Promise<string | null> {
			return keyMap.get(key) ?? null;
		},
		async del(key: string): Promise<number> {
			return keyMap.delete(key) ? 1 : 0;
		},
		async exists(key: string): Promise<number> {
			return keyMap.has(key) ? 1 : 0;
		},
		async incr(key: string): Promise<number> {
			const next = Number.parseInt(keyMap.get(key) ?? "0", 10) + 1;
			keyMap.set(key, String(next));
			return next;
		},
		async expire(_key: string, _seconds: number): Promise<number> {
			return 1;
		},
		async eval(script: string, _count: number, key: string, value: string): Promise<number> {
			if (keyMap.get(key) !== value) return 0;
			if (script.includes("'del'")) {
				keyMap.delete(key);
				return 1;
			}
			return 1; // renew: TTL bookkeeping is not modelled
		},
		duplicate(): FakeRedis {
			return fake as unknown as FakeRedis;
		},
	};
	return fake as unknown as FakeRedis;
}

export interface FakeEvents extends EventSink {
	appended: EventInput[];
	types(): string[];
}

export function createFakeEvents(): FakeEvents {
	const appended: EventInput[] = [];
	return {
		appended,
		types: () => appended.map((event) => event.type),
		async appendEvent<T extends EventInput["type"]>(input: EventInput<T>): Promise<AppendedEvent> {
			appended.push(input as EventInput);
			return { sequence: appended.length };
		},
	};
}

export interface FakeQueue {
	added: { name: string; data: Row; options: Row }[];
	add(name: string, data: Row, options?: Row): Promise<void>;
	getJobs(): Promise<{ data: Row }[]>;
}

export function createFakeQueue(jobs: { data: Row }[] = []): FakeQueue {
	const added: FakeQueue["added"] = [];
	return {
		added,
		async add(name, data, options = {}) {
			added.push({ name, data, options });
		},
		async getJobs() {
			return jobs;
		},
	};
}

export interface FakeDeployQueue extends DeployQueue {
	/** jobs actually accepted, in order; a duplicate waiting/active jobId is deduped like BullMQ */
	added: { name: string; data: DeploymentJob; options: Record<string, unknown> & { jobId: string } }[];
	/** TERMINAL collisions BullMQ swallowed (completed/failed jobId): the hazard the producer guards */
	dropped: string[];
	/** make the next add() reject, to exercise the post-activation hand-off failure path */
	failNext(error: Error): void;
	/** make a retained job terminal, as BullMQ's completed/failed sets keep it */
	complete(jobId: string): void;
	fail(jobId: string): void;
}

/**
 * QUEUE_DEPLOY recorder for the docker-mode publish hand-off. BullMQ silently ignores `add` for a
 * jobId it still knows: waiting/active/delayed dedupe (which the hand-off relies on for duplicate
 * publish delivery) and retained completed/failed rows (the hazard the producer guards against —
 * those are recorded in `dropped`, the non-terminal ones are just deduped).
 */
export function createFakeDeployQueue(): FakeDeployQueue {
	const added: FakeDeployQueue["added"] = [];
	const dropped: string[] = [];
	const states = new Map<string, string>();
	let failure: Error | null = null;
	return {
		added,
		dropped,
		failNext(error: Error) {
			failure = error;
		},
		complete(jobId: string) {
			states.set(jobId, "completed");
		},
		fail(jobId: string) {
			states.set(jobId, "failed");
		},
		async getJob(jobId: string) {
			const state = states.get(jobId);
			if (state === undefined) return undefined;
			return { id: jobId, state, getState: async () => state };
		},
		async add(name: string, data: DeploymentJob, options: Record<string, unknown> & { jobId: string }) {
			if (failure !== null) {
				const error = failure;
				failure = null;
				throw error;
			}
			const known = states.get(options.jobId);
			if (known !== undefined) {
				if (known === "completed" || known === "failed") dropped.push(options.jobId);
				return undefined;
			}
			states.set(options.jobId, "waiting");
			added.push({ name, data, options });
			return undefined;
		},
	};
}

export function makeTurnRow(overrides: Partial<TurnRow> = {}): TurnRow {
	return {
		id: "11111111-1111-1111-1111-111111111111",
		conversationId: "22222222-2222-2222-2222-222222222222",
		turnIndex: 1,
		state: "queued",
		modelRef: null,
		engineSessionRef: null,
		usage: null,
		error: null,
		requestedBy: "33333333-3333-3333-3333-333333333333",
		startedAt: null,
		finishedAt: null,
		createdAt: new Date("2026-09-15T10:00:00.000Z"),
		...overrides,
	};
}

export function makeConversationRow(overrides: Partial<ConversationRow> = {}): ConversationRow {
	return {
		id: "22222222-2222-2222-2222-222222222222",
		projectId: "44444444-4444-4444-4444-444444444444",
		title: "smoke",
		status: "queued",
		activeModelId: null,
		pendingModelId: null,
		latestSequence: 0,
		engineSessionRef: null,
		currentTurnId: null,
		sourceConversationId: null,
		copiedFromSequence: null,
		archivedAt: null,
		createdAt: new Date("2026-09-15T10:00:00.000Z"),
		updatedAt: new Date("2026-09-15T10:00:00.000Z"),
		...overrides,
	};
}

export function makeProjectRow(overrides: Partial<ProjectRow> = {}): ProjectRow {
	return {
		id: "44444444-4444-4444-4444-444444444444",
		ownerId: "33333333-3333-3333-3333-333333333333",
		name: "Smoke",
		slug: "smoke",
		description: null,
		logoData: null,
		templateKey: "web-app",
		status: "draft",
		visibility: "private",
		activeReleaseId: null,
		seedSnapshotId: null,
		nodeId: null,
		publishedAt: null,
		purgedAt: null,
		createdAt: new Date("2026-09-15T10:00:00.000Z"),
		updatedAt: new Date("2026-09-15T10:00:00.000Z"),
		...overrides,
	};
}

export function makeReleaseRow(overrides: Partial<ReleaseRow> = {}): ReleaseRow {
	return {
		id: "11111111-1111-1111-1111-111111111111",
		projectId: "44444444-4444-4444-4444-444444444444",
		releaseSeq: 1,
		version: "v1",
		state: "building",
		visibility: "private",
		notes: null,
		sourceDigest: null,
		sourceSnapshotId: null,
		artifactPath: null,
		artifactKind: null,
		runtimePort: null,
		runtimeState: null,
		runtimeError: null,
		runtimePid: null,
		buildLog: null,
		reviewNote: null,
		reviewedAt: null,
		reviewedBy: null,
		createdBy: null,
		publishedAt: null,
		createdAt: new Date("2026-09-15T10:00:00.000Z"),
		updatedAt: new Date("2026-09-15T10:00:00.000Z"),
		...overrides,
	};
}

export function makePreviewRow(overrides: Partial<PreviewRow> = {}): PreviewRow {
	return {
		id: "99999999-9999-9999-9999-999999999999",
		projectId: "44444444-4444-4444-4444-444444444444",
		conversationId: "22222222-2222-2222-2222-222222222222",
		state: "ready",
		workerHost: "worker",
		nodeId: null,
		webPort: 4100,
		apiPort: null,
		lastHeartbeatAt: new Date("2026-09-15T10:00:00.000Z"),
		error: null,
		snapshotId: null,
		smokeStatus: "pending",
		smokeErrors: null,
		createdAt: new Date("2026-09-15T10:00:00.000Z"),
		updatedAt: new Date("2026-09-15T10:00:00.000Z"),
		...overrides,
	};
}

export function makeDeploymentRow(overrides: Partial<DeploymentRow> = {}): DeploymentRow {
	return {
		id: "55555555-5555-5555-5555-555555555555",
		projectId: "44444444-4444-4444-4444-444444444444",
		desiredState: "offline",
		observedState: "unknown",
		activeReleaseId: null,
		observedReleaseId: null,
		containerId: null,
		containerName: null,
		imageRef: null,
		imageDigest: null,
		networkName: null,
		networkAlias: null,
		nodeId: null,
		volumeName: null,
		health: "none",
		lastError: null,
		restartCount: 0,
		rowVersion: 1,
		lastReconciledAt: null,
		createdAt: new Date("2026-09-15T10:00:00.000Z"),
		updatedAt: new Date("2026-09-15T10:00:00.000Z"),
		...overrides,
	};
}
