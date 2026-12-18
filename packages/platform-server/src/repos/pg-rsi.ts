// Drizzle/pg repository: RSI flywheel overview + artifact versions/pointers.
import { createHash } from "node:crypto";
import {
	type ArtifactVersionRow,
	artifactPointers,
	artifactVersions,
	generationOutcomes,
	rsiRuns,
} from "@nexbuild/platform-shared/schema";
import { and, desc, eq, gte, inArray, sql } from "drizzle-orm";
import type { Db } from "../deps.ts";
import type { ActiveArtifactView, RsiRepo } from "./types.ts";

export function createPgRsi(db: Db): RsiRepo {
	return {
		async listRecentOutcomes(days, limit) {
			const since = new Date(Date.now() - days * 24 * 60 * 60 * 1000);
			return db
				.select()
				.from(generationOutcomes)
				.where(gte(generationOutcomes.createdAt, since))
				.orderBy(desc(generationOutcomes.createdAt))
				.limit(limit);
		},
		async listRuns(limit) {
			return db.select().from(rsiRuns).orderBy(desc(rsiRuns.createdAt)).limit(limit);
		},
		async findRun(id) {
			const [row] = await db.select().from(rsiRuns).where(eq(rsiRuns.id, id)).limit(1);
			return row;
		},
		async createRun(input) {
			const [row] = await db
				.insert(rsiRuns)
				.values({
					id: input.id,
					requestedBy: input.requestedBy,
					days: input.days,
					status: "queued",
				})
				.returning();
			if (row === undefined) throw new Error("failed to insert rsi run");
			return row;
		},
		async markRunFailed(id, error) {
			await db
				.update(rsiRuns)
				.set({ status: "failed", error, updatedAt: new Date(), finishedAt: new Date() })
				.where(eq(rsiRuns.id, id));
		},
		async listActiveArtifacts(): Promise<ActiveArtifactView[]> {
			const pointers = await db.select().from(artifactPointers);
			if (pointers.length === 0) return [];
			const ids = new Set<string>();
			for (const pointer of pointers) {
				ids.add(pointer.artifactId);
				if (pointer.candidateArtifactId !== null) ids.add(pointer.candidateArtifactId);
			}
			const versions = await db
				.select()
				.from(artifactVersions)
				.where(inArray(artifactVersions.id, [...ids]));
			const byId = new Map(versions.map((row) => [row.id, row]));
			const out: ActiveArtifactView[] = [];
			for (const pointer of pointers) {
				const active = byId.get(pointer.artifactId);
				if (active === undefined) continue;
				const candidate = pointer.candidateArtifactId === null ? undefined : byId.get(pointer.candidateArtifactId);
				out.push({
					kind: pointer.kind,
					artifactId: active.id,
					version: active.version,
					contentHash: active.contentHash,
					source: active.source,
					candidateArtifactId: candidate?.id ?? null,
					candidateVersion: candidate?.version ?? null,
					canaryPercent: pointer.canaryPercent,
					updatedAt: pointer.updatedAt,
				});
			}
			out.sort((a, b) => a.kind.localeCompare(b.kind));
			return out;
		},
		async createArtifactVersion(input): Promise<ArtifactVersionRow> {
			const contentHash = createHash("sha256").update(input.content).digest("hex");
			return db.transaction(async (tx) => {
				const [maxRow] = await tx
					.select({ maxVersion: sql<number>`coalesce(max(${artifactVersions.version}), 0)` })
					.from(artifactVersions)
					.where(eq(artifactVersions.kind, input.kind));
				const version = Number(maxRow?.maxVersion ?? 0) + 1;
				const [row] = await tx
					.insert(artifactVersions)
					.values({
						kind: input.kind,
						version,
						contentHash,
						content: input.content,
						status: "active",
						source: input.source,
						note: input.note ?? null,
						createdBy: input.createdBy ?? null,
					})
					.returning();
				if (row === undefined) throw new Error("failed to insert artifact version");
				return row;
			});
		},
		async setActiveArtifact(kind, artifactId) {
			await db.transaction(async (tx) => {
				const [pointer] = await tx.select().from(artifactPointers).where(eq(artifactPointers.kind, kind)).limit(1);
				if (pointer === undefined) {
					await tx.insert(artifactPointers).values({
						kind,
						artifactId,
						candidateArtifactId: null,
						canaryPercent: 0,
					});
				} else {
					if (pointer.artifactId !== artifactId) {
						await tx
							.update(artifactVersions)
							.set({ status: "retired" })
							.where(and(eq(artifactVersions.id, pointer.artifactId), eq(artifactVersions.kind, kind)));
					}
					await tx
						.update(artifactPointers)
						.set({ artifactId, candidateArtifactId: null, canaryPercent: 0, updatedAt: new Date() })
						.where(eq(artifactPointers.kind, kind));
				}
				await tx.update(artifactVersions).set({ status: "active" }).where(eq(artifactVersions.id, artifactId));
			});
		},
	};
}
