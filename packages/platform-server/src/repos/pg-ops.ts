// Drizzle/pg repositories: settings kv, audit trail (with actor join), token-usage aggregates.
import type { TokenUsageSummaryDto } from "@nexbuild/platform-shared";
import {
	audits,
	conversations,
	projects,
	settings as settingsTable,
	tokenUsage,
	turns,
	users,
} from "@nexbuild/platform-shared/schema";
import type { SQL } from "drizzle-orm";
import { and, desc, eq, gte, lte, sql } from "drizzle-orm";
import type { Db } from "../deps.ts";
import { uuidv7 } from "../lib/ids.ts";
import type { AuditsRepo, SettingsRepo, TokenUsageQuery, TokenUsageRepo } from "./types.ts";

export function createPgSettings(db: Db): SettingsRepo {
	return {
		async readAll() {
			return db.select().from(settingsTable);
		},
		async upsertMany(entries) {
			for (const entry of entries) {
				const now = new Date();
				await db
					.insert(settingsTable)
					.values({ key: entry.key, value: entry.value, updatedBy: entry.updatedBy, updatedAt: now })
					.onConflictDoUpdate({
						target: settingsTable.key,
						set: { value: entry.value, updatedBy: entry.updatedBy, updatedAt: now },
					});
			}
		},
	};
}

export function createPgAudits(db: Db): AuditsRepo {
	return {
		async insert(entry) {
			await db.insert(audits).values({
				id: uuidv7(),
				actorId: entry.actorId,
				action: entry.action,
				resourceType: entry.resourceType ?? null,
				resourceId: entry.resourceId ?? null,
				payload: entry.payload ?? {},
				createdAt: new Date(),
			});
		},
		async list(filter) {
			const conditions: SQL[] = [];
			if (filter.actorId !== undefined) conditions.push(eq(audits.actorId, filter.actorId));
			if (filter.action !== undefined) conditions.push(eq(audits.action, filter.action));
			if (filter.resourceType !== undefined) conditions.push(eq(audits.resourceType, filter.resourceType));
			const where = conditions.length > 0 ? and(...conditions) : undefined;
			const [rows, totalRow] = await Promise.all([
				db
					.select({ audit: audits, actorName: users.username })
					.from(audits)
					.leftJoin(users, eq(audits.actorId, users.id))
					.where(where)
					.orderBy(desc(audits.createdAt))
					.limit(filter.limit)
					.offset(filter.offset),
				db.select({ value: sql<number>`count(*)::int` }).from(audits).where(where),
			]);
			return {
				rows: rows.map((row) => ({ ...row.audit, actorName: row.actorName })),
				total: totalRow[0]?.value ?? 0,
			};
		},
	};
}

