// GET /admin/insights — 运营洞察与应用监控（方向 A + F）：漏斗（创建→首次预览→首次发布→上线被访问）
// + 每日趋势（新建项目/应用访问与 5xx 错误/token 消耗）+ 应用维度访问趋势 Top N + 监控告警。
// 告警服务端计算（无独立通知中心，管理台概览直接渲染）：运行时健康失败 / 部署漂移 /
// 应用 5xx 错误率超阈值（设置 app_error_rate_alert_percent，窗口 ≥ MIN_ALERT_REQUESTS 次才评估）。
// 纯展示聚合；窗口 days ∈ [7, 90]，默认 30。
import type { InsightsAlertDto, InsightsDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import { z } from "zod";
import type { AppDeps } from "../../deps.ts";
import { ApiError } from "../../lib/errors.ts";
import { INSIGHTS_MAX_DAYS, INSIGHTS_MIN_DAYS } from "../../repos/pg-insights.ts";

const insightsQuery = z.object({
	days: z.coerce.number().int().min(INSIGHTS_MIN_DAYS).max(INSIGHTS_MAX_DAYS).optional(),
});

/** 低流量样本不评估错误率告警（1/1=100% 之类的误报）。 */
const MIN_ALERT_REQUESTS = 20;

export function adminInsightsRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/insights", async (request): Promise<InsightsDto> => {
			const query = insightsQuery.safeParse(request.query ?? {});
			if (!query.success) {
				throw ApiError.validation(`days must be an integer between ${INSIGHTS_MIN_DAYS} and ${INSIGHTS_MAX_DAYS}`);
			}
			const days = query.data.days ?? 30;
			const [{ funnel, daily, topApps }, settings, runtimeStates, drifted] = await Promise.all([
				deps.repos.insights.overview(days),
				deps.settingsStore.get(),
				deps.repos.releases.countRuntimeStates(),
				deps.repos.deployments.countDrifted(),
			]);

			// 方向 F 告警：健康失败优先（critical），漂移次之，错误率按设置阈值（critical ≥2×阈值）。
			const alerts: InsightsAlertDto[] = [];
			const failedRuntimes = runtimeStates.failed ?? 0;
			if (failedRuntimes > 0) {
				alerts.push({
					level: "critical",
					kind: "failed_runtime",
					message: `${failedRuntimes} 个应用运行时健康检查失败或已崩溃，可在「发布管理」重启对应版本的运行时`,
				});
			}
			if (drifted > 0) {
				alerts.push({
					level: "warning",
					kind: "drifted_deployment",
					message: `${drifted} 个部署与期望状态不一致（协调器会自动修复），可在「发布与运行」查看`,
				});
			}
			const threshold = settings.app_error_rate_alert_percent;
			for (const app of topApps) {
				const rate = app.requestsWindow > 0 ? (app.errorsWindow / app.requestsWindow) * 100 : 0;
				if (app.requestsWindow >= MIN_ALERT_REQUESTS && rate >= threshold) {
					alerts.push({
						level: rate >= threshold * 2 ? "critical" : "warning",
						kind: "high_error_rate",
						message: `应用「${app.name}」近 ${days} 天 5xx 错误率 ${rate.toFixed(1)}%（${app.errorsWindow}/${app.requestsWindow}），超过阈值 ${threshold}%`,
						appProjectId: app.projectId,
					});
				}
			}

			return { days, funnel, daily, topApps, alerts };
		});
	};
}
