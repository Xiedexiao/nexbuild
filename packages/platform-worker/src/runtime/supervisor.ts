// Supervised release runtime (taskbook §2 F2/F7): one detached node process per active node
// artifact, health-gated before it is announced, restarted after a crash or a failed health check
// within a bounded budget, and stopped when the release is superseded/offline.
//
// The supervisor never touches Postgres: transitions are pushed through an injected RuntimeReporter
// (nb_releases.runtime_state/port/pid + release.runtime.* events) and ports come from an injected
// broker, so the whole state machine — including the restart budget — is unit-tested with fake
// spawn/probe/clock without spawning anything.
//
// State machine per release:
//   starting -> running                        spawn + health gate passed
//   starting -> failed -> starting -> ...      failure, retried while the budget allows
//   running -> failed -> starting -> running   crash self-heal (budget), else stays failed
//   any -> stopped                             explicit stop (offline / rollback / replaced)
import type { StartCommand } from "../backend/layout.ts";
import type { Logger } from "../lib/log.ts";
import { captureOutput, type ExitInfo, isProcessAlive, killGroup, onExit, spawnGroup } from "../lib/proc.ts";
import { type HealthProbeOptions, type HealthResult, probeHttpReady } from "./health.ts";

export type RuntimeStatus = "starting" | "running" | "failed" | "stopped";

/** Absolute facts needed to run one release artifact; built by runtime/processor.ts from DB+manifest. */
export interface RuntimeTarget {
	releaseId: string;
	projectId: string;
	slug: string;
	/** working directory of the app process (the artifact's server dir) */
	cwd: string;
	startCommand: StartCommand;
	/** base env (already sanitized); the supervisor adds PORT */
	env: Record<string, string>;
}

export interface RuntimeProcessHandle {
	pid: number | undefined;
	/** resolves when the process exits (never rejects) */
	exited: Promise<ExitInfo>;
	kill(signal: NodeJS.Signals): void;
	/** bounded combined stdout+stderr tail for failure messages */
	output(): string;
}

export type RuntimeSpawner = (input: {
	cwd: string;
	command: string;
	args: string[];
	env: Record<string, string>;
}) => RuntimeProcessHandle;

/** Side effects of a runtime transition: nb_releases row + events (production) or a recorder (tests). */
export interface RuntimeReporter {
	onStarting(target: RuntimeTarget, port: number): void | Promise<void>;
	onRunning(target: RuntimeTarget, port: number, pid: number | null): void | Promise<void>;
	onFailed(target: RuntimeTarget, error: string, restarting: boolean): void | Promise<void>;
	onStopped(target: RuntimeTarget, reason: string): void | Promise<void>;
}

/** Port source for runtime processes (release range), reserving ports until the child is gone. */
export interface RuntimePortBroker {
	allocate(): Promise<number>;
	release(port: number): void;
}

export interface RuntimeSupervisorOptions {
	spawn: RuntimeSpawner;
	report: RuntimeReporter;
	ports: RuntimePortBroker;
	log: Logger;
	probe?: (port: number, options?: HealthProbeOptions) => Promise<HealthResult>;
	probeOptions?: HealthProbeOptions;
	/** register a live process for graceful shutdown; returns an unregister function */
	register?: (releaseId: string, kill: (signal: NodeJS.Signals) => void) => () => void;
	/**
	 * True once the process is shutting down. Graceful shutdown kills runtime children through the
	 * registry (SIGKILL, deliberately not routed through stop()), so their exit would otherwise look
	 * like a crash: a spurious release.runtime.failed report, an observed_state='failed' row write,
	 * and even a self-heal respawn while the worker is on its way out. With this flag those exits are
	 * treated as an intentional stop (rows are left as they are, the next boot self-heals them).
	 */
	isShuttingDown?: () => boolean;
	/** self-heal restarts allowed inside restartWindowMs (taskbook §2: at most 2) */
	maxRestarts?: number;
	restartWindowMs?: number;
	stopGraceMs?: number;
	now?: () => number;
	sleep?: (ms: number) => Promise<void>;
}

export interface StartOutcome {
	ok: boolean;
	status: RuntimeStatus;
	port: number | null;
	error?: string;
	/** true when an already live/settling runtime was reused instead of starting a second process */
	reused?: boolean;
}

export interface RuntimeEntrySummary {
	releaseId: string;
	projectId: string;
	status: RuntimeStatus;
	port: number;
	pid: number | null;
}

