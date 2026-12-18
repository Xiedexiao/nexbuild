// Release runtime control plane (taskbook §2 F2/F7): glue between the DB row (source of truth), the
// manifest on disk and the process supervisor.
//
//   publish       -> start the runtime of the freshly activated node release
//   rollback      -> reconcile stops the superseded runtime and starts the promoted one
//   offline       -> reconcile stops the runtime
//   admin restart -> runtime_state='starting' marker (+ optional nb:publish job) -> restart
//   worker boot   -> reconcile re-starts every active node release that claims a live runtime
//
// All transitions write nb_releases.runtime_* and append release.runtime.* events to the project's
// latest conversation (architecture §6 vocabulary).
//
// RUNTIME_MODE=docker (taskbook §2.7) makes this whole module inert: the deployer owns the container
// and nb_deployments.observed_state, so the worker must not spawn a process, allocate a port, write
// nb_releases.runtime_* or emit release.runtime.* — one writer per field. Every entry point below
// checks hostsNodeRuntimes() before doing anything.
import type { EventPayloadMap, PlatformEventType } from "@nexbuild/platform-shared";
import { projects, type ReleaseRow, releases } from "@nexbuild/platform-shared/schema";
import { and, eq, inArray, or } from "drizzle-orm";
import type { Db } from "../lib/db.ts";
import { hostsNodeRuntimes, sanitizeEnv, type WorkerEnv } from "../lib/env.ts";
import { type EventSink, findLatestConversationId } from "../lib/events.ts";
import type { Logger } from "../lib/log.ts";
import type { PortAllocator } from "../lib/ports.ts";
import { existsPath } from "../lib/workspace.ts";
import { readReleaseManifest, resolveReleaseServerDir, resolveReleaseStartCommand } from "../publish/artifacts.ts";
// type-only: the publish pipeline owns this seam, importing it back at runtime would be a cycle
import type { ReleaseRuntimeControl } from "../publish/processor.ts";
import {
	markProcessDeploymentFailed,
	markProcessDeploymentRunning,
	markProcessDeploymentStarting,
	markProcessDeploymentStopped,
	type ProcessDeploymentDeps,
	syncProcessDeployments,
} from "./deployment.ts";
import { reclaimRuntimeProcess } from "./reclaim.ts";
import {
	planRuntimeReconcile,
	type ReconcileAction,
	type ReconcileMode,
	type RuntimeReconcileRelease,
	reconcileReasonText,
} from "./reconcile.ts";
import type { ReleaseRuntimeSupervisor, RuntimeReporter, RuntimeTarget } from "./supervisor.ts";

export interface RuntimeDeps {
	env: WorkerEnv;
	db: Db;
	events: EventSink;
	log: Logger;
	allocator: PortAllocator;
	supervisor: ReleaseRuntimeSupervisor;
	reporter: DbRuntimeReporter;
}

export interface ReconcileSummary {
	/** true when RUNTIME_MODE=docker made the pass a no-op (no spawn, no port, no DB write) */
	skipped: boolean;
	planned: number;
	started: number;
	stopped: number;
	restarted: number;
	markedStopped: number;
	failed: number;
}

function emptySummary(): ReconcileSummary {
	return { skipped: false, planned: 0, started: 0, stopped: 0, restarted: 0, markedStopped: 0, failed: 0 };
}

export interface RuntimeReporterDeps {
	db: Db;
	events: EventSink;
	log: Logger;
	/** host the api reaches this worker on (WORKER_HOST); published as the deployment network alias */
	workerHost: string;
}

/**
 * nb_releases.runtime_* writer + release.runtime.* event emitter.
 *
 * Process-mode transitions are mirrored into the project's nb_deployments row here (defect B7) so the
 * admin console can see process deployments: the reporter is the one place every supervisor
 * transition passes through, which keeps the worker the single writer of that row in this mode. The
 * row writes are best-effort (never throw) — admin visibility must not break a runtime transition.
 */
export class DbRuntimeReporter implements RuntimeReporter {
	private deps: RuntimeReporterDeps;

	constructor(deps: RuntimeReporterDeps) {
		this.deps = deps;
	}

