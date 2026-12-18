// Preview lifecycle (ws3 spec §3 + taskbook §2/§8): workspace shape detection (static / vite /
// full-stack with backend), readiness probes for both children, api_port recording, stop by
// process-group kill for both, idle reaper driven by nb_previews.last_heartbeat_at. After a preview
// turns ready an async Playwright smoke check (smoke.ts) opens the page headlessly and records its
// findings on the row (smoke_status/smoke_errors); smoke trouble never changes the preview state.
//
// Full stack: frontend/ (vite or static) is served at /preview/{id}/ on web_port; backend/ (the
// zero-dependency Node convention) listens on PORT=api_port and is reverse-proxied by the api at
// /preview/{id}/api/*. Stopping the preview reclaims both ports and both process groups.
import type { ChildProcess } from "node:child_process";
import { mkdtemp, rename, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import {
	type EventPayloadMap,
	type PlatformEventType,
	type PreviewJob,
	truncateSummary,
} from "@nexbuild/platform-shared";
import { codeSnapshots, deployNodes, previews, projects } from "@nexbuild/platform-shared/schema";
import { and, eq, inArray, isNull, lt, ne, or } from "drizzle-orm";
import type { Redis } from "ioredis";
import { type BackendLayout, detectBackend } from "../backend/detect.ts";
import { waitForPendingFinalizer } from "../engine/snapshot-finalizer.ts";
import { recordClientErrorOutcome, recordSmokeOutcome } from "../engine/turn-outcome.ts";
import { extractSnapshotLocal, fetchCodeSnapshotLocal, restoreWorkspace } from "../generation/workspace-sync.ts";
import type { Db } from "../lib/db.ts";
import { sanitizeEnv, type WorkerEnv } from "../lib/env.ts";
import type { EventSink } from "../lib/events.ts";
import type { Logger } from "../lib/log.ts";
import type { PortAllocator } from "../lib/ports.ts";
import { resolvePortRange } from "../lib/ports.ts";
import { killGroup, type OutputCapture, onExit, runCommand, spawnGroup } from "../lib/proc.ts";
import type { ShutdownRegistry } from "../lib/registry.ts";
import { loadSettings } from "../lib/settings.ts";
import { ensureDir, existsPath, listDir, workspacePath } from "../lib/workspace.ts";
import { type HealthResult, probeHttpReady } from "../runtime/health.ts";
import { PreviewLog } from "./logs.ts";
import { runPreviewSmoke } from "./smoke.ts";
import { renderVitePlatformConfig } from "./vite-config.ts";

export interface PreviewDeps {
	env: WorkerEnv;
	db: Db;
	redis: Redis;
	events: EventSink;
	log: Logger;
	registry: ShutdownRegistry;
	allocator: PortAllocator;
}

export interface TrackedPreview {
	previewId: string;
	/** owning project: the hot-restart coordinator sweeps tracked previews by project */
	projectId: string;
	/** frontend child (vite dev server or bundled static server) */
	web: ChildProcess;
	/** backend child (full-stack workspaces only) */
	api: ChildProcess | null;
	webPort: number;
	apiPort: number | null;
	stopping: boolean;
	unregister: () => void;
	/** 前端进程输出尾（写入 .nb-preview.log）；随 startPreview 创建 */
	webOutput: OutputCapture;
	/** 后端进程输出尾（热重启时随新子进程替换，flush 从 entry 读最新引用） */
	apiOutput: OutputCapture | null;
	logs: PreviewLog;
	/** per-preview generated-vite-config dir (snapshot previews only); removed on teardown */
	configDir: string | null;
}

/** In-process registry of running preview children (single-worker deployment in v1). */
export class PreviewManager {
	private tracked = new Map<string, TrackedPreview>();

	get(previewId: string): TrackedPreview | undefined {
		return this.tracked.get(previewId);
	}

	set(entry: TrackedPreview): void {
		this.tracked.set(entry.previewId, entry);
	}

	delete(previewId: string): void {
		this.tracked.delete(previewId);
	}

	ids(): string[] {
		return [...this.tracked.keys()];
	}
}

const READY_PROBE_TIMEOUT_MS = 45_000;
/** Backend readiness budget for the /health/live -> / fallback decision (taskbook §2). */
const API_READY_PROBE_TIMEOUT_MS = 60_000;
const READY_PROBE_INTERVAL_MS = 750;
const NPM_INSTALL_TIMEOUT_MS = 15 * 60_000;
/**
 * Fallback ceiling for a `starting` row that no live start job owns (worker crash mid-start, a
 * ghost consumer that failed the job without touching the row). Must stay comfortably above the
 * npm-install budget so a RUNNING job's row — never swept anyway, the stale sweep skips rows
 * tracked in this process's manager — is never touched; it only bounds how long a user stares at
 * a spinner after a job dies without a row update.
 */
export const STALE_STARTING_MS = 5 * 60_000;
const STOP_GRACE_MS = 5_000;
/**
 * A preview row whose node missed its deployer heartbeat (nb_deploy_nodes, 30s beats) for this
 * long is treated as dead: the api proxy dials a dead host, so live workers fail the row (see
 * failPreviewsOnDeadNodes) instead of letting it count against the preview quotas forever.
 */
const NODE_STALE_MS = 5 * 60_000;
const DEAD_NODE_REASON = "预览所在节点离线，请重新发起预览";
const VITE_CONFIG_NAME = "vite.platform.config.ts";
/** Bind on all interfaces: the api container reverse-proxies /preview/* to worker:{port} (arch §7.4). */
const PREVIEW_BIND_HOST = "0.0.0.0";
/** Bundled dependency-free static server (assets/static-server.mjs); resolves from both src/ and dist/. */
const STATIC_SERVER_PATH = fileURLToPath(new URL("../../assets/static-server.mjs", import.meta.url));
/** Frontend directory candidates for vite mode, in priority order (split templates first). */
const FRONTEND_DIR_CANDIDATES: readonly string[] = ["frontend", "web", "."];

async function probeReady(port: number, base: string, timeoutMs: number): Promise<boolean> {
	const deadline = Date.now() + timeoutMs;
	const url = `http://127.0.0.1:${port}${base}`;
	while (Date.now() < deadline) {
		try {
			const response = await fetch(url, { signal: AbortSignal.timeout(3_000) });
			if (response.status < 500) return true;
		} catch {
			// not up yet
		}
		await new Promise((resolve) => setTimeout(resolve, READY_PROBE_INTERVAL_MS));
	}
	return false;
}

export async function handlePreviewJob(deps: PreviewDeps, manager: PreviewManager, job: PreviewJob): Promise<void> {
	if (typeof job?.previewId !== "string" || job.previewId === "") {
		deps.log.warn("malformed preview job payload; dropping", { job });
		return;
	}
	if (job.action === "client-log") {
		await appendClientErrors(deps, job);
		return;
	}
	if (job.action === "stop") {
		// Cluster guard: the api routes stop jobs to the owner node's queue, but a job enqueued
		// before the owner was stamped (or a legacy intake job claimed here) must not flip another
		// node's row to "stopped" while its children keep running on that node.
		const stopRows = await deps.db
			.select({ nodeId: previews.nodeId })
			.from(previews)
			.where(eq(previews.id, job.previewId))
			.limit(1);
		if (stopRows[0]?.nodeId != null && stopRows[0].nodeId !== deps.env.nodeId) {
			deps.log.warn("preview stop skipped: row belongs to another node", {
				previewId: job.previewId,
				nodeId: stopRows[0].nodeId,
			});
			return;
		}
		await stopPreview(deps, manager, job.previewId, "stop requested");
		return;
	}
	try {
		await startPreview(deps, manager, job);
	} catch (error) {
		// A crash mid-start (DB hiccup, unexpected spawn/FS error) fails the BullMQ job but leaves
		// the row starting forever — the user stares at a spinner until the stale sweep. Tear down
		// any half-started children and fail the row NOW with a readable, actionable reason.
		deps.log.error("preview start crashed; failing row", { previewId: job.previewId, error: String(error) });
		await previewLogFor(deps, job.previewId)
			.then((logs) => logs?.record(`预览启动异常：${String(error)}`))
			.catch(() => {});
		const zombie = manager.get(job.previewId);
		if (zombie !== undefined) await teardown(deps, manager, zombie);
		await deps.db
			.update(previews)
			.set({ state: "failed", error: `预览启动异常中断（${truncateSummary(String(error), 200)}），请重新发起预览` })
			.where(and(eq(previews.id, job.previewId), eq(previews.state, "starting")))
			.catch(() => {});
		await emitIfConversation(deps, job.conversationId ?? null, "preview.stopped", {
			previewId: job.previewId,
			reason: "预览启动异常中断，请重新发起",
		});
	}
}

async function previewLogFor(deps: PreviewDeps, previewId: string): Promise<PreviewLog | null> {
	const [row] = await deps.db.select().from(previews).where(eq(previews.id, previewId)).limit(1);
	return row === undefined
		? null
		: new PreviewLog(workspacePath(deps.env.workspacesDir, row.projectId), row.id, row.snapshotId, deps.log);
}

async function appendClientErrors(deps: PreviewDeps, job: PreviewJob): Promise<void> {
	if (!job.entries?.length) return;
	const rows = await deps.db.select().from(previews).where(eq(previews.id, job.previewId)).limit(1);
	const row = rows[0];
	if (row === undefined) {
		deps.log.warn("client-log dropped: preview row missing", { previewId: job.previewId });
		return;
	}
	// Cluster guard: the log file lives in the owner node's workspace; a mis-routed job (legacy
	// intake claim) must not write into a foreign node's (possibly missing) tree.
	if (row.nodeId !== null && row.nodeId !== deps.env.nodeId) {
		deps.log.warn("client-log dropped: preview belongs to another node", {
			previewId: job.previewId,
			nodeId: row.nodeId,
		});
		return;
	}
	const logs = new PreviewLog(workspacePath(deps.env.workspacesDir, row.projectId), row.id, row.snapshotId, deps.log);
	await logs.clientErrors(job.entries);
	// Escaped-defect signal (RSI): aggregate browser error signatures onto the project's latest outcome.
	await recordClientErrorOutcome(deps.db, { projectId: row.projectId, entries: job.entries }, deps.log);
}

/** Events need a conversation; preview jobs carry one but defensive nulls must not crash the job. */
async function emitIfConversation<T extends PlatformEventType>(
	deps: PreviewDeps,
	conversationId: string | null,
	type: T,
	payload: EventPayloadMap[T],
): Promise<void> {
	if (conversationId === null) return;
	await deps.events.appendEvent({ conversationId, type, payload });
}

/**
 * Mark a preview row failed and tell the conversation. `label` prefixes the preview.stopped
 * reason so restart failures say what actually failed ("预览启动失败" by default).
 */
async function markFailed(
	deps: PreviewDeps,
	previewId: string,
	conversationId: string | null,
	error: string,
	label = "预览启动失败",
): Promise<void> {
	const readable = truncateSummary(error, 1000);
	await deps.db
		.update(previews)
		.set({ state: "failed", error: readable })
		.where(eq(previews.id, previewId))
		.catch((dbError: unknown) => deps.log.warn("preview fail update error", { error: String(dbError) }));
	deps.log.warn("preview failed", { previewId, error: readable });
	await previewLogFor(deps, previewId)
		.then((logs) => logs?.record(`预览失败：${readable}`))
		.catch(() => {});
	await emitIfConversation(deps, conversationId, "preview.stopped", {
		previewId,
		reason: `${label}：${truncateSummary(readable, 200)}`,
	});
}

/** First candidate dir holding a package.json (split templates first); null = pure static workspace. */
async function detectFrontendDir(ws: string): Promise<string | null> {
	for (const name of FRONTEND_DIR_CANDIDATES) {
		const dir = name === "." ? ws : join(ws, name);
		if (await existsPath(join(dir, "package.json"))) return dir;
	}
	return null;
}

/**
 * Application root for the static preview server. Split templates put the shell in frontend/
 * (or web/): frontend/index.html must be served from that directory, not from the workspace root.
 * The decision mirrors publish/layout.resolveBuildDirName so preview and release agree.
 */
export async function resolveStaticRoot(ws: string, frontendDir: string | null): Promise<string> {
	if (frontendDir !== null) return frontendDir;
	for (const name of ["frontend", "web"]) {
		const dir = join(ws, name);
		if (await existsPath(join(dir, "index.html"))) return dir;
	}
	return ws;
}

/**
 * Whether the preview must `npm install` the backend before spawning it: the backend declares runtime
 * dependencies (detectBackend only reports a parsed package.json) and the workspace has no
 * node_modules yet. A backend without a package.json or without dependencies needs no install — the
 * spawn either works (node builtins) or fails on its own for a different, real reason.
 */
export function backendNeedsInstall(backend: BackendLayout | null, hasNodeModules: boolean): boolean {
	if (backend === null || hasNodeModules) return false;
	return (backend.packageJson?.dependencyCount ?? 0) > 0;
}

/** Tear down both children of a preview and free both ports; safe to call twice. */ async function teardown(
	deps: PreviewDeps,
	manager: PreviewManager,
	entry: TrackedPreview,
): Promise<void> {
	entry.stopping = true;
	// 日志文件保留（不删）：失败/停止后用户与引擎仍可回看最后一次运行的输出。
	const children = [entry.web, ...(entry.api === null ? [] : [entry.api])];
	for (const child of children) killGroup(child, "SIGTERM");
	const grace = new Promise<void>((resolve) => setTimeout(resolve, STOP_GRACE_MS));
	await Promise.race([Promise.all(children.map((child) => onExit(child))), grace]);
	for (const child of children) killGroup(child, "SIGKILL");
	entry.webOutput.flush?.();
	entry.apiOutput?.flush?.();
	await entry.logs.record("预览进程停止").catch(() => {});
	await entry.logs.drain().catch(() => {});
	manager.delete(entry.previewId);
	entry.unregister();
	if (entry.configDir !== null) await rm(entry.configDir, { recursive: true, force: true }).catch(() => {});
	deps.allocator.release(entry.webPort);
	if (entry.apiPort !== null) deps.allocator.release(entry.apiPort);
}

/**
 * Source tree for a preview: the live workspace, or — when the row points at a code snapshot —
 * an extraction cache under snapshotsDir/.extract/<snapshotId> (extracted on first use, reused
 * afterwards so repeated version previews skip the untar).
 * Returns null after marking the preview failed when the snapshot row is gone.
 */
async function resolvePreviewSourceDir(
	deps: PreviewDeps,
	previewRow: { snapshotId: string | null },
	projectId: string,
	previewId: string,
	conversationId: string | null,
): Promise<string | null> {
	if (previewRow.snapshotId === null) return workspacePath(deps.env.workspacesDir, projectId);
	const [snap] = await deps.db
		.select()
		.from(codeSnapshots)
		.where(eq(codeSnapshots.id, previewRow.snapshotId))
		.limit(1);
	if (snap === undefined) {
		await markFailed(deps, previewId, conversationId, "代码快照不存在");
		return null;
	}
	const dir = join(deps.env.snapshotsDir, ".extract", snap.id);
	if ((await listDir(dir)).length > 0) return dir;
	// Cluster: the tar may have been packed on another node; pull it before extracting.
	const tarFile = join(deps.env.snapshotsDir, snap.storageKey);
	if (!(await existsPath(tarFile))) {
		await fetchCodeSnapshotLocal({
			store: deps.env.objectStore,
			config: deps.env.objectStoreConfig,
			snapshotsDir: deps.env.snapshotsDir,
			storageKey: snap.storageKey,
			log: deps.log,
		});
		if (!(await existsPath(tarFile))) {
			await markFailed(deps, previewId, conversationId, "快照文件不在本节点，且对象存储不可用");
			return null;
		}
	}
	// Extract into a private staging dir, then rename into place: rename(2) on one volume is
	// atomic, so concurrent starts of the same snapshot never observe a half-extracted cache
	// (a plain check-then-extract would also leave a non-empty incomplete dir that the empty
	// check above would trust forever).
	const staging = await mkdtemp(join(deps.env.snapshotsDir, ".extract", `.staging-${snap.id}-`));
	try {
		await extractSnapshotLocal(deps.env.snapshotsDir, snap.storageKey, staging);
		await rename(staging, dir);
	} catch (error) {
		await rm(staging, { recursive: true, force: true }).catch(() => {});
		// A concurrent job won the rename first (rename onto a non-empty dir fails): the complete
		// cache is in place, so keep it instead of surfacing a spurious failure.
		if ((await listDir(dir)).length > 0) return dir;
		throw error;
	}
	return dir;
}

async function startPreview(deps: PreviewDeps, manager: PreviewManager, job: PreviewJob): Promise<void> {
	const previewId = job.previewId;
	// The nb_previews row is the source of truth: the frozen wire payload may be minimal
	// ({previewId, action}), so projectId/conversationId are backfilled from the row.
	const previewRows = await deps.db.select().from(previews).where(eq(previews.id, previewId)).limit(1);
	const previewRow = previewRows[0];
	if (previewRow === undefined) {
		deps.log.warn("preview row missing; dropping preview job", { previewId });
		return;
	}
	const projectId = typeof job.projectId === "string" && job.projectId !== "" ? job.projectId : previewRow.projectId;
	const conversationId =
		(typeof job.conversationId === "string" && job.conversationId !== ""
			? job.conversationId
			: previewRow.conversationId) ?? null;

	const existing = manager.get(previewId);
	if (
		existing !== undefined &&
		existing.web.exitCode === null &&
		existing.web.signalCode === null &&
		(existing.api === null || (existing.api.exitCode === null && existing.api.signalCode === null))
	) {
		await deps.db
			.update(previews)
			.set({ lastHeartbeatAt: new Date() })
			.where(eq(previews.id, previewId))
			.catch(() => {});
		await emitIfConversation(deps, conversationId, "preview.ready", { previewId, url: `/preview/${previewId}/` });
		return;
	}

	const projectRows = await deps.db.select().from(projects).where(eq(projects.id, projectId)).limit(1);
	if (projectRows[0] === undefined) {
		await markFailed(deps, previewId, conversationId, "项目不存在");
		return;
	}
	// C1 race guard (live previews only): a live preview writes into the shared workspace
	// (npm install, generated vite config, spawned servers). A terminal turn registers its
	// background finalizer (versioned tar) synchronously before releasing the workspace lock —
	// wait for it before the first workspace touch so the tar can never read a torn tree.
	// Snapshot previews work on the .extract cache instead and are unaffected.
	if (previewRow.snapshotId === null) await waitForPendingFinalizer(projectId);
	const ws = await resolvePreviewSourceDir(deps, previewRow, projectId, previewId, conversationId);
	if (ws === null) return;
	if (previewRow.snapshotId === null && (await listDir(ws)).length === 0) {
		// Cluster: a rescheduled live preview may land on a node that never ran the project's turns
		// (or on the residue of a failed swap). Pull the relocated tree — restoreWorkspace itself
		// only ever writes into an empty target, so the snapshot-source cache above can never be
		// clobbered by it.
		await restoreWorkspace({
			store: deps.env.objectStore,
			config: deps.env.objectStoreConfig,
			workspaceDir: ws,
			projectId,
			log: deps.log,
		});
	}
	if (!(await existsPath(ws)) || (previewRow.snapshotId === null && (await listDir(ws)).length === 0)) {
		await markFailed(deps, previewId, conversationId, "工作区不存在，请先生成应用");
		return;
	}

	// Claim the row: make "starting" visible right away (taskbook §8 start = claim state starting).
	// The WHERE is conditional on purpose: a late or duplicate start job must NOT resurrect a
	// stopped/failed row (or clobber a ready one) — "starting" is allowed so a redelivered job for
	// a crashed start re-claims idempotently. lastHeartbeatAt is stamped at claim so the
	// stale-starting sweep measures from real activity.
	const claimRows = await deps.db
		.update(previews)
		.set({
			state: "starting",
			error: null,
			workerHost: deps.env.previewHost,
			// Clustering: stamps ownership for the node-scoped sweeps and the per-node stop/log queues.
			nodeId: deps.env.nodeId,
			lastHeartbeatAt: new Date(),
			// a re-start must not keep the previous run's smoke verdict visible while starting
			smokeStatus: "pending",
			smokeErrors: null,
		})
		.where(and(eq(previews.id, previewId), inArray(previews.state, ["starting", "stopped", "failed"])))
		.returning({ id: previews.id })
		.catch((dbError: unknown) => {
			deps.log.warn("preview claim update failed", { error: String(dbError) });
			return [] as { id: string }[];
		});
	if (claimRows.length === 0) {
		deps.log.warn("preview start dropped: row left claimable states (stop/version-switch won the race)", {
			previewId,
		});
		return;
	}
	// Snapshot sources are immutable caches; logs always belong to the live project workspace.
	const logs = new PreviewLog(
		workspacePath(deps.env.workspacesDir, projectId),
		previewId,
		previewRow.snapshotId,
		deps.log,
	);
	await logs.activate();

	const progress = async (message: string): Promise<void> => {
		await logs.record(message);
		await emitIfConversation(deps, conversationId, "agent.progress.updated", {
			step: "preview",
			message: truncateSummary(message, 512),
		});
	};

	// First feedback after the claim: when a start job sits in the BullMQ queue (worker busy), the
	// UI would otherwise keep showing the PREVIOUS attempt's progress text with a growing timer.
	await progress("预览任务已接收，正在准备启动…");

	const frontendDir = await detectFrontendDir(ws);
	const backend = await detectBackend(ws);
	// Split templates keep the app in frontend/ (taskbook §2). The publish pipeline already resolves
	// that directory (resolveBuildDirName) — the preview must serve the SAME root, otherwise a static
	// frontend/ is looked up in the workspace root and answers 404.
	const staticRoot = await resolveStaticRoot(ws, frontendDir);
	// A backend with declared dependencies is spawned straight from the workspace, so its node_modules
	// must exist BEFORE ports are allocated and anything is spawned. The frontend path already
	// self-heals a missing install; without the same step here a deps-bearing backend exits with
	// MODULE_NOT_FOUND (fresh generation, a workspace restored from a source freeze — node_modules is
	// never frozen — or a failed agent install) and the preview fails instead of installing. Publish
	// installs its own copy separately (`npm install --omit=dev` into the artifact's server dir).
	if (backendNeedsInstall(backend, await existsPath(join(backend?.dir ?? ws, "node_modules")))) {
		const count = backend?.packageJson?.dependencyCount ?? 0;
		await progress(`安装后端依赖（npm install，${count} 个）…`);
		await deps.db
			.update(previews)
			.set({ lastHeartbeatAt: new Date() })
			.where(eq(previews.id, previewId))
			.catch(() => {});
		const install = await runCommand("npm", ["install", "--include=dev", "--no-audit", "--no-fund"], {
			cwd: backend?.dir ?? ws,
			env: sanitizeEnv(process.env),
			timeoutMs: NPM_INSTALL_TIMEOUT_MS,
		});
		if (install.timedOut || install.code !== 0) {
			const reason = install.timedOut ? "超时（15 分钟）" : `code=${install.code}`;
			const tail = truncateSummary(`${install.stderr}\n${install.stdout}`.trim(), 800);
			await markFailed(
				deps,
				previewId,
				conversationId,
				`后端依赖安装失败（${reason}）${tail === "" ? "" : `：${tail}`}`,
			);
			return;
		}
		await progress("后端依赖安装完成");
	}
	// Effective range: explicit PREVIEW_PORT_* env wins (operator override), else the admin-configured
	// settings (defaults 4100-4199) so the console can widen the range without a redeploy.
	const settings = await loadSettings(deps.db);
	const range = resolvePortRange(
		deps.env.previewPortMin,
		deps.env.previewPortMax,
		settings.preview_port_min,
		settings.preview_port_max,
	);
	let webPort: number;
	let apiPort: number | null = null;
	try {
		webPort = await deps.allocator.allocate(range.min, range.max);
		if (backend !== null) apiPort = await deps.allocator.allocate(range.min, range.max);
	} catch (error) {
		await markFailed(deps, previewId, conversationId, error instanceof Error ? error.message : String(error));
		return;
	}

	const base = `/preview/${previewId}/`;
	// Set in the vite branch below (static previews generate no config file).
	let perPreviewConfigDir: string | null = null;
	let web: ChildProcess;
	if (frontendDir === null) {
		// Static mode (taskbook §8): no package.json anywhere → bundled dependency-free static server
		// (SPA fallback + escape protection); no npm, no network. --dir is the app root: frontend/
		// for split templates (frontend/index.html), the workspace itself for single-page layouts.
		await progress("静态服务器启动中…");
		web = spawnGroup(
			process.execPath,
			[
				STATIC_SERVER_PATH,
				"--dir",
				staticRoot,
				"--port",
				String(webPort),
				"--base",
				base,
				"--host",
				PREVIEW_BIND_HOST,
			],
			{ cwd: staticRoot, env: sanitizeEnv(process.env) },
		);
	} else {
		if (!(await existsPath(join(frontendDir, "node_modules")))) {
			await progress("安装前端依赖（npm install）…");
			await deps.db
				.update(previews)
				.set({ lastHeartbeatAt: new Date() })
				.where(eq(previews.id, previewId))
				.catch(() => {});
			const install = await runCommand("npm", ["install", "--include=dev", "--no-audit", "--no-fund"], {
				cwd: frontendDir,
				env: sanitizeEnv(process.env),
				timeoutMs: NPM_INSTALL_TIMEOUT_MS,
			});
			if (install.timedOut) {
				deps.allocator.release(webPort);
				if (apiPort !== null) deps.allocator.release(apiPort);
				await markFailed(deps, previewId, conversationId, "npm install 超时（15 分钟）");
				return;
			}
			if (install.code !== 0) {
				const tail = truncateSummary(`${install.stderr}\n${install.stdout}`.trim(), 800);
				deps.allocator.release(webPort);
				if (apiPort !== null) deps.allocator.release(apiPort);
				await markFailed(deps, previewId, conversationId, `npm install 失败（code=${install.code}）：${tail}`);
				return;
			}
			await progress("前端依赖安装完成");
		}

		// The generated config embeds THIS preview's base (/preview/{id}/). For snapshot previews
		// the source tree is the SHARED .extract/<snapshotId> cache, so writing the config into it
		// would clobber the config of any other preview of the same snapshot (vite restarts on
		// config change and would pick up the wrong base). Snapshot previews get a per-preview
		// config dir, cleaned up on teardown; live previews keep the workspace's .pi-home.
		perPreviewConfigDir =
			previewRow.snapshotId === null ? null : join(deps.env.snapshotsDir, ".extract-configs", previewId);
		const configDir = perPreviewConfigDir ?? join(ws, ".pi-home");
		const configPath = join(configDir, VITE_CONFIG_NAME);
		await ensureDir(configDir);
		await writeFile(
			configPath,
			// HMR follows the page origin (the dedicated preview origin nginx listener); hardcoding
			// the platform port here would break deployments that remap ports.
			// 相对 vite base：产物资源/模块地址按 iframe 文档地址解析，预览即可在任意反代前缀
			// （如 /nexbuild/…）下工作，无需改动平台自身路径。
			renderVitePlatformConfig({ frontendDir, base: "./" }),
			"utf8",
		);

		web = spawnGroup(
			"npx",
			[
				"vite",
				"--port",
				String(webPort),
				"--host",
				PREVIEW_BIND_HOST,
				"--strictPort",
				"--base",
				base,
				"--config",
				configPath,
			],
			{ cwd: frontendDir, env: sanitizeEnv(process.env) },
		);
	}
	const webOutput = logs.capture(web, "前端");

	// Full stack (taskbook §2): run backend/ with PORT=<api_port>; the api container proxies
	// /preview/{id}/api/* to worker:{api_port}.
	let api: ChildProcess | null = null;
	let apiOutput: OutputCapture | null = null;
	if (backend !== null && apiPort !== null) {
		await progress(`启动后端服务（端口 ${apiPort}）…`);
		api = spawnBackend(backend, apiPort);
		apiOutput = logs.capture(api, "后端");
	}

	const stopChildren = (): void => {
		killGroup(web, "SIGKILL");
		if (api !== null) killGroup(api, "SIGKILL");
	};
	const unregister = deps.registry.register({ kind: "preview", id: previewId, stop: stopChildren });
	const entry: TrackedPreview = {
		previewId,
		projectId,
		web,
		api,
		webPort,
		apiPort,
		stopping: false,
		unregister,
		webOutput,
		apiOutput,
		logs,
		configDir: perPreviewConfigDir,
	};
	manager.set(entry);
	/** guards against a second failure (child crash racing the readiness probe) emitting duplicate events */
	let finished = false;

	const fail = async (message: string): Promise<void> => {
		if (finished) return;
		finished = true;
		await teardown(deps, manager, entry);
		await markFailed(deps, previewId, conversationId, message);
	};

	const watch = (child: ChildProcess, kind: "frontend" | "backend", output: OutputCapture) => {
		void onExit(child).then(async (info) => {
			if (entry.stopping) return;
			// A hot-restart replaced the backend child: the old process's exit is intentional, not a crash.
			if (kind === "backend" && entry.api !== child) return;
			const tail = truncateSummary(output.combined().trim(), 500);
			await fail(`预览${kind}进程退出 (code=${info.code} signal=${info.signal})${tail === "" ? "" : `：${tail}`}`);
		});
	};
	watch(web, "frontend", webOutput);
	if (api !== null && apiOutput !== null) watch(api, "backend", apiOutput);

	await progress(`预览服务启动中（端口 ${webPort}）…`);
	const webReady = await probeReady(webPort, base, READY_PROBE_TIMEOUT_MS);
	if (!webReady) {
		const tail = truncateSummary(webOutput.combined().trim(), 500);
		await fail(`预览就绪探测超时（45s）${tail === "" ? "" : `：${tail}`}`);
		return;
	}

	if (api !== null && apiPort !== null) {
		await progress("后端健康检查中…");
		const health = await probeHttpReady(apiPort, { timeoutMs: API_READY_PROBE_TIMEOUT_MS });
		if (!health.ok) {
			const tail = truncateSummary(apiOutput?.combined().trim() ?? "", 500);
			await fail(`后端健康检查失败：${health.error ?? "未就绪"}${tail === "" ? "" : `：${tail}`}`);
			return;
		}
	}

	// Race guard: a version switch retires the old row and enqueues stop; if this start job was
	// still probing when that landed, publishing "ready" now would leave a zombie preview holding
	// the ports (double-ready rows seen in the wild). Re-check the row and tear down instead.
	const [rowNow] = await deps.db
		.select({ state: previews.state })
		.from(previews)
		.where(eq(previews.id, previewId))
		.limit(1);
	if (rowNow === undefined || rowNow.state !== "starting") {
		deps.log.warn("preview start aborted: row no longer starting", {
			previewId,
			state: rowNow?.state ?? "missing",
		});
		const zombie = manager.get(previewId);
		if (zombie !== undefined) await teardown(deps, manager, zombie);
		return;
	}

	// The WHERE stays conditional: a stop that lands between the re-select above and this write
	// must not be overwritten, or we publish "ready" for a process that is about to be killed.
	const readyRows = await deps.db
		.update(previews)
		.set({
			state: "ready",
			webPort,
			apiPort,
			workerHost: deps.env.previewHost,
			nodeId: deps.env.nodeId,
			lastHeartbeatAt: new Date(),
			error: null,
		})
		.where(and(eq(previews.id, previewId), eq(previews.state, "starting")))
		.returning({ id: previews.id });
	if (readyRows.length === 0) {
		deps.log.warn("preview ready write skipped: row no longer starting", { previewId });
		const zombie = manager.get(previewId);
		if (zombie !== undefined) await teardown(deps, manager, zombie);
		return;
	}
	// Warm vite's dependency optimization now (first browser load otherwise pays for it): one
	// fire-and-forget GET of the served root, straight to the dev server (no proxy in between).
	void fetch(`http://${deps.env.previewHost}:${webPort}/preview/${previewId}/`, {
		signal: AbortSignal.timeout(30_000),
	}).catch(() => undefined);
	// Playwright smoke after ready is durable: fire-and-forget, never blocks the ready state, and
	// its own failure paths all resolve to skipped/failed (see smoke.ts) — the catch only guards
	// the settings read / row write around it.
	void runSmokeAfterReady(deps, { previewId, webPort, base, conversationId }).catch((error: unknown) =>
		deps.log.warn("preview smoke crashed unexpectedly", { previewId, error: String(error) }),
	);
	finished = true;
	await emitIfConversation(deps, conversationId, "preview.ready", { previewId, url: base });
	deps.log.info("preview ready", { previewId, webPort, apiPort, fullstack: backend !== null });
}

/** Spawn the workspace backend: cwd backend/, PORT=apiPort, detached process group. */
function spawnBackend(backend: BackendLayout, apiPort: number): ChildProcess {
	const env: Record<string, string> = { ...sanitizeEnv(process.env), PORT: String(apiPort), NODE_ENV: "development" };
	// start scripts may invoke local binaries (tsx, nodemon…) that live only in node_modules/.bin:
	// `npm start` would resolve them, the direct spawn here would not (ENOENT → code=null exit).
	env.PATH = `${join(backend.dir, "node_modules", ".bin")}:${env.PATH ?? ""}`;
	return spawnGroup(backend.startCommand.command, backend.startCommand.args, { cwd: backend.dir, env });
}

/**
 * Hot-restart a running preview's backend child (fix item 1, 2026-09): the preview backend runs
 * `tsx server.ts` with no watcher, so backend code rewritten during a turn keeps serving the OLD
 * build while the browser (vite HMR + auto-refreshed iframe) already calls the NEW routes — the
 * "后端不可达" 404/502 window. Kills the old child, re-detects the backend layout from the live
 * workspace, spawns a fresh child on the SAME api_port and re-runs the health gate.
 *
 * Race guards mirror startPreview: nothing is revived while a stop/version-switch/reap won
 * (entry.stopping, or the row is no longer a ready live preview), and the ready-side writes
 * re-check the row. Failure does NOT tear the preview down: the frontend child keeps serving,
 * a preview.backend.restart{phase:"failed"} event tells the UI, and the next file-change
 * debounce / turn-end trigger retries — the unreachable window stays visible instead.
 */
export async function restartPreviewBackend(
	deps: PreviewDeps,
	manager: PreviewManager,
	entry: TrackedPreview,
	reason: string,
): Promise<boolean> {
	if (entry.stopping) return false;
	if (entry.api === null || entry.apiPort === null) return false; // preview has no backend child
	const previewId = entry.previewId;
	const [row] = await deps.db
		.select({
			state: previews.state,
			snapshotId: previews.snapshotId,
			apiPort: previews.apiPort,
			conversationId: previews.conversationId,
		})
		.from(previews)
		.where(eq(previews.id, previewId))
		.limit(1);
	// Only a still-ready LIVE preview may hot-restart: snapshot previews serve an immutable
	// extraction (their code never changes), and a stop/version-switch/reap that landed in the
	// meantime must not be overwritten or revived.
	if (row === undefined || row.state !== "ready" || row.snapshotId !== null || row.apiPort !== entry.apiPort) {
		return false;
	}
	const conversationId = row.conversationId ?? null;

	const failPreview = async (message: string): Promise<void> => {
		if (entry.stopping) return;
		await teardown(deps, manager, entry);
		await markFailed(deps, previewId, conversationId, message);
	};

	// Retire the old child first; entry.api moves to null so the start watch's exit callback
	// (entry.api !== child) ignores this intentional kill. Wait like teardown does.
	const oldApi = entry.api;
	entry.api = null;
	await entry.logs.record(`重启后端：${reason}`).catch(() => {});
	killGroup(oldApi, "SIGTERM");
	const grace = new Promise<void>((resolve) => setTimeout(resolve, STOP_GRACE_MS));
	await Promise.race([onExit(oldApi), grace]);
	killGroup(oldApi, "SIGKILL");
	entry.apiOutput?.flush?.();

	const ws = workspacePath(deps.env.workspacesDir, entry.projectId);
	const backend = await detectBackend(ws);
	if (backend === null) {
		deps.log.warn("preview backend restart skipped: workspace has no backend/ anymore", { previewId, reason });
		await emitIfConversation(deps, conversationId, "preview.backend.restart", {
			previewId,
			phase: "failed",
			error: "工作区已无 backend/ 目录，后端未重启",
		});
		return false;
	}

	await emitIfConversation(deps, conversationId, "preview.backend.restart", { previewId, phase: "restarting" });
	const api = spawnBackend(backend, entry.apiPort);
	const apiOutput = entry.logs.capture(api, "后端");
	entry.api = api;
	entry.apiOutput = apiOutput;
	// Same watch semantics as startPreview, guarded on child identity so a subsequent hot-restart
	// that swaps entry.api silences this closure for the replaced child.
	void onExit(api).then(async (info) => {
		if (entry.stopping || entry.api !== api) return;
		const tail = truncateSummary(apiOutput.combined().trim(), 500);
		await failPreview(`预览后端进程退出 (code=${info.code} signal=${info.signal})${tail === "" ? "" : `：${tail}`}`);
	});
	// Health gate with an exit short-circuit: a child that dies mid-probe answers immediately
	// instead of burning the whole probe budget.
	const health: HealthResult = await Promise.race([
		probeHttpReady(entry.apiPort, { timeoutMs: API_READY_PROBE_TIMEOUT_MS }),
		onExit(api).then(
			(info): HealthResult => ({
				ok: false,
				path: null,
				status: null,
				error: `进程提前退出 (code=${info.code ?? "-"} signal=${info.signal ?? "-"})`,
			}),
		),
	]);
	if (!health.ok) {
		// Keep the preview (and its frontend child) alive: the UI surfaces the unreachable state
		// and the next debounce/turn-end trigger retries with the then-current code.
		const tail = truncateSummary(apiOutput.combined().trim(), 500);
		deps.log.warn("preview backend restart failed", { previewId, reason, error: health.error, tail });
		await emitIfConversation(deps, conversationId, "preview.backend.restart", {
			previewId,
			phase: "failed",
			error: truncateSummary(`后端健康检查失败：${health.error ?? "未就绪"}${tail === "" ? "" : `：${tail}`}`, 500),
		});
		return false;
	}
	// Race guard before publishing: a stop/version-switch/reap may have landed while probing.
	const [rowNow] = await deps.db
		.select({ state: previews.state })
		.from(previews)
		.where(eq(previews.id, previewId))
		.limit(1);
	if (rowNow === undefined || rowNow.state !== "ready") {
		deps.log.warn("preview backend restart abandoned: row no longer ready", {
			previewId,
			state: rowNow?.state ?? "missing",
		});
		return false;
	}
	await deps.db
		.update(previews)
		.set({ lastHeartbeatAt: new Date() })
		.where(and(eq(previews.id, previewId), eq(previews.state, "ready")));
	await emitIfConversation(deps, conversationId, "preview.backend.restart", { previewId, phase: "ready" });
	deps.log.info("preview backend restarted", { previewId, apiPort: entry.apiPort, reason });
	return true;
}

export interface SmokeContext {
	previewId: string;
	webPort: number;
	/** vite base of this preview, e.g. /preview/{id}/ (same shape probeReady dials). */
	base: string;
	conversationId: string | null;
}

/**
 * Playwright smoke after ready (async, best-effort): headless Chromium opens the preview page and
 * the result is written back to nb_previews (smoke_status/smoke_errors) plus a preview.smoke event
 * for the timeline. The write is CONDITIONAL on the row still being ready — stop/version-switch/
 * reaping winning the race means the result is dropped (never resurrects a dead preview). A smoke
 * failure never changes the preview's ready state.
 */
export async function runSmokeAfterReady(deps: PreviewDeps, context: SmokeContext): Promise<void> {
	const settings = await loadSettings(deps.db);
	if (!settings.preview_smoke_enabled) {
		deps.log.info("preview smoke disabled by settings", { previewId: context.previewId });
		return;
	}
	// Same URL shape probeReady dials: the worker serves the app itself on web_port under the vite
	// base (/preview/{id}/) — 127.0.0.1 inside the worker container, no api proxy in between.
	const result = await runPreviewSmoke(`http://127.0.0.1:${context.webPort}${context.base}`);
	const writeRows = await deps.db
		.update(previews)
		.set({ smokeStatus: result.status, smokeErrors: JSON.stringify(result.errors) })
		.where(and(eq(previews.id, context.previewId), eq(previews.state, "ready")))
		.returning({ id: previews.id })
		.catch((dbError: unknown) => {
			deps.log.warn("preview smoke write failed", { previewId: context.previewId, error: String(dbError) });
			return [] as { id: string }[];
		});
	if (writeRows.length === 0) {
		deps.log.warn("preview smoke result dropped: preview no longer ready (stop/reap won the race)", {
			previewId: context.previewId,
			status: result.status,
		});
		return;
	}
	deps.log.info("preview smoke done", {
		previewId: context.previewId,
		status: result.status,
		errors: result.errors.length,
	});
	// Backfill the project's latest pending generation outcome with the smoke verdict so the RSI
	// flywheel can attribute browser-level failures to the artifact versions that produced the turn.
	const [previewRow] = await deps.db
		.select({ projectId: previews.projectId })
		.from(previews)
		.where(eq(previews.id, context.previewId))
		.limit(1);
	if (previewRow !== undefined) {
		await recordSmokeOutcome(
			deps.db,
			{ projectId: previewRow.projectId, status: result.status, errors: result.errors },
			deps.log,
		);
	}
	await emitIfConversation(deps, context.conversationId, "preview.smoke", {
		previewId: context.previewId,
		status: result.status,
		errors: result.errors,
	});
}

export async function stopPreview(
	deps: PreviewDeps,
	manager: PreviewManager,
	previewId: string,
	reason: string,
): Promise<void> {
	const entry = manager.get(previewId);
	if (entry !== undefined) {
		await teardown(deps, manager, entry);
	}
	const rows = await deps.db.select().from(previews).where(eq(previews.id, previewId)).limit(1);
	const preview = rows[0];
	await deps.db
		.update(previews)
		.set({ state: "stopped", webPort: null, apiPort: null })
		.where(and(eq(previews.id, previewId), ne(previews.state, "stopped")));
	if (preview?.conversationId) {
		await emitIfConversation(deps, preview.conversationId, "preview.stopped", { previewId, reason });
	}
	deps.log.info("preview stopped", { previewId, reason });
}

/**
 * Worker-boot sweep (B15, 2026-09-17 live incident): preview children live in this worker's
 * process tree — a container restart kills them all, yet their rows stay `ready`/`starting` and
 * the api proxy 502s until the idle reaper fires 30 minutes later. Fail them at boot with a
 * readable reason so the UI offers 重新启动 immediately. Node-scoped (clustering): only rows this
 * node owned are touched, so a rolling restart of one node never fails another node's live previews.
 */
export async function failOrphanedPreviewsOnBoot(deps: PreviewDeps): Promise<number> {
	const rows = await deps.db
		.select()
		.from(previews)
		.where(and(inArray(previews.state, ["ready", "starting"]), ownedPreviewRows(deps)));
	for (const row of rows) {
		const reason = "worker 重启导致预览进程丢失，请重新启动预览";
		await deps.db.update(previews).set({ state: "failed", error: reason }).where(eq(previews.id, row.id));
		await emitIfConversation(deps, row.conversationId ?? null, "preview.stopped", { previewId: row.id, reason });
		deps.log.warn("orphaned preview failed on boot", { previewId: row.id, state: row.state });
	}
	return rows.length;
}

/**
 * Node ownership filter for the cluster sweeps: rows THIS worker's process tree could be hosting.
 * node_id is stamped at claim; the workerHost fallback covers rows written before clustering
 * (single host: the host string is this node's advertised address).
 */
function ownedPreviewRows(deps: PreviewDeps) {
	return or(
		eq(previews.nodeId, deps.env.nodeId),
		and(isNull(previews.nodeId), eq(previews.workerHost, deps.env.previewHost)),
	);
}

/** Idle回收 (ws3 spec §3): ready previews without heartbeat for settings.preview_idle_timeout_minutes. */
export async function reapIdlePreviews(deps: PreviewDeps, manager: PreviewManager): Promise<number> {
	const settings = await loadSettings(deps.db);
	const timeoutMs = Math.max(1, settings.preview_idle_timeout_minutes) * 60_000;
	const cutoff = new Date(Date.now() - timeoutMs);
	// Node scoping: every worker runs this sweep, so each only reaps the previews its own process
	// tree hosts — marking a foreign node's row stopped would leak its children.
	const rows = await deps.db
		.select()
		.from(previews)
		.where(
			and(
				eq(previews.state, "ready"),
				// coalesce(last_heartbeat_at, created_at) < cutoff, expressed with plain operators.
				or(
					and(isNull(previews.lastHeartbeatAt), lt(previews.createdAt, cutoff)),
					lt(previews.lastHeartbeatAt, cutoff),
				),
				ownedPreviewRows(deps),
			),
		);
	let reaped = 0;
	for (const row of rows) {
		await stopPreview(deps, manager, row.id, `空闲超过 ${settings.preview_idle_timeout_minutes} 分钟，自动回收`);
		reaped += 1;
	}
	// starting rows with no activity for STALE_STARTING_MS can never become ready in this process
	// (worker restart mid-start, or a ghost consumer that completed the job no-op): fail them with a
	// readable error + timeline event so the user retries instead of staring at a spinner.
	const staleCutoff = new Date(Date.now() - STALE_STARTING_MS);
	const staleStarting = await deps.db
		.select()
		.from(previews)
		.where(
			and(
				eq(previews.state, "starting"),
				or(
					and(isNull(previews.lastHeartbeatAt), lt(previews.createdAt, staleCutoff)),
					lt(previews.lastHeartbeatAt, staleCutoff),
				),
				ownedPreviewRows(deps),
			),
		);
	for (const row of staleStarting) {
		if (manager.get(row.id) !== undefined) continue;
		const reason = "预览启动中断（worker 重启或任务丢失），请重新发起预览";
		await deps.db.update(previews).set({ state: "failed", error: reason }).where(eq(previews.id, row.id));
		await emitIfConversation(deps, row.conversationId ?? null, "preview.stopped", { previewId: row.id, reason });
		deps.log.warn("stale starting preview failed", { previewId: row.id });
	}
	await failPreviewsOnDeadNodes(deps);
	if (reaped > 0) deps.log.info("idle previews reaped", { reaped });
	return reaped;
}

/**
 * Dead-node GC (clustering): rows hosted by a node whose deployer heartbeat (nb_deploy_nodes,
 * 30s beats) went quiet are unreachable — the api proxy dials a dead host — yet they still count
 * against the preview quotas. Any live worker fails them; the conditional UPDATE ... RETURNING
 * claims each row so concurrent sweepers emit exactly one event. Rows without node_id are left to
 * their node's own boot/idle sweeps (the workerHost fallback above covers the single-host case).
 */
async function failPreviewsOnDeadNodes(deps: PreviewDeps): Promise<void> {
	const deadNodeIds = (
		await deps.db
			.select({ id: deployNodes.id })
			.from(deployNodes)
			.where(lt(deployNodes.lastHeartbeatAt, new Date(Date.now() - NODE_STALE_MS)))
	)
		.map((node) => node.id)
		.filter((id) => id !== deps.env.nodeId);
	if (deadNodeIds.length === 0) return;
	const failed = await deps.db
		.update(previews)
		.set({ state: "failed", error: DEAD_NODE_REASON, webPort: null, apiPort: null })
		.where(and(inArray(previews.nodeId, deadNodeIds), inArray(previews.state, ["starting", "ready"])))
		.returning({ id: previews.id, conversationId: previews.conversationId });
	for (const row of failed) {
		await emitIfConversation(deps, row.conversationId, "preview.stopped", {
			previewId: row.id,
			reason: DEAD_NODE_REASON,
		});
	}
	if (failed.length > 0) {
		deps.log.warn("previews on dead nodes failed", { nodes: deadNodeIds, count: failed.length });
	}
}