interface Entry {
	target: RuntimeTarget;
	port: number;
	status: RuntimeStatus;
	stopping: boolean;
	handle: RuntimeProcessHandle | undefined;
	restartTimes: number[];
	unregister: (() => void) | undefined;
	lastError: string | null;
}

export const DEFAULT_MAX_RESTARTS = 2;
export const DEFAULT_RESTART_WINDOW_MS = 5 * 60_000;
const DEFAULT_STOP_GRACE_MS = 5_000;
const OUTPUT_TAIL_CHARS = 400;

function outputTail(handle: RuntimeProcessHandle | undefined): string {
	if (handle === undefined) return "";
	const text = handle.output().trim();
	if (text === "") return "";
	return `：${text.length > OUTPUT_TAIL_CHARS ? text.slice(-OUTPUT_TAIL_CHARS) : text}`;
}

export class ReleaseRuntimeSupervisor {
	private entries = new Map<string, Entry>();
	private options: RuntimeSupervisorOptions;

	constructor(options: RuntimeSupervisorOptions) {
		this.options = options;
	}

	/** Live process map; the reconcile planner consumes it as the "actual" state. */
	list(): RuntimeEntrySummary[] {
		return [...this.entries.values()].map((entry) => ({
			releaseId: entry.target.releaseId,
			projectId: entry.target.projectId,
			status: entry.status,
			port: entry.port,
			pid: entry.handle?.pid ?? null,
		}));
	}

	has(releaseId: string): boolean {
		return this.entries.has(releaseId);
	}

	status(releaseId: string): RuntimeStatus | undefined {
		return this.entries.get(releaseId)?.status;
	}

	port(releaseId: string): number | undefined {
		return this.entries.get(releaseId)?.port;
	}

	/** OS pid of the tracked process, or undefined when we do not own one for this release. */
	pid(releaseId: string): number | undefined {
		return this.entries.get(releaseId)?.handle?.pid;
	}

	/** true when the runtime is up and its process still exists (safe to reuse without a restart). */
	isHealthy(releaseId: string): boolean {
		const entry = this.entries.get(releaseId);
		if (entry === undefined || entry.status !== "running") return false;
		const pid = entry.handle?.pid;
		return pid === undefined || isProcessAlive(pid);
	}

	/** Start the runtime unless it is already running or starting (idempotent control path). */
	async ensure(target: RuntimeTarget, reason: string): Promise<StartOutcome> {
		const entry = this.entries.get(target.releaseId);
		if (entry !== undefined && (entry.status === "running" || entry.status === "starting")) {
			return { ok: true, status: entry.status, port: entry.port, reused: true };
		}
		return this.start(target, reason);
	}

	async start(target: RuntimeTarget, reason: string): Promise<StartOutcome> {
		const existing = this.entries.get(target.releaseId);
		if (existing !== undefined && (existing.status === "running" || existing.status === "starting")) {
			return { ok: true, status: existing.status, port: existing.port, reused: true };
		}
		if (existing !== undefined) this.discard(existing, "清理上一次失败的进程");
		let port: number;
		try {
			port = await this.options.ports.allocate();
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			this.options.log.error("runtime port allocation failed", { releaseId: target.releaseId, error: message });
			return { ok: false, status: "failed", port: null, error: message };
		}
		const entry: Entry = {
			target,
			port,
			status: "starting",
			stopping: false,
			handle: undefined,
			// Per-entry budget: an explicit start/restart (publish, admin action, boot reconcile)
			// hands the release a fresh budget, a crash loop inside one entry consumes it.
			restartTimes: [],
			unregister: undefined,
			lastError: null,
		};
		this.entries.set(target.releaseId, entry);
		this.options.log.info("runtime start requested", { releaseId: target.releaseId, port, reason });
		return this.attemptLoop(entry);
	}

	/**
	 * Explicit restart (admin release-action / rollback switch): stop whatever runs, then start
	 * fresh. A start already in flight is reused — duplicate deliveries of the same command must not
	 * double-spawn a process for one release.
	 */
	async restart(target: RuntimeTarget, reason: string): Promise<StartOutcome> {
		const entry = this.entries.get(target.releaseId);
		if (entry !== undefined && entry.status === "starting") {
			this.options.log.info("runtime restart skipped: a start is already in flight", {
				releaseId: target.releaseId,
				port: entry.port,
			});
			return { ok: true, status: "starting", port: entry.port, reused: true };
		}
		await this.stop(target.releaseId, reason);
		return this.start(target, reason);
	}