	async onStarting(target: RuntimeTarget, port: number): Promise<void> {
		await this.patch(target.releaseId, {
			runtimeState: "starting",
			runtimePort: port,
			runtimePid: null,
			runtimeError: null,
		});
		await markProcessDeploymentStarting(this.deploymentDeps(), {
			projectId: target.projectId,
			releaseId: target.releaseId,
			workerHost: this.deps.workerHost,
			port,
		});
		await this.emit(target.projectId, "release.runtime.starting", { releaseId: target.releaseId, kind: "node" });
	}

	async onRunning(target: RuntimeTarget, port: number, pid: number | null): Promise<void> {
		await this.patch(target.releaseId, {
			runtimeState: "running",
			runtimePort: port,
			runtimePid: pid,
			runtimeError: null,
		});
		await markProcessDeploymentRunning(this.deploymentDeps(), {
			projectId: target.projectId,
			releaseId: target.releaseId,
			workerHost: this.deps.workerHost,
			port,
		});
		await this.emit(target.projectId, "release.runtime.started", {
			releaseId: target.releaseId,
			kind: "node",
			port,
			url: `/apps/${target.slug}/`,
		});
	}

	async onFailed(target: RuntimeTarget, error: string, restarting: boolean): Promise<void> {
		await this.failRelease(target.releaseId, target.projectId, error);
		if (restarting) {
			this.deps.log.warn("release runtime restarting after failure", { releaseId: target.releaseId, error });
		}
	}

	async onStopped(target: RuntimeTarget, reason: string): Promise<void> {
		await this.markStopped(target.releaseId, target.projectId, reason);
	}

	/** Runtime failure without a target (e.g. the artifact's manifest/server dir is unusable). */
	async failRelease(releaseId: string, projectId: string, error: string): Promise<void> {
		const readable = error.length > 1000 ? error.slice(0, 1000) : error;
		await this.patch(releaseId, { runtimeState: "failed", runtimeError: readable });
		await markProcessDeploymentFailed(this.deploymentDeps(), { projectId, releaseId, error: readable });
		await this.emit(projectId, "release.runtime.failed", { releaseId, error: readable });
		this.deps.log.warn("release runtime failed", { releaseId, error: readable });
	}

	/** Stop bookkeeping for a release this worker does not own (stale row / orphan reclaim). */
	async markStopped(releaseId: string, projectId: string, reason: string): Promise<void> {
		await this.patch(releaseId, { runtimeState: "stopped", runtimePort: null, runtimePid: null, runtimeError: null });
		await markProcessDeploymentStopped(this.deploymentDeps(), { projectId, releaseId, reason });
		await this.emit(projectId, "release.runtime.stopped", { releaseId, reason });
	}

	private deploymentDeps(): ProcessDeploymentDeps {
		return { db: this.deps.db, log: this.deps.log };
	}

	private async patch(releaseId: string, values: Partial<ReleaseRow>): Promise<void> {
		try {
			await this.deps.db.update(releases).set(values).where(eq(releases.id, releaseId));
		} catch (error) {
			this.deps.log.warn("runtime state update failed", { releaseId, error: String(error) });
		}
	}

	private async emit<T extends PlatformEventType>(
		projectId: string,
		type: T,
		payload: EventPayloadMap[T],
	): Promise<void> {
		try {
			const conversationId = await findLatestConversationId(this.deps.db, projectId);
			if (conversationId === null) return;
			await this.deps.events.appendEvent({ conversationId, type, payload });
		} catch (error) {
			this.deps.log.warn("runtime event append failed", { projectId, type, error: String(error) });
		}
	}
}

type ReleaseWithProject = { release: ReleaseRow; projectSlug: string; projectActiveReleaseId: string | null };

