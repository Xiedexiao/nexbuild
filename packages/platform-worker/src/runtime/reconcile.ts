// Runtime reconcile planner (taskbook §4): the nb_releases row is the desired state, the
// supervisor's live entry map is the actual state, and this module is the pure diff between them.
//
// It is deliberately IO-free so every transition is unit-tested: boot self-heal (worker restart),
// rollback switch (active release changed), offline stop, crash give-up (runtime_state=failed is
// never auto-restarted), the explicit restart marker, and stale rows that still claim a live runtime.

export type ReconcileMode = "boot" | "periodic";

export interface RuntimeReconcileRelease {
	releaseId: string;
	projectId: string;
	slug: string;
	/** nb_releases.state */
	state: string;
	/** nb_releases.runtime_state */
	runtimeState: string | null;
	runtimePort: number | null;
	/** nb_projects.active_release_id of the owning project */
	projectActiveReleaseId: string | null;
}

export interface TrackedRuntimeSnapshot {
	releaseId: string;
	projectId: string;
	status: "starting" | "running" | "failed" | "stopped";
}

export type ReconcileReason =
	| "boot-self-heal"
	| "missing-runtime"
	| "restart-requested"
	| "not-active"
	| "offline"
	| "superseded"
	| "runtime-not-running";

export type ReconcileAction =
	| { kind: "start"; releaseId: string; projectId: string; reason: ReconcileReason }
	| { kind: "restart"; releaseId: string; projectId: string; reason: ReconcileReason }
	| { kind: "stop"; releaseId: string; projectId: string; reason: ReconcileReason }
	| { kind: "mark-stopped"; releaseId: string; projectId: string; reason: ReconcileReason };

/** runtime_state values that mean "a process is supposed to be alive right now". */
export const RUNTIME_LIVE_STATES: readonly string[] = ["starting", "running"];

/**
 * Why this release must NOT be running, or null when it must be running. A release serves traffic
 * only while it is the project's active release with state=active; runtime_state=stopped is NOT a
 * block (it is stale after a demotion, and a rollback must bring the runtime back), while
 * runtime_state=failed blocks auto-start so a crash-looping app cannot be restarted forever.
 */
export function runtimeBlockReason(release: RuntimeReconcileRelease): ReconcileReason | null {
	// state first: "offline"/"superseded" are the exact reasons a release stopped serving, which is
	// what the operator sees in the timeline.
	if (release.state === "offline") return "offline";
	if (release.state === "superseded") return "superseded";
	if (release.state !== "active") return "not-active";
	if (release.projectActiveReleaseId !== release.releaseId) return "not-active";
	if (release.runtimeState === "failed") return "runtime-not-running";
	return null;
}

/** true when the DB row claims a live runtime but the release must not be serving. */
function claimsLiveRuntime(release: RuntimeReconcileRelease): boolean {
	return release.runtimeState !== null && RUNTIME_LIVE_STATES.includes(release.runtimeState);
}

/**
 * Diff desired (DB) against actual (supervisor) state.
 *
 * - tracked runtime for a release that must not run            -> stop
 * - tracked healthy runtime + admin restart marker (starting)  -> restart  [periodic only]
 * - release that must run but has no tracked runtime          -> start (boot-self-heal at boot)
 * - stale row claiming a live runtime with no tracked process  -> mark-stopped (orphan cleanup)
 *
 * A tracked entry that is still "starting" is never restarted: its own start loop is in flight and
 * the DB row legitimately reads "starting" until the health gate passes.
 */
export function planRuntimeReconcile(input: {
	mode: ReconcileMode;
	releases: readonly RuntimeReconcileRelease[];
	tracked: readonly TrackedRuntimeSnapshot[];
}): ReconcileAction[] {
	const actions: ReconcileAction[] = [];
	const trackedById = new Map(input.tracked.map((entry) => [entry.releaseId, entry]));

	for (const entry of input.tracked) {
		const release = input.releases.find((candidate) => candidate.releaseId === entry.releaseId);
		const blocked = release === undefined ? "not-active" : runtimeBlockReason(release);
		// "runtime-not-running" on a *serving* release only means "do not auto-start" (crash budget
		// exhausted or a restart in flight): the supervisor owns that process, never the sweep.
		if (blocked === "runtime-not-running") continue;
		if (blocked !== null) {
			actions.push({ kind: "stop", releaseId: entry.releaseId, projectId: entry.projectId, reason: blocked });
			continue;
		}
		if (release === undefined) continue;
		// Explicit restart marker: an operator (or the api) wrote runtime_state=starting onto a live
		// runtime. The worker itself never leaves a healthy runtime in "starting" for long, so this
		// is unambiguous; a tracked "starting" entry is a normal start in flight and is left alone.
		if (input.mode === "periodic" && entry.status === "running" && release.runtimeState === "starting") {
			actions.push({
				kind: "restart",
				releaseId: entry.releaseId,
				projectId: entry.projectId,
				reason: "restart-requested",
			});
		}
	}

	for (const release of input.releases) {
		const blocked = runtimeBlockReason(release);
		const tracked = trackedById.get(release.releaseId);
		if (blocked !== null) {
			if (tracked === undefined && claimsLiveRuntime(release)) {
				actions.push({
					kind: "mark-stopped",
					releaseId: release.releaseId,
					projectId: release.projectId,
					reason: blocked,
				});
			}
			continue;
		}
		// A tracked entry that is not actually live (failed/stopped) is treated as absent so the
		// release can be self-healed; starting/running entries are owned by their own start loop.
		if (tracked !== undefined && tracked.status !== "failed" && tracked.status !== "stopped") continue;
		// runtime_state=failed is never resurrected automatically (budget exhausted / explicit stop);
		// only a live-ish row without a process is self-healed, which also covers runtime_state=stopped
		// on a serving release (rollback to a previously demoted artifact).
		if (tracked === undefined && !claimsLiveRuntime(release) && release.runtimeState !== "stopped") continue;
		actions.push({
			kind: "start",
			releaseId: release.releaseId,
			projectId: release.projectId,
			reason: input.mode === "boot" ? "boot-self-heal" : "missing-runtime",
		});
	}

	return actions;
}

/** Human-readable reason for logs and release.runtime.stopped payloads. */
export function reconcileReasonText(reason: ReconcileReason): string {
	switch (reason) {
		case "boot-self-heal":
			return "worker 重启后自愈恢复运行时";
		case "missing-runtime":
			return "运行时进程缺失，自动恢复";
		case "restart-requested":
			return "收到运行时重启请求";
		case "offline":
			return "发布已离线，停止运行时";
		case "superseded":
			return "发布已被新版本取代，停止运行时";
		case "runtime-not-running":
			return "运行时未处于运行状态";
		default:
			return "不再是当前发布版本，停止运行时";
	}
}