	/** Stop the runtime if we own it. Returns true when a process was torn down. */
	async stop(releaseId: string, reason: string): Promise<boolean> {
		const entry = this.entries.get(releaseId);
		if (entry === undefined) return false;
		entry.stopping = true;
		entry.status = "stopped";
		this.entries.delete(releaseId);
		const handle = entry.handle;
		if (handle !== undefined) {
			handle.kill("SIGTERM");
			const grace = this.sleep(this.graceMs());
			await Promise.race([handle.exited, grace]);
			handle.kill("SIGKILL");
		}
		entry.unregister?.();
		entry.unregister = undefined;
		this.options.ports.release(entry.port);
		await this.options.report.onStopped(entry.target, reason);
		this.options.log.info("runtime stopped", { releaseId, port: entry.port, reason });
		return true;
	}

	/** Stop every tracked runtime (worker shutdown; rows stay untouched so boot reconcile self-heals). */
	async stopAll(reason: string): Promise<void> {
		for (const releaseId of [...this.entries.keys()]) {
			await this.stop(releaseId, reason);
		}
	}

	private graceMs(): number {
		return this.options.stopGraceMs ?? DEFAULT_STOP_GRACE_MS;
	}

	private sleep(ms: number): Promise<void> {
		return this.options.sleep?.(ms) ?? new Promise((resolve) => setTimeout(resolve, ms));
	}

	/** Drop an entry without reporting: used before a fresh start (the start reports its own outcome). */
	private discard(entry: Entry, reason: string): void {
		entry.stopping = true;
		entry.handle?.kill("SIGKILL");
		entry.unregister?.();
		entry.unregister = undefined;
		if (this.entries.get(entry.target.releaseId) === entry) this.entries.delete(entry.target.releaseId);
		this.options.ports.release(entry.port);
		this.options.log.info("runtime discarded", { releaseId: entry.target.releaseId, port: entry.port, reason });
	}

	/** Spawn+probe until healthy or the self-heal budget is exhausted (taskbook §2: 2 restarts). */
	private async attemptLoop(entry: Entry): Promise<StartOutcome> {
		for (;;) {
			const outcome = await this.spawnAndProbe(entry);
			if (outcome.ok) return { ok: true, status: "running", port: entry.port };
			// An intentional stop (offline / superseded / restart) tears the entry down mid-attempt:
			// that is a cancellation, not a failure — never retry and never overwrite the row that
			// stop() just wrote with runtime_state=failed.
			if (outcome.cancelled) {
				this.options.log.info("runtime start cancelled", {
					releaseId: entry.target.releaseId,
					port: entry.port,
				});
				return { ok: false, status: "stopped", port: entry.port, error: outcome.error };
			}
			// Shutdown is not a failure either: never report it, never respawn while exiting.
			if (this.shuttingDown()) {
				this.discard(entry, "worker 正在退出，放弃启动");
				this.options.log.info("runtime start abandoned: shutting down", {
					releaseId: entry.target.releaseId,
					error: outcome.error,
				});
				return { ok: false, status: "stopped", port: entry.port, error: outcome.error };
			}
			entry.status = "failed";
			entry.lastError = outcome.error;
			const allowed = this.allowRestart(entry);
			await this.options.report.onFailed(entry.target, outcome.error, allowed);
			if (!allowed) {
				this.discard(entry, "自愈重启预算耗尽");
				this.options.log.error("runtime failed permanently", {
					releaseId: entry.target.releaseId,
					error: outcome.error,
				});
				return { ok: false, status: "failed", port: entry.port, error: outcome.error };
			}
			this.options.log.warn("runtime restarting", { releaseId: entry.target.releaseId, error: outcome.error });
		}
	}