/** Build the runtime target (cwd + start command + env) from the release row and its manifest. */
export async function buildRuntimeTarget(
	release: ReleaseRow,
	slug: string,
): Promise<{ ok: true; target: RuntimeTarget } | { ok: false; error: string }> {
	if (release.artifactPath === null || release.artifactPath === "") {
		return { ok: false, error: "发布制品目录缺失，无法启动运行时" };
	}
	const artifactDir = release.artifactPath;
	const manifest = await readReleaseManifest(artifactDir);
	const cwd = resolveReleaseServerDir(artifactDir, manifest);
	if (!(await existsPath(cwd))) {
		return { ok: false, error: `运行时目录不存在：${cwd}` };
	}
	return {
		ok: true,
		target: {
			releaseId: release.id,
			projectId: release.projectId,
			slug,
			cwd,
			startCommand: resolveReleaseStartCommand(manifest),
			env: { ...sanitizeEnv(process.env), NODE_ENV: "production" },
		},
	};
}

async function loadReleaseWithProject(deps: RuntimeDeps, releaseId: string): Promise<ReleaseWithProject | null> {
	const rows = await deps.db
		.select({ release: releases, projectSlug: projects.slug, projectActiveReleaseId: projects.activeReleaseId })
		.from(releases)
		.innerJoin(projects, eq(releases.projectId, projects.id))
		.where(eq(releases.id, releaseId))
		.limit(1);
	return rows[0] ?? null;
}

/**
 * Terminate a leftover detached process recorded in nb_releases.runtime_pid — but ONLY when this
 * worker does not currently own a process for that release. A tracked entry is the live runtime
 * (its pid is exactly the recorded one), so reclaiming there would kill the app we are about to
 * reuse; the supervisor's own stop path owns that lifecycle.
 */
async function reclaimOrphan(deps: RuntimeDeps, release: ReleaseRow): Promise<void> {
	if (deps.supervisor.has(release.id)) return;
	await reclaimRuntimeProcess(release.runtimePid, release.artifactPath ?? "", deps.log);
}

/** Start (or reuse) a node release runtime; artifact problems are reported as runtime failures. */
async function startRuntime(deps: RuntimeDeps, releaseId: string, reason: string): Promise<void> {
	const found = await loadReleaseWithProject(deps, releaseId);
	if (found === null) {
		deps.log.warn("runtime start skipped: release not found", { releaseId });
		return;
	}
	const { release, projectSlug } = found;
	if (release.artifactKind !== "node") {
		deps.log.info("runtime start skipped: static artifact", { releaseId });
		return;
	}
	const built = await buildRuntimeTarget(release, projectSlug);
	if (!built.ok) {
		await deps.reporter.failRelease(releaseId, release.projectId, built.error);
		return;
	}
	await reclaimOrphan(deps, release);
	await deps.supervisor.ensure(built.target, reason);
}

/** Force a fresh process for a node release (admin restart / rollback switch to a new artifact). */
async function restartRuntime(deps: RuntimeDeps, releaseId: string, reason: string): Promise<void> {
	const found = await loadReleaseWithProject(deps, releaseId);
	if (found === null || found.release.artifactKind !== "node") return;
	const built = await buildRuntimeTarget(found.release, found.projectSlug);
	if (!built.ok) {
		await deps.reporter.failRelease(releaseId, found.release.projectId, built.error);
		return;
	}
	await reclaimOrphan(deps, found.release);
	await deps.supervisor.restart(built.target, reason);
}

async function stopRuntime(deps: RuntimeDeps, releaseId: string, reason: string): Promise<boolean> {
	return deps.supervisor.stop(releaseId, reason);
}

/**
 * Publish-job control path. A job for a release that is no longer "building" is a runtime control
 * request — this is how an api that only has the frozen queue can trigger offline/self-heal:
 *   state=active                         -> ensure running (idempotent)
 *   state=offline | superseded | failed  -> stop (idempotent)
 * The explicit admin restart arrives as a ReleaseActionJob instead (handleReleaseActionJob).
 */
