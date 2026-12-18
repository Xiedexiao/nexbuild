// /admin/deployments — 管理台"发布与运行" (§3): platform-wide deployment list with filters,
// single deployment, live Docker inventory + logs (read-through to platform-deployer, which is the
// only component with Engine access), the operation history and the admin action bypass.
//
//   GET  /admin/deployments?project_id=&desired_state=&observed_state=&health=&drift=&q=&limit=&offset=
//   GET  /admin/deployments/:id
//   GET  /admin/deployments/:id/resources          (deployer, live)
//   GET  /admin/deployments/:id/logs?tail=200      (deployer, live)
//   GET  /admin/deployments/:id/operations         (paginated)
//   POST /admin/deployments/:id/actions            (same payload as the user route)
import {
	type DataFilesDto,
	DEPLOYMENT_DESIRED_STATES,
	DEPLOYMENT_OBSERVED_STATES,
	type DeploymentLogsDto,
	type DeploymentOperationDto,
	type DeploymentResourcesDto,
	deploymentActionRequest,
} from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { deploymentDto, deploymentOperationDto } from "../../lib/dto.ts";
import { ApiError } from "../../lib/errors.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { deployerForDeployment } from "../../lib/nodes.ts";
import { parseIntQuery, parseUuidParam, parseUuidQuery, queryString } from "../../lib/query.ts";
import { usageDay } from "../../lib/usage-recorder.ts";
import type { DeploymentWithProject } from "../../repos/types.ts";
import { runDeploymentAction } from "../deployment.ts";
import { pageResult, parsePageParams } from "./pagination.ts";

const HEALTH_STATES: ReadonlySet<string> = new Set(["healthy", "unhealthy", "starting", "none"]);
const LOG_TAIL_DEFAULT = 200;
const LOG_TAIL_MAX = 2000;

function parseBooleanFlag(value: string | undefined, label: string): boolean | undefined {
	if (value === undefined || value.length === 0) return undefined;
	const normalized = value.trim().toLowerCase();
	if (normalized === "1" || normalized === "true" || normalized === "yes") return true;
	if (normalized === "0" || normalized === "false" || normalized === "no") return false;
	throw ApiError.validation(`invalid ${label}: ${value} (expected true/false)`);
}

