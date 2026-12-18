// Node registry heartbeat (nb_deploy_nodes).
//
// One row per deployer node = one Docker daemon + the local disk holding that node's app data. The
// api reads this table to forward /apps and /preview to the node that owns a container, and to pick a
// target node when placing a new deployment — so a node that stops beating must become visible as
// stale instead of silently keeps receiving work.
//
// Two deliberate choices:
//   - The heartbeat runs on its OWN timer, not inside the reconcile loop: a second deployer instance
//     runs with NB_RECONCILE_ENABLED=0 and must still stay registered, or the scheduler would never
//     place anything on it.
//   - `status` is never written here. Staleness is DERIVED by readers from last_heartbeat_at, so the
//     column only ever holds "online" (default) or an operator-set "draining", and a deployer that
//     restarts cannot accidentally clear a drain.
import { deployNodes } from "@nexbuild/platform-shared/schema";
import type { Db } from "../lib/db.ts";

export interface NodeHeartbeatInput {
	nodeId: string;
	apiUrl: string;
	deployerUrl: string;
	capacity: number | null;
	activeDeployments: number;
}

/** Re-register this node (insert on first beat, refresh afterwards). Never throws on conflict. */
export async function upsertNodeHeartbeat(db: Db, input: NodeHeartbeatInput): Promise<void> {
	const now = new Date();
	const fields = {
		apiUrl: input.apiUrl,
		deployerUrl: input.deployerUrl,
		capacity: input.capacity,
		activeDeployments: input.activeDeployments,
		lastHeartbeatAt: now,
		updatedAt: now,
	};
	await db
		.insert(deployNodes)
		.values({ id: input.nodeId, ...fields })
		.onConflictDoUpdate({ target: deployNodes.id, set: fields });
}