export async function handleRuntimeControlJob(deps: RuntimeDeps, releaseId: string): Promise<boolean> {
	if (!hostsNodeRuntimes(deps.env)) {
		// docker mode: the deployer owns this release's container. The control surface is the
		// nb_deployments row + a QUEUE_DEPLOY action, never a worker-owned process (taskbook §2.7).
		deps.log.info("runtime control ignored: RUNTIME_MODE=docker", { releaseId });
		return false;
	}
	const found = await loadReleaseWithProject(deps, releaseId);
	if (found === null) return false;
	const { release, projectSlug, projectActiveReleaseId } = found;
	if (release.artifactKind !== "node") return false;
	if (release.state === "offline" || release.state === "superseded" || release.state === "failed") {
		await stopRuntime(deps, releaseId, reconcileReasonText("offline"));
		return true;
	}
	if (release.state !== "active") return false;
	if (release.id !== projectActiveReleaseId) {
		deps.log.info("runtime control skipped: release is not the active one", { releaseId, projectSlug });
		return false;
	}
	await startRuntime(deps, releaseId, "运行时任务：确保运行中");
	return true;
}

/**
 * RELEASE_ACTION_JOB_NAME ("release-action") consumer — the ratified F7 command that rides
 * QUEUE_PUBLISH: {releaseId, projectId, action:"restart-runtime"}. Semantics: stop the current
 * runtime (if any), start it again from the built artifact, health-gate it, then write
 * runtime_port/runtime_state=running and emit release.runtime.stopped{reason:"restart"} followed by
 * release.runtime.started{port,url}; a health failure writes runtime_state=failed + runtime_error and
 * emits release.runtime.failed. Safe for a release that is no longer the project's active one
 * (warn + no-op) and for duplicate delivery (a restart already in flight is reused, never doubled).
 */
export async function handleReleaseActionJob(
	deps: RuntimeDeps,
	job: { releaseId?: string; projectId?: string; action?: string },
): Promise<boolean> {
	if (!hostsNodeRuntimes(deps.env)) {
		// docker mode: an admin restart is a nb_deployments action the API queues on QUEUE_DEPLOY
		// (taskbook §3); this process-mode command must not spawn anything.
		deps.log.info("release action ignored: RUNTIME_MODE=docker", { job });
		return false;
	}
	if (job?.action !== "restart-runtime") {
		deps.log.warn("unknown release action; ignoring", { job });
		return false;
	}
	const releaseId = job.releaseId;
	if (typeof releaseId !== "string" || releaseId === "") {
		deps.log.warn("malformed release action payload; dropping", { job });
		return false;
	}
	const found = await loadReleaseWithProject(deps, releaseId);
	if (found === null) {
		deps.log.warn("runtime restart skipped: release not found", { releaseId });
		return false;
	}
	const { release, projectSlug, projectActiveReleaseId } = found;
	if (release.artifactKind !== "node") {
		deps.log.warn("runtime restart skipped: static artifact", { releaseId, projectSlug });
		return false;
	}
	if (release.state !== "active" || release.id !== projectActiveReleaseId) {
		deps.log.warn("runtime restart skipped: release is not the active one", {
			releaseId,
			projectSlug,
			state: release.state,
		});
		return false;
	}
	await restartRuntime(deps, releaseId, "restart");
	return true;
}

/** Runtime control handed to the publish pipeline (fresh publish starts; demoted releases stop). */
export function createRuntimeControl(deps: RuntimeDeps): ReleaseRuntimeControl {
	if (!hostsNodeRuntimes(deps.env)) {
		// docker mode: publish already hands the release to the deployer; this seam stays inert so an
		// accidental call site can never spawn a process or allocate a port.
		deps.log.info("process runtime control disabled: RUNTIME_MODE=docker");
		return {
			control: async () => false,
			start: async () => {},
			stop: async () => {},
		};
	}
	return {
		control: (releaseId) => handleRuntimeControlJob(deps, releaseId),
		start: (releaseId, reason) => startRuntime(deps, releaseId, reason),
		stop: async (releaseId, reason) => {
			await stopRuntime(deps, releaseId, reason);
		},
	};
}

