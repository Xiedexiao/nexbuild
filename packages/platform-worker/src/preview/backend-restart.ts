// Preview backend hot-restart coordination (2026-09 fix item 1). The preview backend runs
// `tsx server.ts` with no watcher, so backend code rewritten by an agent turn keeps serving the
// OLD build while the browser (vite HMR + auto-refreshed iframe) already calls the NEW routes —
// the "后端不可达" 404/502 window. The event source is the turn-runner itself (the same place
// agent.file.changed is emitted): backend/ tool writes funnel into onBackendFileChanged, and a
// settled turn funnels into onTurnSettled as a debounce-miss safety net. Both funnels debounce /
// merge into one restartPreviewBackend call, which keeps the stop/retire/reap race guards.
//
// Scheduling is per project (one live preview per project by contract). All triggers are
// non-blocking by design: the turn-runner's lock-release path must never wait on a restart.
import type { PreviewDeps, PreviewManager, TrackedPreview } from "./processor.ts";

export interface BackendRestartHooks {
	/** A backend/ file landed during a turn: restart the preview backend after a quiet period. */
	onBackendFileChanged(projectId: string): void;
	/** A turn reached its terminal state: force one restart as a debounce-miss safety net. */
	onTurnSettled(projectId: string): void;
}

export interface BackendRestartCoordinatorDeps {
	preview: PreviewDeps;
	manager: PreviewManager;
	/** restartPreviewBackend; injectable so tests can spy without module mocks. */
	restart: (deps: PreviewDeps, manager: PreviewManager, entry: TrackedPreview, reason: string) => Promise<boolean>;
}

/** Silence window before a burst of backend writes triggers one restart (iframe refresh uses 1.2s). */
export const FILE_CHANGE_DEBOUNCE_MS = 2_000;
/** A settled turn must not re-restart right after a debounce restart that already covered it. */
export const TURN_END_COOLDOWN_MS = 5_000;
/** Ignore file-change pings right after a restart attempt (the turn-end trigger owns recovery). */
export const RESTART_COOLDOWN_MS = 3_000;

export function createBackendRestartCoordinator(deps: BackendRestartCoordinatorDeps): BackendRestartHooks {
	/** projectId → pending timer (debounce/merge per project). */
	const timers = new Map<string, NodeJS.Timeout>();
	/** previewId → last restart attempt (success or failure); backs both cooldowns. */
	const lastAttemptAt = new Map<string, number>();

	const findByProject = (projectId: string): TrackedPreview | undefined => {
		for (const id of deps.manager.ids()) {
			const entry = deps.manager.get(id);
			if (entry !== undefined && entry.projectId === projectId && !entry.stopping) return entry;
		}
		return undefined;
	};

	const runRestart = (entry: TrackedPreview, reason: string): void => {
		lastAttemptAt.set(entry.previewId, Date.now());
		void deps.restart(deps.preview, deps.manager, entry, reason).catch((error: unknown) =>
			deps.preview.log.warn("preview backend restart crashed", {
				previewId: entry.previewId,
				reason,
				error: String(error),
			}),
		);
	};

	const schedule = (projectId: string, delayMs: number, reason: string): void => {
		const pending = timers.get(projectId);
		if (pending !== undefined) clearTimeout(pending); // burst of writes → keep pushing the deadline
		const entry = findByProject(projectId);
		if (entry === undefined) {
			timers.delete(projectId); // no live preview for this project: nothing to restart
			return;
		}
		// A restart attempt in the recent past already covered fresher code than this ping (e.g.
		// the turn-end trigger fired moments ago); without the cooldown every trailing
		// agent.file.changed event would re-restart a just-restarted backend.
		const last = lastAttemptAt.get(entry.previewId);
		if (last !== undefined && Date.now() - last < RESTART_COOLDOWN_MS) return;
		timers.set(
			projectId,
			setTimeout(() => {
				timers.delete(projectId);
				// Re-resolve at fire time: the preview may have been stopped/switched meanwhile;
				// restartPreviewBackend re-checks the row anyway (race guard in depth).
				const current = findByProject(projectId);
				if (current !== undefined && current.previewId === entry.previewId) runRestart(current, reason);
			}, delayMs),
		);
	};

	return {
		onBackendFileChanged: (projectId) => schedule(projectId, FILE_CHANGE_DEBOUNCE_MS, "backend files changed"),
		onTurnSettled: (projectId) => {
			const entry = findByProject(projectId);
			if (entry === undefined) return;
			// The turn's own debounce restart (if it fired late in the turn) already serves the
			// newest code; a second restart seconds later buys nothing.
			const last = lastAttemptAt.get(entry.previewId);
			if (last !== undefined && Date.now() - last < TURN_END_COOLDOWN_MS) return;
			// Drop any pending file-change debounce: the turn-end restart supersedes it.
			const pending = timers.get(projectId);
			if (pending !== undefined) {
				clearTimeout(pending);
				timers.delete(projectId);
			}
			// Fire-and-forget by contract: returns immediately, never blocks the lock-release path.
			runRestart(entry, "turn settled");
		},
	};
}
