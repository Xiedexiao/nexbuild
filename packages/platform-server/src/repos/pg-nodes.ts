// Deploy node registry (nb_deploy_nodes). Rows are written by each node's deployer heartbeat; the
// api reads them to route traffic to the node that actually owns a container.
//
// Why this table is the linchpin of multi-node serving: a container name is a DNS alias on ONE
// Docker runtime network, so `nb-app-{slug}-r{seq}:3000` only resolves on the node whose deployer
// created it. A control-plane replica attached to its own network cannot dial it. The registry turns
// "which daemon runs this container" (nb_deployments.node_id, claimed atomically by the deployer)
// into "which URL reaches that node" (api_url / deployer_url), which is routable across hosts.
import { deployNodes } from "@nexbuild/platform-shared/schema";
import { desc, eq } from "drizzle-orm";
import type { Db } from "../deps.ts";
import type { DeployNodeRow, DeployNodesRepo } from "./types.ts";

export function createPgDeployNodes(db: Db): DeployNodesRepo {
	return {
		async findByNodeId(nodeId): Promise<DeployNodeRow | undefined> {
			const [row] = await db.select().from(deployNodes).where(eq(deployNodes.id, nodeId)).limit(1);
			return row;
		},
		async list(): Promise<DeployNodeRow[]> {
			return db.select().from(deployNodes).orderBy(desc(deployNodes.lastHeartbeatAt));
		},
	};
}
