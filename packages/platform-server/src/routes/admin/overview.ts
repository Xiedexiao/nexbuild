// GET /admin/overview — platform counters + current generation_concurrency + queue depths
// (BullMQ getJobCounts; extra `queues` field beyond the frozen OverviewDto, per taskbook).
// F7 adds runningRuntimes/failedRuntimes (nb_releases grouped by runtime_state); both are extras
// beyond the frozen OverviewDto (contract request L2-CR4).
// v3 adds deployments/driftedDeployments (frozen OverviewDto optional fields) for the 概览 部署卡.
import type { OverviewDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import type { QueueDepths } from "../../lib/queues.ts";

export interface AdminOverview extends OverviewDto {
	queues: QueueDepths;
	/** Node artifacts whose supervised runtime is healthy (`runtime_state=running`). */
	runningRuntimes: number;
	/** Node artifacts whose runtime failed its health check or crashed (`runtime_state=failed`). */
	failedRuntimes: number;
}

export function adminOverviewRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/overview", async (): Promise<AdminOverview> => {
			const settings = await deps.settingsStore.get();
			const [
				totalUsers,
				activeUsers,
				totalProjects,
				projectsByStatus,
				runningTurns,
				queuedTurns,
				activePreviews,
				totalReleases,
				runtimeStates,
				depths,
				totalDeployments,
				driftedDeployments,
			] = await Promise.all([
				deps.repos.users.countAll(),
				deps.repos.users.countActive(),
				deps.repos.projects.countAll(),
				deps.repos.projects.countByStatus(),
				deps.repos.turns.countByState("running"),
				deps.repos.turns.countByState("queued"),
				deps.repos.previews.countActive(),
				deps.repos.releases.countAll(),
				deps.repos.releases.countRuntimeStates(),
				deps.queues.depths(),
				// v3 部署卡: every managed deployment + those whose online intent is not observed.
				deps.repos.deployments.countAll(),
				deps.repos.deployments.countDrifted(),
			]);
			return {
				users: totalUsers,
				activeUsers,
				projects: totalProjects,
				projectsByStatus,
				runningTurns,
				queuedTurns,
				activePreviews,
				releases: totalReleases,
				publishedApps: projectsByStatus.published ?? 0,
				generationConcurrency: settings.generation_concurrency,
				queues: depths,
				runningRuntimes: runtimeStates.running ?? 0,
				failedRuntimes: runtimeStates.failed ?? 0,
				deployments: totalDeployments,
				driftedDeployments,
			};
		});
	};
}