/** Rows the reconcile planner needs: tracked, serving, or still claiming a live runtime. */
async function loadReconcileReleases(deps: RuntimeDeps, trackedIds: string[]): Promise<RuntimeReconcileRelease[]> {
	const serving = and(eq(projects.activeReleaseId, releases.id), eq(releases.state, "active"));
	const live = inArray(releases.runtimeState, ["starting", "running"]);
	const tracked = trackedIds.length > 0 ? inArray(releases.id, trackedIds) : undefined;
	const rows = await deps.db
		.select({
			releaseId: releases.id,
			projectId: releases.projectId,
			slug: projects.slug,
			state: releases.state,
			runtimeState: releases.runtimeState,
			runtimePort: releases.runtimePort,
			projectActiveReleaseId: projects.activeReleaseId,
		})
		.from(releases)
		.innerJoin(projects, eq(releases.projectId, projects.id))
		.where(and(eq(releases.artifactKind, "node"), or(serving, live, tracked)));
	return rows;
}

async function applyAction(deps: RuntimeDeps, action: ReconcileAction): Promise<void> {
	const reason = reconcileReasonText(action.reason);
	switch (action.kind) {
		case "start":
			await startRuntime(deps, action.releaseId, reason);
			return;
		case "restart":
			await restartRuntime(deps, action.releaseId, reason);
			return;
		case "stop":
			await stopRuntime(deps, action.releaseId, reason);
			return;
		case "mark-stopped": {
			const rows = await deps.db
				.select({ runtimePid: releases.runtimePid, artifactPath: releases.artifactPath })
				.from(releases)
				.where(eq(releases.id, action.releaseId))
				.limit(1);
			const row = rows[0];
			if (row !== undefined) await reclaimRuntimeProcess(row.runtimePid, row.artifactPath ?? "", deps.log);
			await deps.reporter.markStopped(action.releaseId, action.projectId, reason);
			return;
		}
	}
}

/**
 * One reconcile pass (boot = worker startup, periodic = every RECONCILE_INTERVAL_MS). Failures are
 * logged and never thrown: one broken release must not kill the sweep (taskbook §4).
 */
export async function reconcileRuntimes(deps: RuntimeDeps, mode: ReconcileMode): Promise<ReconcileSummary> {
	const summary = emptySummary();
	if (!hostsNodeRuntimes(deps.env)) {
		// docker mode (taskbook §2.7): rollback/offline are the API's nb_deployments action plus the
		// deployer's container switch. A worker-owned process restart here would fight the deployer for
		// the same app, so the pass is a full no-op: no spawn, no port allocation, no runtime_* write,
		// no release.runtime.* event. Nothing is emitted that could conflict with deployment.* events.
		summary.skipped = true;
		deps.log.info("runtime reconcile skipped: RUNTIME_MODE=docker", { mode });
		return summary;
	}
	let actions: ReconcileAction[];
	try {
		const tracked = deps.supervisor.list().map((entry) => ({
			releaseId: entry.releaseId,
			projectId: entry.projectId,
			status: entry.status,
		}));
		const rows = await loadReconcileReleases(
			deps,
			tracked.map((entry) => entry.releaseId),
		);
		actions = planRuntimeReconcile({ mode, releases: rows, tracked });
	} catch (error) {
		deps.log.warn("runtime reconcile planning failed", { mode, error: String(error) });
		summary.failed += 1;
		return summary;
	}
	summary.planned = actions.length;
	for (const action of actions) {
		try {
			await applyAction(deps, action);
			if (action.kind === "start") summary.started += 1;
			else if (action.kind === "stop") summary.stopped += 1;
			else if (action.kind === "restart") summary.restarted += 1;
			else summary.markedStopped += 1;
		} catch (error) {
			summary.failed += 1;
			deps.log.warn("runtime reconcile action failed", {
				mode,
				action: action.kind,
				releaseId: action.releaseId,
				error: String(error),
			});
		}
	}
	// Project the deployment rows for the transitions no process can report (B7): a project that no
	// longer serves the row's release, and static artifacts, which have no runtime to start or stop.
	try {
		const sync = await syncProcessDeployments({ db: deps.db, log: deps.log });
		if (sync.updated > 0) deps.log.info("process deployment rows synchronised", { mode, ...sync });
	} catch (error) {
		deps.log.warn("process deployment sync failed", { mode, error: String(error) });
	}
	if (actions.length > 0) deps.log.info("runtime reconcile", { mode, ...summary });
	return summary;
}