	/** One spawn+health attempt. `cancelled` marks a teardown that raced this attempt. */
	private async spawnAndProbe(entry: Entry): Promise<{ ok: true } | { ok: false; error: string; cancelled: boolean }> {
		const { target } = entry;
		let handle: RuntimeProcessHandle;
		try {
			handle = this.options.spawn({
				cwd: target.cwd,
				command: target.startCommand.command,
				args: target.startCommand.args,
				env: { ...target.env, PORT: String(entry.port) },
			});
		} catch (error) {
			const detail = error instanceof Error ? error.message : String(error);
			return { ok: false, error: `后端进程启动失败（${target.startCommand.display}）：${detail}`, cancelled: false };
		}
		entry.handle = handle;
		entry.status = "starting";
		entry.unregister = this.options.register?.(target.releaseId, (signal) => handle.kill(signal));
		await this.options.report.onStarting(target, entry.port);

		const probe = this.options.probe ?? probeHttpReady;
		const exited = handle.exited.then(
			(info): HealthResult => ({
				ok: false,
				path: null,
				status: null,
				error: `进程提前退出（code=${info.code ?? "-"} signal=${info.signal ?? "-"}）`,
			}),
		);
		const health = await Promise.race([probe(entry.port, this.options.probeOptions), exited]);
		if (entry.stopping || this.entries.get(target.releaseId) !== entry) {
			return { ok: false, error: "启动已取消", cancelled: true };
		}
		if (!health.ok) {
			handle.kill("SIGKILL");
			const where = health.path === null ? "" : `（${health.path}）`;
			return {
				ok: false,
				error: `健康检查失败${where}：${health.error ?? "未就绪"}${outputTail(handle)}`,
				cancelled: false,
			};
		}
		entry.status = "running";
		entry.lastError = null;
		await this.options.report.onRunning(target, entry.port, handle.pid ?? null);
		void handle.exited.then((info) => {
			void this.onUnexpectedExit(entry, info);
		});
		this.options.log.info("runtime running", {
			releaseId: target.releaseId,
			port: entry.port,
			pid: handle.pid,
			healthPath: health.path,
		});
		return { ok: true };
	}

	/** True once graceful shutdown started: runtime child exits are then intentional, not crashes. */
	private shuttingDown(): boolean {
		return this.options.isShuttingDown?.() === true;
	}

	/** Consume one self-heal restart from the sliding window; false = budget exhausted. */
	private allowRestart(entry: Entry): boolean {
		const now = this.options.now?.() ?? Date.now();
		const window = this.options.restartWindowMs ?? DEFAULT_RESTART_WINDOW_MS;
		const max = this.options.maxRestarts ?? DEFAULT_MAX_RESTARTS;
		entry.restartTimes = entry.restartTimes.filter((at) => now - at < window);
		if (entry.restartTimes.length >= max) return false;
		entry.restartTimes.push(now);
		return true;
	}

	/** A process that was already running died: report, then self-heal within the budget. */
	private async onUnexpectedExit(entry: Entry, info: ExitInfo): Promise<void> {
		const releaseId = entry.target.releaseId;
		if (entry.stopping || this.entries.get(releaseId) !== entry) return;
		// A process that dies while starting is reported by attemptLoop's probe race instead.
		if (entry.status === "starting") return;
		// Graceful shutdown kills children through the registry (SIGKILL), which never reaches stop():
		// without this the exit would be reported as a runtime failure and self-healed while the worker
		// is exiting (spurious release.runtime.failed event + observed_state='failed' row). The rows are
		// left as they are on purpose: the next boot's reconcile rebuilds every active node release.
		if (this.shuttingDown()) {
			entry.status = "stopped";
			entry.unregister?.();
			entry.unregister = undefined;
			this.discard(entry, "worker 正在退出，停止计入崩溃");
			this.options.log.info("runtime exit during shutdown ignored", {
				releaseId,
				code: info.code ?? null,
				signal: info.signal ?? null,
			});
			return;
		}
		entry.status = "failed";
		entry.unregister?.();
		entry.unregister = undefined;
		const error = `运行时进程异常退出（code=${info.code ?? "-"} signal=${info.signal ?? "-"}）${outputTail(entry.handle)}`;
		entry.lastError = error;
		const allowed = this.allowRestart(entry);
		await this.options.report.onFailed(entry.target, error, allowed);
		if (!allowed) {
			this.discard(entry, "自愈重启预算耗尽");
			this.options.log.error("runtime crashed and gave up", { releaseId, error });
			return;
		}
		this.options.log.warn("runtime crashed; restarting", { releaseId, error });
		await this.attemptLoop(entry);
	}
}

/** Production spawner: detached process group so one kill tears down the whole tree. */
export function createRuntimeSpawner(): RuntimeSpawner {
	return (input) => {
		const child = spawnGroup(input.command, input.args, { cwd: input.cwd, env: input.env });
		const capture = captureOutput(child, 16 * 1024);
		return {
			pid: child.pid,
			exited: onExit(child),
			kill: (signal: NodeJS.Signals) => killGroup(child, signal),
			output: () => capture.combined(),
		};
	};
}
