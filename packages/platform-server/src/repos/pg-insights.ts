// Drizzle/pg repository: 运营洞察聚合（方向 A，只读）。
// 漏斗/趋势/Top 应用各一条聚合查询；daily 序列在 JS 侧按 UTC 日补零合并，
// 保证前端拿到连续无空洞的窗口（series[i] 与 daily[i] 对齐，末尾是今天）。
// 表约定：nb_app_usage_daily.day 是 UTC "YYYY-MM-DD" 文本；created_at/created 时间戳用
// to_char(... at time zone 'UTC') 归一到同口径，避免服务器时区影响分桶。

import { appUsageDaily, previews, projects, tokenUsage } from "@nexbuild/platform-shared/schema";
import { and, countDistinct, gte, isNotNull, ne, sql } from "drizzle-orm";
import type { Db } from "../deps.ts";
import type { InsightsAppTrend, InsightsDailyPoint, InsightsFunnel, InsightsOverview, InsightsRepo } from "./types.ts";

export const INSIGHTS_MIN_DAYS = 7;
export const INSIGHTS_MAX_DAYS = 90;
export const INSIGHTS_TOP_APPS = 8;

function dayOf(date: Date): string {
	return date.toISOString().slice(0, 10);
}

function daysBack(days: number): string[] {
	const today = new Date();
	const list: string[] = [];
	for (let i = days - 1; i >= 0; i--) {
		list.push(dayOf(new Date(today.getTime() - i * 86_400_000)));
	}
	return list;
}

export function createPgInsights(db: Db): InsightsRepo {
	return {
		async overview(days): Promise<InsightsOverview> {
			const windowDays = daysBack(days);
			const firstDay = windowDays[0];

			const [
				createdRows,
				previewedRows,
				publishedRows,
				visitedRows,
				projectRows,
				usageRows,
				tokenRows,
				topRows,
				seriesRows,
			] = await Promise.all([
				db.select({ value: sql<number>`count(*)::int` }).from(projects).where(ne(projects.status, "archived")),
				db.select({ value: countDistinct(previews.projectId) }).from(previews),
				db.select({ value: sql<number>`count(*)::int` }).from(projects).where(isNotNull(projects.activeReleaseId)),
				db.select({ value: countDistinct(appUsageDaily.projectId) }).from(appUsageDaily),
				db
					.select({ day: sql<string>`to_char(${projects.createdAt} at time zone 'UTC', 'YYYY-MM-DD')` })
					.from(projects)
					.where(and(ne(projects.status, "archived"), gte(projects.createdAt, new Date(`${firstDay}T00:00:00Z`)))),
				db
					.select({
						day: appUsageDaily.day,
						requests: sql<number>`coalesce(sum(${appUsageDaily.requests}), 0)::int`,
						errors: sql<number>`coalesce(sum(${appUsageDaily.errorResponses}), 0)::int`,
					})
					.from(appUsageDaily)
					.where(gte(appUsageDaily.day, firstDay))
					.groupBy(appUsageDaily.day),
				db
					.select({
						day: sql<string>`to_char(${tokenUsage.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`,
						input: sql<number>`coalesce(sum(${tokenUsage.inputTokens}), 0)::bigint`,
						output: sql<number>`coalesce(sum(${tokenUsage.outputTokens}), 0)::bigint`,
					})
					.from(tokenUsage)
					.where(gte(tokenUsage.createdAt, new Date(`${firstDay}T00:00:00Z`)))
					.groupBy(sql`to_char(${tokenUsage.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`),
				db
					.select({
						projectId: appUsageDaily.projectId,
						name: projects.name,
						window: sql<number>`coalesce(sum(case when ${appUsageDaily.day} >= ${firstDay} then ${appUsageDaily.requests} else 0 end), 0)::int`,
						total: sql<number>`coalesce(sum(${appUsageDaily.requests}), 0)::int`,
						errorsWindow: sql<number>`coalesce(sum(case when ${appUsageDaily.day} >= ${firstDay} then ${appUsageDaily.errorResponses} else 0 end), 0)::int`,
						latencySumWindow: sql<number>`coalesce(sum(case when ${appUsageDaily.day} >= ${firstDay} then ${appUsageDaily.latencySumMs} else 0 end), 0)::bigint`,
					})
					.from(appUsageDaily)
					.innerJoin(projects, sql`${projects.id} = ${appUsageDaily.projectId}`)
					.groupBy(appUsageDaily.projectId, projects.name)
					.orderBy(sql`3 desc, 4 desc`)
					.limit(INSIGHTS_TOP_APPS),
				db
					.select({
						projectId: appUsageDaily.projectId,
						day: appUsageDaily.day,
						requests: sql<number>`coalesce(sum(${appUsageDaily.requests}), 0)::int`,
					})
					.from(appUsageDaily)
					.where(gte(appUsageDaily.day, firstDay))
					.groupBy(appUsageDaily.projectId, appUsageDaily.day),
			]);

			const funnel: InsightsFunnel = {
				created: createdRows[0]?.value ?? 0,
				previewed: previewedRows[0]?.value ?? 0,
				published: publishedRows[0]?.value ?? 0,
				visited: visitedRows[0]?.value ?? 0,
			};

			// pg 的 bigint 聚合可能回传字符串；统一 Number 化后再填窗口。
			const daily = windowDays.map<InsightsDailyPoint>((day) => ({
				day,
				newProjects: 0,
				appRequests: 0,
				appErrors: 0,
				inputTokens: 0,
				outputTokens: 0,
			}));
			const dayIndex = new Map(windowDays.map((day, index) => [day, index]));
			for (const row of projectRows) {
				const index = dayIndex.get(row.day);
				if (index !== undefined) daily[index].newProjects += 1;
			}
			for (const row of usageRows) {
				const index = dayIndex.get(row.day);
				if (index !== undefined) {
					daily[index].appRequests = Number(row.requests);
					daily[index].appErrors = Number(row.errors);
				}
			}
			for (const row of tokenRows) {
				const index = dayIndex.get(row.day);
				if (index !== undefined) {
					daily[index].inputTokens = Number(row.input);
					daily[index].outputTokens = Number(row.output);
				}
			}

			// Top 应用按窗口访问量排序；series 与 daily 同窗口补零。
			const seriesByProject = new Map<string, Map<string, number>>();
			for (const row of seriesRows) {
				let perDay = seriesByProject.get(row.projectId);
				if (perDay === undefined) {
					perDay = new Map();
					seriesByProject.set(row.projectId, perDay);
				}
				perDay.set(row.day, Number(row.requests));
			}
			const topApps: InsightsAppTrend[] = topRows
				.filter((row) => Number(row.window) > 0)
				.map((row) => ({
					projectId: row.projectId,
					name: row.name,
					requestsWindow: Number(row.window),
					requestsTotal: Number(row.total),
					errorsWindow: Number(row.errorsWindow),
					// 平均成功响应耗时：latency 累计不含 5xx 命中，分母 = 窗口请求 − 窗口错误。
					avgLatencyMs:
						Number(row.window) > Number(row.errorsWindow)
							? Math.round(Number(row.latencySumWindow) / (Number(row.window) - Number(row.errorsWindow)))
							: null,
					series: windowDays.map((day) => seriesByProject.get(row.projectId)?.get(day) ?? 0),
				}));

			return { funnel, daily, topApps };
		},
	};
}
