// Cluster routing: turn a deployment's owning node into something this replica can actually dial.
//
// A container name is a DNS alias on ONE Docker runtime network. `nb_deployments.container_name`
// therefore only resolves on the node whose deployer created the container, and a control-plane
// replica sitting on its own network gets ENOTFOUND. nb_deploy_nodes is the bridge: the deployer
// heartbeats its routable api_url/deployer_url into it, so `node_id` -> URL turns an unreachable
// name into a reachable hop.
//
// Loop safety: a node's own api is configured with the SAME NB_NODE_ID its deployer registers, so
// resolveNodeRoute answers "local" there and it dials the container directly instead of forwarding
// again. A missing registry row is reported as `unknown` rather than silently treated as local —
// dialing a name that cannot resolve would only produce a confusing 502.
import type { FastifyReply, FastifyRequest } from "fastify";
import type { AppDeps } from "../deps.ts";
import type { DeployerClient } from "./deployer.ts";
import { ApiError } from "./errors.ts";
import { proxyHttpRequest } from "./proxy.ts";

export type NodeRoute =
	| { kind: "local" }
	| { kind: "remote"; nodeId: string; apiUrl: string; deployerUrl: string }
	| { kind: "unknown"; nodeId: string };

export async function resolveNodeRoute(deps: AppDeps, nodeId: string | null): Promise<NodeRoute> {
	if (nodeId === null || nodeId.length === 0 || nodeId === deps.config.nodeId) return { kind: "local" };
	const node = await deps.repos.deployNodes.findByNodeId(nodeId);
	if (node === undefined) return { kind: "unknown", nodeId };
	return { kind: "remote", nodeId, apiUrl: node.apiUrl, deployerUrl: node.deployerUrl };
}

export interface HttpEndpoint {
	host: string;
	port: number;
}

/** Split a plain-HTTP node URL into host/port for node:http.request. null when unusable. */
export function parseHttpEndpoint(raw: string): HttpEndpoint | null {
	let url: URL;
	try {
		url = new URL(raw);
	} catch {
		return null;
	}
	if (url.protocol !== "http:") return null;
	if (url.hostname.length === 0) return null;
	const port = url.port.length > 0 ? Number.parseInt(url.port, 10) : 80;
	if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
	return { host: url.hostname, port };
}

/**
 * The deployer client that can actually answer for a deployment. A deployer's internal API only
 * knows its own daemon's containers and 404s everything else, so in a cluster the admin resources /
 * logs / app-data read-throughs must be sent to the owning node's deployer_url.
 */
export async function deployerForDeployment(deps: AppDeps, nodeId: string | null): Promise<DeployerClient> {
	const route = await resolveNodeRoute(deps, nodeId);
	if (route.kind === "remote") return deps.deployer.forNode(route.deployerUrl);
	if (route.kind === "unknown") {
		throw ApiError.upstream(
			`deployment node ${route.nodeId} has no nb_deploy_nodes registration; cannot read its live state`,
			{ nodeId: route.nodeId },
		);
	}
	return deps.deployer;
}

/**
 * Forward a workspace read to the node whose disk holds the files, when this replica is not it.
 *
 * A workspace is a plain directory on one worker node (nb_projects.node_id). The api reads it in
 * three places — the file tree, the workspace branch of the data browser and the export ZIP — so a
 * control-plane replica that does not mount every node's disk cannot answer them. It forwards
 * verbatim instead: same method, same path, same query, same Authorization header, because the
 * receiving replica is a full api instance with the same routes and the same cluster-wide JWT secret,
 * and it re-runs assertProjectAccess itself. That replica's NB_NODE_ID equals the worker's beside it,
 * so resolveNodeRoute answers "local" there and the request is served from disk rather than bouncing
 * back — the same equality that makes /apps forwarding loop-free.
 *
 * Returns true when the upstream owns the response; the caller must then return without writing
 * anything (reply has been hijacked).
 */
export async function forwardWorkspaceRead(
	deps: AppDeps,
	request: FastifyRequest,
	reply: FastifyReply,
	nodeId: string | null,
): Promise<boolean> {
	const route = await resolveNodeRoute(deps, nodeId);
	if (route.kind === "local") return false;
	if (route.kind === "unknown") {
		throw new ApiError(
			503,
			"UPSTREAM",
			`project workspace lives on node ${route.nodeId}, which has no nb_deploy_nodes registration`,
			{ nodeId: route.nodeId },
			true,
		);
	}
	const endpoint = parseHttpEndpoint(route.apiUrl);
	if (endpoint === null) {
		throw new ApiError(503, "UPSTREAM", `node ${route.nodeId} published an unusable api_url: ${route.apiUrl}`, {
			nodeId: route.nodeId,
		});
	}
	reply.hijack();
	proxyHttpRequest(
		request.raw,
		reply.raw,
		endpoint,
		request.raw.url ?? "/",
		(error: Error) => {
			// proxyHttpRequest already answered 502 when it could; this is only the audit trail.
			request.log.error({ err: error, node: route.nodeId, url: route.apiUrl }, "workspace node unreachable");
		},
		null,
		{ preserveCredentials: true },
	);
	return true;
}
