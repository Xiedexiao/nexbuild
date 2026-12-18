// Per-project serialization for the post-turn snapshot chain.
//
// The turn-runner releases the turn lease and the workspace lock BEFORE packing the terminal
// snapshots, so a follow-up turn can start immediately instead of waiting out the tar. That opens
// one race this module closes: the snapshot chain reads the workspace tree while the next turn is
// allowed to write it again. Every project therefore has at most one in-flight finalizer here, the
// turn-runner awaits it (waitForPendingFinalizer) before its first workspace write, and a new
// finalizer queued behind one already running keeps the same ordering. In-process only, which is
// enough: two nodes never pack the same tree, because each finalizer reads its own node's local
// workspace directory and the workspace lock guaranteed the turn that spawned it was the sole
// writer of that tree.

const pendingFinalizers = new Map<string, Promise<void>>();

/**
 * Run `job` for the project once every finalizer still in flight for it has settled (success or
 * failure). The returned promise settles with `job`: resolve on success, reject when it threw —
 * the caller decides what a failure means (the turn-runner's job logs its own errors and must
 * never rewrite the committed turn outcome). The map entry is removed once the chain settles.
 */
export function runSnapshotFinalizer(projectId: string, job: () => Promise<void>): Promise<void> {
	const previous = pendingFinalizers.get(projectId);
	if (previous !== undefined) void previous.catch(() => {});
	const run = previous === undefined ? job() : previous.then(job, job);
	const chained = run.finally(() => {
		if (pendingFinalizers.get(projectId) === chained) pendingFinalizers.delete(projectId);
	});
	pendingFinalizers.set(projectId, chained);
	// Defensive: when the caller drops the returned promise a rejection must never surface as an
	// unhandled one; whoever needs the outcome re-attaches through waitForPendingFinalizer.
	chained.catch(() => {});
	return chained;
}

/**
 * Resolve once every finalizer currently in flight for the project has settled; with none, this is
 * immediate. Never rejects: a failed finalizer must not fail the turn that is only waiting for the
 * tree to become writable again.
 */
export async function waitForPendingFinalizer(projectId: string): Promise<void> {
	const pending = pendingFinalizers.get(projectId);
	if (pending === undefined) return;
	await pending.catch(() => {});
}