export function adminDeploymentRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		async function loadDeploymentOr404(deploymentId: string): Promise<DeploymentWithProject> {
			const view = await deps.repos.deployments.findById(deploymentId);
			if (view === undefined) throw ApiError.notFound("deployment not found");
			return view;
		}

		/** Usage counters for one deployment's app (single-view DTOs). */
		async function usageFor(projectId: string) {
			const [summary] = await deps.repos.appUsage.summarize([projectId], usageDay());
			return summary;
		}

		app.get(
			"/deployments",
			async (request): Promise<{ items: ReturnType<typeof deploymentDto>[]; total: number }> => {
				const query = queryString(request);
				const { limit, offset } = parsePageParams(query);
				const projectId = parseUuidQuery(query.project_id, "project_id");
				const desiredState = query.desired_state;
				if (
					desiredState !== undefined &&
					desiredState.length > 0 &&
					!DEPLOYMENT_DESIRED_STATES.includes(desiredState as never)
				) {
					throw ApiError.validation(`invalid desired_state filter: ${desiredState}`);
				}
				const observedState = query.observed_state;
				if (
					observedState !== undefined &&
					observedState.length > 0 &&
					!DEPLOYMENT_OBSERVED_STATES.includes(observedState as never)
				) {
					throw ApiError.validation(`invalid observed_state filter: ${observedState}`);
				}
				const health = query.health;
				if (health !== undefined && health.length > 0 && !HEALTH_STATES.has(health)) {
					throw ApiError.validation(`invalid health filter: ${health}`);
				}
				const page = await deps.repos.deployments.list({
					projectId,
					// B6: project name/slug search, composable with every other filter.
					q: query.q !== undefined && query.q.trim().length > 0 ? query.q.trim() : undefined,
					desiredState: desiredState !== undefined && desiredState.length > 0 ? desiredState : undefined,
					observedState: observedState !== undefined && observedState.length > 0 ? observedState : undefined,
					health: health !== undefined && health.length > 0 ? health : undefined,
					drift: parseBooleanFlag(query.drift, "drift"),
					limit,
					offset,
				});
				// One aggregate query for the whole page: per-project 今日/累计请求 + 最近访问.
				const usage = new Map(
					(
						await deps.repos.appUsage.summarize(
							page.rows.map((row) => row.deployment.projectId),
							usageDay(),
						)
					).map((summary) => [summary.projectId, summary]),
				);
				return pageResult(
					page.rows.map((row) => deploymentDto(row, usage.get(row.deployment.projectId))),
					page.total,
				);
			},
		);

		app.get("/deployments/:id", async (request) => {
			const { id } = request.params as { id: string };
			const view = await loadDeploymentOr404(parseUuidParam(id, "deployment id"));
			return deploymentDto(view, await usageFor(view.deployment.projectId));
		});

		// Live Docker inventory (not the DB): the deployer is the only Engine client, so this is a
		// read-through and its payload is passed through verbatim.
		app.get("/deployments/:id/resources", async (request): Promise<DeploymentResourcesDto> => {
			const { id } = request.params as { id: string };
			const view = await loadDeploymentOr404(parseUuidParam(id, "deployment id"));
			return (await deployerForDeployment(deps, view.deployment.nodeId)).resources(view.deployment.id);
		});

		app.get("/deployments/:id/logs", async (request): Promise<DeploymentLogsDto> => {
			const { id } = request.params as { id: string };
			const view = await loadDeploymentOr404(parseUuidParam(id, "deployment id"));
			const query = queryString(request);
			const tail = parseIntQuery(query.tail, LOG_TAIL_DEFAULT, 1, LOG_TAIL_MAX);
			return (await deployerForDeployment(deps, view.deployment.nodeId)).logs(view.deployment.id, tail);
		});

		// Published app data volume listing (数据库 tab of the workbench, admin variant).
		app.get("/deployments/:id/data/files", async (request): Promise<DataFilesDto> => {
			const { id } = request.params as { id: string };
			const view = await loadDeploymentOr404(parseUuidParam(id, "deployment id"));
			return (await deployerForDeployment(deps, view.deployment.nodeId)).dataFiles(view.deployment.id);
		});

		app.get(
			"/deployments/:id/operations",
			async (request): Promise<{ items: DeploymentOperationDto[]; total: number }> => {
				const { id } = request.params as { id: string };
				const view = await loadDeploymentOr404(parseUuidParam(id, "deployment id"));
				const { limit, offset } = parsePageParams(queryString(request));
				const page = await deps.repos.deploymentOperations.listByDeploymentId(view.deployment.id, limit, offset);
				return pageResult(
					page.rows.map((row) => deploymentOperationDto(row, row.requestedByName)),
					page.total,
				);
			},
		);

		app.post(
			"/deployments/:id/actions",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const { id } = request.params as { id: string };
				const view = await loadDeploymentOr404(parseUuidParam(id, "deployment id"));
				const project = await deps.repos.projects.findById(view.deployment.projectId);
				if (project === undefined) throw ApiError.notFound("project not found");
				const body = parseWith(deploymentActionRequest, request.body ?? {});
				// Admin bypass: no ownership check (the admin console operates across tenants).
				const outcome = await runDeploymentAction(
					deps,
					view,
					project,
					{
						action: body.action,
						releaseId: body.releaseId,
						purgeVolume: body.purgeVolume,
						idempotencyKey: request.idempotency?.claim.key ?? null,
						actor,
						byAdmin: true,
					},
					request.log,
				);
				return reply.code(outcome.replayed ? 200 : 202).send(outcome.operation);
			},
		);
	};
}