export function createPgTokenUsage(db: Db): TokenUsageRepo {
	return {
		async summary(query: TokenUsageQuery): Promise<TokenUsageSummaryDto> {
			const conditions: SQL[] = [];
			if (query.from !== undefined) conditions.push(gte(tokenUsage.createdAt, query.from));
			if (query.to !== undefined) conditions.push(lte(tokenUsage.createdAt, query.to));
			if (query.userId !== undefined) conditions.push(eq(tokenUsage.userId, query.userId));
			const where = conditions.length > 0 ? and(...conditions) : undefined;

			const modelIdExpr = sql<string>`coalesce(${tokenUsage.modelRef}->>'modelId', 'unknown')`;
			const displayNameExpr = sql<string>`coalesce(${tokenUsage.modelRef}->>'displayName', ${tokenUsage.modelRef}->>'modelId', 'unknown')`;
			const usernameExpr = sql<string>`coalesce(${users.username}, 'unknown')`;
			const dayExpr = sql<string>`to_char(${tokenUsage.createdAt} at time zone 'UTC', 'YYYY-MM-DD')`;
			const sumInput = sql<number>`coalesce(sum(${tokenUsage.inputTokens}), 0)::bigint`;
			const sumOutput = sql<number>`coalesce(sum(${tokenUsage.outputTokens}), 0)::bigint`;
			const sumCacheRead = sql<number>`coalesce(sum(${tokenUsage.cacheReadTokens}), 0)::bigint`;
			const sumCacheWrite = sql<number>`coalesce(sum(${tokenUsage.cacheWriteTokens}), 0)::bigint`;
			const countTurns = sql<number>`count(distinct ${tokenUsage.turnId})::int`;

			const [totalsRows, byModelRows, byUserRows, byProjectRows, byDayRows] = await Promise.all([
				db
					.select({
						inputTokens: sumInput,
						outputTokens: sumOutput,
						cacheReadTokens: sumCacheRead,
						cacheWriteTokens: sumCacheWrite,
					})
					.from(tokenUsage)
					.where(where),
				db
					.select({
						modelId: modelIdExpr,
						displayName: displayNameExpr,
						inputTokens: sumInput,
						outputTokens: sumOutput,
						cacheReadTokens: sumCacheRead,
						cacheWriteTokens: sumCacheWrite,
						turns: countTurns,
					})
					.from(tokenUsage)
					.where(where)
					.groupBy(modelIdExpr, displayNameExpr)
					.orderBy(desc(sql`sum(${tokenUsage.inputTokens})`)),
				db
					.select({
						userId: sql<string>`coalesce(${tokenUsage.userId}::text, 'unknown')`,
						username: usernameExpr,
						inputTokens: sumInput,
						outputTokens: sumOutput,
						cacheReadTokens: sumCacheRead,
						cacheWriteTokens: sumCacheWrite,
						turns: countTurns,
					})
					.from(tokenUsage)
					.leftJoin(users, sql`${tokenUsage.userId} = ${users.id}`)
					.where(where)
					.groupBy(sql`${tokenUsage.userId}`, usernameExpr)
					.orderBy(desc(sql`sum(${tokenUsage.inputTokens})`)),
				db
					.select({
						projectId: sql<string>`coalesce(${projects.id}::text, 'unknown')`,
						projectName: sql<string>`coalesce(${projects.name}, 'unknown')`,
						inputTokens: sumInput,
						outputTokens: sumOutput,
						cacheReadTokens: sumCacheRead,
						cacheWriteTokens: sumCacheWrite,
						turns: countTurns,
					})
					.from(tokenUsage)
					.leftJoin(turns, sql`${tokenUsage.turnId} = ${turns.id}`)
					.leftJoin(conversations, sql`${turns.conversationId} = ${conversations.id}`)
					.leftJoin(projects, sql`${conversations.projectId} = ${projects.id}`)
					.where(where)
					.groupBy(sql`${projects.id}`, sql`${projects.name}`)
					.orderBy(desc(sql`sum(${tokenUsage.inputTokens})`)),
				db
					.select({
						day: dayExpr,
						inputTokens: sumInput,
						outputTokens: sumOutput,
						cacheReadTokens: sumCacheRead,
						cacheWriteTokens: sumCacheWrite,
						turns: countTurns,
					})
					.from(tokenUsage)
					.where(where)
					.groupBy(dayExpr)
					.orderBy(dayExpr),
			]);

			const totals = totalsRows[0];
			return {
				totalInputTokens: Number(totals?.inputTokens ?? 0),
				totalOutputTokens: Number(totals?.outputTokens ?? 0),
				totalCacheReadTokens: Number(totals?.cacheReadTokens ?? 0),
				totalCacheWriteTokens: Number(totals?.cacheWriteTokens ?? 0),
				byModel: byModelRows.map((row) => ({
					modelId: row.modelId,
					displayName: row.displayName,
					inputTokens: Number(row.inputTokens),
					outputTokens: Number(row.outputTokens),
					cacheReadTokens: Number(row.cacheReadTokens),
					cacheWriteTokens: Number(row.cacheWriteTokens),
					turns: Number(row.turns),
				})),
				byUser: byUserRows.map((row) => ({
					userId: row.userId,
					username: row.username,
					inputTokens: Number(row.inputTokens),
					outputTokens: Number(row.outputTokens),
					cacheReadTokens: Number(row.cacheReadTokens),
					cacheWriteTokens: Number(row.cacheWriteTokens),
					turns: Number(row.turns),
				})),
				byProject: byProjectRows.map((row) => ({
					projectId: row.projectId,
					projectName: row.projectName,
					inputTokens: Number(row.inputTokens),
					outputTokens: Number(row.outputTokens),
					cacheReadTokens: Number(row.cacheReadTokens),
					cacheWriteTokens: Number(row.cacheWriteTokens),
					turns: Number(row.turns),
				})),
				byDay: byDayRows.map((row) => ({
					day: row.day,
					inputTokens: Number(row.inputTokens),
					outputTokens: Number(row.outputTokens),
					cacheReadTokens: Number(row.cacheReadTokens),
					cacheWriteTokens: Number(row.cacheWriteTokens),
					turns: Number(row.turns),
				})),
			};
		},
	};
}
