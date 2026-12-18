// Drizzle/pg repository: published-app usage counters (nb_app_usage_daily).
// The serving path buffers hits in memory (lib/usage-recorder.ts); this repo only sees periodic
// flush batches and read-side summaries, so every statement is an aggregate, never per-request.

import type { AppUsageDailyRow } from "@nexbuild/platform-shared/schema";
import { appUsageDaily } from "@nexbuild/platform-shared/schema";
import { inArray, sql } from "drizzle-orm";
import type { Db } from "../deps.ts";
import type { AppUsageRepo } from "./types.ts";

export function createPgAppUsage(db: Db): AppUsageRepo {
	return {
		async record(inputs): Promise<void> {
			if (inputs.length === 0) return;
			const values: AppUsageDailyRow[] = inputs.map((input) => ({
				projectId: input.projectId,
				day: input.day,
				requests: input.count,
				errorResponses: input.errors,
				latencySumMs: input.latencySumMs,
				lastRequestAt: input.lastRequestAt,
				updatedAt: new Date(),
			}));
			await db
				.insert(appUsageDaily)
				.values(values)
				// Requests/errors/latency are plain sums (each flush batch counts distinct hits);
				// last_request_at takes the greatest value — greatest() ignores NULLs, so a row starting
				// NULL advances fine.
				.onConflictDoUpdate({
					target: [appUsageDaily.projectId, appUsageDaily.day],
					set: {
						requests: sql`${appUsageDaily.requests} + excluded.requests`,
						errorResponses: sql`${appUsageDaily.errorResponses} + excluded.error_responses`,
						latencySumMs: sql`${appUsageDaily.latencySumMs} + excluded.latency_sum_ms`,
						lastRequestAt: sql`greatest(${appUsageDaily.lastRequestAt}, excluded.last_request_at)`,
						updatedAt: new Date(),
					},
				});
		},
		async summarize(projectIds, today) {
			if (projectIds.length === 0) return [];
			const rows = await db
				.select({
					projectId: appUsageDaily.projectId,
					requestsToday: sql<number>`coalesce(sum(case when ${appUsageDaily.day} = ${today} then ${appUsageDaily.requests} else 0 end), 0)::int`,
					requestsTotal: sql<number>`coalesce(sum(${appUsageDaily.requests}), 0)::int`,
					errorsToday: sql<number>`coalesce(sum(case when ${appUsageDaily.day} = ${today} then ${appUsageDaily.errorResponses} else 0 end), 0)::int`,
					errorsTotal: sql<number>`coalesce(sum(${appUsageDaily.errorResponses}), 0)::int`,
					latencySumMsToday: sql<number>`coalesce(sum(case when ${appUsageDaily.day} = ${today} then ${appUsageDaily.latencySumMs} else 0 end), 0)::bigint`,
					latencySumMsTotal: sql<number>`coalesce(sum(${appUsageDaily.latencySumMs}), 0)::bigint`,
					lastRequestAt: sql<Date | null>`max(${appUsageDaily.lastRequestAt})`,
				})
				.from(appUsageDaily)
				.where(inArray(appUsageDaily.projectId, projectIds))
				.groupBy(appUsageDaily.projectId);
			// pg may hand back max()/bigint sums as strings depending on the driver's type parsing;
			// normalize so the DTO layer always sees Date/number.
			return rows.map((row) => ({
				...row,
				errorsToday: Number(row.errorsToday),
				errorsTotal: Number(row.errorsTotal),
				latencySumMsToday: Number(row.latencySumMsToday),
				latencySumMsTotal: Number(row.latencySumMsTotal),
				lastRequestAt:
					row.lastRequestAt instanceof Date || row.lastRequestAt === null
						? row.lastRequestAt
						: new Date(row.lastRequestAt),
			}));
		},
	};
}
