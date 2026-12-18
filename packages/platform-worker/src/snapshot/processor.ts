// QUEUE_SNAPSHOT consumer: replace the live workspace with a code snapshot's contents so the
// project can go back to an earlier round (preview/continue/publish from there).
//
// Safety, in order:
// 1. the per-project workspace lock is acquired FIRST. A live turn (queued/running/waiting_user)
//    holds that lock for its whole lifetime, so a restore can never rm/extract under a running
//    engine — the status check below is only a fast path for a readable error message.
// 2. an undo-point snapshot of the CURRENT tree is written before anything is deleted, and a
//    packing failure on a non-empty workspace aborts the job instead of destroying user work.
// 3. the lock value is the job's requestId, so the swap is attributable across redelivery; a
//    redelivered job converges (empty workspace -> no second undo point -> re-extract).
//
// Clustering: the queue is shared, so the job may land on a node that never ran the project.
// Both local-disk inputs are therefore pulled first when object storage is configured — the
// CURRENT tree (via the workspace relocation snapshot, so the undo point captures the real
// current state) and the TARGET snapshot tar (versioned relay object). After the swap the
// project's node_id and the relocation slot are rewritten to this node, because this node now
// holds the tree the api should forward workspace reads to and the next turn should resume from.
// With the store disabled (single host) every pull/refresh is a no-op and the flow is unchanged.
import { randomUUID } from "node:crypto";
import { mkdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { type SnapshotRestoreJob, WORKSPACE_LOCK_TTL_SECONDS, workspaceLockKey } from "@nexbuild/platform-shared";
import { codeSnapshots, conversations, projects } from "@nexbuild/platform-shared/schema";
import { desc, eq, sql } from "drizzle-orm";
import type { Redis } from "ioredis";
import { waitForPendingFinalizer } from "../engine/snapshot-finalizer.ts";
import {
	extractSnapshotLocal,
	fetchCodeSnapshotLocal,
	restoreWorkspace,
	snapshotWorkspace,
	snapshotWorkspaceLocal,
	uploadCodeSnapshot,
} from "../generation/workspace-sync.ts";
import type { Db } from "../lib/db.ts";
import type { WorkerEnv } from "../lib/env.ts";
import { type EventSink, findLatestConversationId } from "../lib/events.ts";
import type { Logger } from "../lib/log.ts";
import { acquireLock, releaseLock, renewLock } from "../lib/redis.ts";
import { existsPath, listDir, workspacePath } from "../lib/workspace.ts";

export interface SnapshotDeps {
	env: WorkerEnv;
	db: Db;
	redis: Redis;
	events: EventSink;
	log: Logger;
}

/** Conversation statuses that mean the engine may still own the workspace. */
const BUSY_CONVERSATION_STATES: readonly string[] = ["queued", "running", "waiting_user"];

export async function handleSnapshotRestoreJob(deps: SnapshotDeps, job: SnapshotRestoreJob): Promise<void> {
	const { snapshotId, projectId, requestId } = job;
	const [snapshot] = await deps.db.select().from(codeSnapshots).where(eq(codeSnapshots.id, snapshotId)).limit(1);
	if (snapshot === undefined) {
		deps.log.warn("snapshot row missing; dropping restore job", { snapshotId, projectId });
		return;
	}
	// The api validates ownership; a stale or misrouted job must never swap the wrong tree.
	// Fork seeds (F5) are the exception: the snapshot intentionally belongs to the SOURCE app
	// and the api checked the fork authorization before enqueueing.
	if (snapshot.projectId !== projectId && job.crossProjectSeed !== true) {
		deps.log.error("restore job snapshot/project mismatch; dropping", {
			snapshotId,
			projectId,
			snapshotProjectId: snapshot.projectId,
		});
		return;
	}

	const lockKey = workspaceLockKey(projectId);
	const lockValue = requestId ?? randomUUID();
	if (!(await acquireLock(deps.redis, lockKey, lockValue, WORKSPACE_LOCK_TTL_SECONDS))) {
		// Failing (rather than dropping) keeps the job visible in the admin queue: a turn running
		// at this moment ends soon and the user can retry the restore from the UI.
		throw new Error("workspace busy: a generation turn (or another restore) holds the workspace lock; retry later");
	}
	try {
		// Fast path for a readable refusal: the ACTIVE branch (newest non-archived, same ordering as
		// the api) still reports a busy status. While we hold the lock this can only be a stale
		// status (crashed turn) — refuse instead of guessing.
		const [conversation] = await deps.db
			.select()
			.from(conversations)
			.where(eq(conversations.projectId, projectId))
			.orderBy(
				desc(sql`(${conversations.archivedAt} IS NULL)`),
				desc(conversations.createdAt),
				desc(conversations.id),
			)
			.limit(1);
		if (conversation !== undefined && (BUSY_CONVERSATION_STATES as readonly string[]).includes(conversation.status)) {
			throw new Error(
				`a generation turn is active (status=${conversation.status}); stop it before restoring a snapshot`,
			);
		}

		// C1 race guard: a terminal turn registers a background finalizer (versioned tar chain)
		// synchronously BEFORE releasing the workspace lock, so the next lock holder sees it. Wait
		// here — before pulling the relocation snapshot, the undo pack or the rm/extract swap — so
		// this job can never pack the undo point or swap the tree while the previous turn's tar is
		// still being written, and (clustered) so its versioned relay object is fully uploaded
		// before this node fetches it. waitForPendingFinalizer never rejects and returns
		// immediately when no finalizer is registered.
		await waitForPendingFinalizer(projectId);

		const ws = workspacePath(deps.env.workspacesDir, projectId);
		// Fork seed is strictly fill-if-empty: a first turn that won the race may already have
		// fork-seeded (or written) the workspace, and a seed must never overwrite content.
		if (job.crossProjectSeed === true && (await listDir(ws)).length > 0) {
			await deps.db.update(projects).set({ seedSnapshotId: null }).where(eq(projects.id, projectId));
			deps.log.info("fork seed skipped: workspace already has content", { snapshotId, projectId });
			return;
		}
		// Cluster: pull the current tree when this node does not have it (no-op when the tree is
		// already local or the store is disabled), so the undo point below captures the real
		// current state instead of silently going away with the swap.
		await restoreWorkspace({
			store: deps.env.objectStore,
			config: deps.env.objectStoreConfig,
			workspaceDir: ws,
			projectId,
			log: deps.log,
		});
		const wsEntries = await listDir(ws);

		// Undo point: keep the tree we are about to destroy as its own version.
		const [maxRow] = await deps.db
			.select({ turnIndex: codeSnapshots.turnIndex })
			.from(codeSnapshots)
			.where(eq(codeSnapshots.projectId, projectId))
			.orderBy(desc(codeSnapshots.turnIndex))
			.limit(1);
		const undoIndex = (maxRow?.turnIndex ?? 0) + 1;
		const undo =
			wsEntries.length > 0
				? await snapshotWorkspaceLocal({
						snapshotsDir: deps.env.snapshotsDir,
						workspaceDir: ws,
						projectId,
						turnId: null,
						turnIndex: undoIndex,
						log: deps.log,
					})
				: { key: null, bytes: 0 };
		if (wsEntries.length > 0 && undo.key === null) {
			// snapshotWorkspaceLocal swallows pack failures by design (a turn may lose a version);
			// here the pack is the ONLY copy of the current tree, so a failure must stop the swap.
			throw new Error("failed to create the undo-point snapshot; the workspace was left untouched, retry");
		}
		if (undo.key !== null) {
			await deps.db.insert(codeSnapshots).values({
				id: randomUUID(),
				projectId,
				turnId: null,
				turnIndex: undoIndex,
				storageKey: undo.key,
				bytes: undo.bytes,
				label: `恢复前自动保存（目标：第 ${snapshot.turnIndex} 轮）`,
			});
			// The undo version is a first-class snapshot: relay it like the turn-runner does, so it
			// can be previewed or restored again from any node.
			if (deps.env.workspaceSnapshotEnabled) {
				await uploadCodeSnapshot({
					store: deps.env.objectStore,
					config: deps.env.objectStoreConfig,
					snapshotsDir: deps.env.snapshotsDir,
					storageKey: undo.key,
					log: deps.log,
				});
			}
		}
		// The undo pack may have burned most of the 900s lock TTL; renew before the rm/extract pair
		// so the swap is never covered by an expired lock.
		await renewLock(deps.redis, lockKey, lockValue, WORKSPACE_LOCK_TTL_SECONDS).catch(() => {});

		// Cluster: the tar was packed by whichever node ran that turn (or wrote its undo point);
		// on a reschedule it may not be local yet. A restore that cannot see its archive must fail
		// loudly — extracting "nothing" would look like a success to the user.
		const tarFile = join(deps.env.snapshotsDir, snapshot.storageKey);
		if (!(await existsPath(tarFile))) {
			await fetchCodeSnapshotLocal({
				store: deps.env.objectStore,
				config: deps.env.objectStoreConfig,
				snapshotsDir: deps.env.snapshotsDir,
				storageKey: snapshot.storageKey,
				log: deps.log,
			});
			if (!(await existsPath(tarFile))) {
				throw new Error(
					"the snapshot archive is not on this node and object storage is not configured or unavailable; the restore cannot complete here",
				);
			}
		}

		// Runtime data survives a version restore (2026-10): snapshots are source-only (backend/data
		// left WORKSPACE_SNAPSHOT_EXCLUDES), and a bare rm would wipe the app's live SQLite DB — the
		// exact "preview worked, restored, data gone" complaint. Park it beside the tree, swap, then
		// move it back (an old snapshot that still carries its own backend/data loses to live data).
		const runtimeDataDir = join(ws, "backend", "data");
		const parkedDataDir = `${ws}.backend-data-park`;
		const hadRuntimeData = await existsPath(runtimeDataDir);
		if (hadRuntimeData) {
			await rm(parkedDataDir, { recursive: true, force: true });
			await rename(runtimeDataDir, parkedDataDir).catch(async (renameError: unknown) => {
				deps.log.warn("runtime data park failed; restore will roll app data back", {
					error: String(renameError),
				});
			});
		}
		await rm(ws, { recursive: true, force: true });
		await extractSnapshotLocal(deps.env.snapshotsDir, snapshot.storageKey, ws);
		if (hadRuntimeData && (await existsPath(parkedDataDir))) {
			await rm(runtimeDataDir, { recursive: true, force: true });
			await mkdir(dirname(runtimeDataDir), { recursive: true });
			await rename(parkedDataDir, runtimeDataDir).catch((renameError: unknown) => {
				deps.log.warn("runtime data restore-back failed", { error: String(renameError) });
			});
		}
		deps.log.info("workspace restored from code snapshot", {
			snapshotId,
			projectId,
			turnIndex: snapshot.turnIndex,
		});
		// Seed done: clear the pending flag so the turn-side fallback knows the workspace is ready.
		if (job.crossProjectSeed === true) {
			await deps.db.update(projects).set({ seedSnapshotId: null }).where(eq(projects.id, projectId));
		}

		// The tree now lives on THIS node: point workspace-read forwarding here (the api forwards
		// /files, /data and /export by node_id) and refresh the relocation slot so a follow-up turn
		// on ANY node resumes from the restored state instead of the pre-restore one.
		await deps.db
			.update(projects)
			.set({ nodeId: deps.env.nodeId })
			.where(eq(projects.id, projectId))
			.catch((dbError: unknown) => {
				deps.log.warn("node affinity update after restore failed", { error: String(dbError) });
			});
		if (deps.env.workspaceSnapshotEnabled) {
			await snapshotWorkspace({
				store: deps.env.objectStore,
				config: deps.env.objectStoreConfig,
				workspaceDir: ws,
				projectId,
				log: deps.log,
			});
		}

		// Same "active branch" resolution the api uses, so the event lands on the stream clients
		// are actually subscribed to (a project may carry archived branches).
		const conversationId = await findLatestConversationId(deps.db, projectId);
		if (conversationId !== null) {
			await deps.events.appendEvent({
				conversationId,
				type: "workspace.restored",
				payload: { snapshotId: snapshot.id, turnIndex: snapshot.turnIndex, label: snapshot.label },
			});
		}
	} finally {
		await releaseLock(deps.redis, lockKey, lockValue).catch(() => {});
	}
}
