// Drizzle/pg repositories: previews and releases (incl. the transactional rollback/offline
// switches that repoint project.active_release_id).
import {
	codeSnapshots,
	type PreviewRow,
	previews,
	projects,
	type ReleaseRow,
	releases,
	users,
} from "@nexbuild/platform-shared/schema";
import { and, count, desc, eq, ilike, inArray, isNotNull, ne, or, sql } from "drizzle-orm";
import type { Db } from "../deps.ts";
import { uuidv7 } from "../lib/ids.ts";
import type {
	CodeSnapshotRow,
	CodeSnapshotsRepo,
	CreatePreviewInput,
	CreateReleaseInput,
	OfflineResult,
	Paginated,
	PreviewsRepo,
	PreviewWithProjectName,
	ReleasesRepo,
	ReleaseWithProject,
	RollbackResult,
} from "./types.ts";
import { PREVIEW_LIST_MAX } from "./types.ts";

const ACTIVE_PREVIEW_STATES = ["starting", "ready"] as const;
/** Rollback targets per taskbook (ws2-server.md): superseded or offline, with a built artifact. */
const ROLLBACK_ELIGIBLE_STATES = ["superseded", "offline"] as const;

function releaseWithProjectSelect(db: Db) {
	return db
		.select({
			release: releases,
			projectName: projects.name,
			projectSlug: projects.slug,
			projectOwnerId: projects.ownerId,
			createdByUsername: users.username,
		})
		.from(releases)
		.innerJoin(projects, eq(releases.projectId, projects.id))
		.leftJoin(users, eq(releases.createdBy, users.id));
}

export function createPgPreviews(db: Db): PreviewsRepo {
	return {
		async findWithProject(previewId) {
			const [row] = await db
				.select({ preview: previews, project: projects })
				.from(previews)
				.innerJoin(projects, eq(previews.projectId, projects.id))
				.where(eq(previews.id, previewId))
				.limit(1);
			return row;
		},
		async listForOwner(ownerId: string | null, limit = PREVIEW_LIST_MAX): Promise<PreviewWithProjectName[]> {
			const condition = ownerId !== null ? eq(projects.ownerId, ownerId) : undefined;
			const rows = await db
				.select({ preview: previews, projectName: projects.name })
				.from(previews)
				.innerJoin(projects, eq(previews.projectId, projects.id))
				.where(condition)
				.orderBy(desc(previews.createdAt))
				.limit(limit);
			return rows;
		},
		async findActiveByProjectId(projectId): Promise<PreviewRow | undefined> {
			const [row] = await db
				.select()
				.from(previews)
				.where(and(eq(previews.projectId, projectId), inArray(previews.state, [...ACTIVE_PREVIEW_STATES])))
				.orderBy(desc(previews.createdAt))
				.limit(1);
			return row;
		},
		async create(input: CreatePreviewInput): Promise<PreviewRow> {
			const now = new Date();
			const [row] = await db
				.insert(previews)
				.values({
					id: input.id,
					projectId: input.projectId,
					conversationId: input.conversationId,
					state: "starting",
					workerHost: input.workerHost,
					snapshotId: input.snapshotId,
					webPort: null,
					apiPort: null,
					lastHeartbeatAt: null,
					error: null,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (row === undefined) throw new Error("failed to insert preview");
			return row;
		},
		async touchHeartbeat(id, at): Promise<PreviewRow | undefined> {
			const [row] = await db
				.update(previews)
				.set({ lastHeartbeatAt: at, updatedAt: at })
				.where(eq(previews.id, id))
				.returning();
			return row;
		},
		async countActiveForOwner(ownerId) {
			const [row] = await db
				.select({ value: count() })
				.from(previews)
				.innerJoin(projects, eq(previews.projectId, projects.id))
				.where(and(eq(projects.ownerId, ownerId), inArray(previews.state, [...ACTIVE_PREVIEW_STATES])));
			return row?.value ?? 0;
		},
		async countActive() {
			const [row] = await db
				.select({ value: count() })
				.from(previews)
				.where(inArray(previews.state, [...ACTIVE_PREVIEW_STATES]));
			return row?.value ?? 0;
		},
		async retire(id) {
			await db
				.update(previews)
				.set({ state: "stopped", webPort: null, apiPort: null, updatedAt: new Date() })
				.where(eq(previews.id, id));
		},
		async reclaimStaleReady(id, at): Promise<PreviewRow | undefined> {
			// Conditional update: the row must still be ready when the UPDATE lands, otherwise a
			// concurrent start already reclaimed it and the caller must not double-enqueue.
			const [row] = await db
				.update(previews)
				.set({ state: "starting", webPort: null, apiPort: null, updatedAt: at })
				.where(and(eq(previews.id, id), eq(previews.state, "ready")))
				.returning();
			return row;
		},
		async listLatestSmokeBySnapshotIds(snapshotIds): Promise<Map<string, PreviewRow>> {
			if (snapshotIds.length === 0) return new Map();
			const rows = await db
				.select()
				.from(previews)
				.where(
					and(
						isNotNull(previews.snapshotId),
						inArray(previews.snapshotId, snapshotIds),
						ne(previews.smokeStatus, "pending"),
					),
				)
				.orderBy(desc(previews.createdAt), desc(previews.updatedAt));
			const latest = new Map<string, PreviewRow>();
			for (const row of rows) {
				if (row.snapshotId !== null && !latest.has(row.snapshotId)) latest.set(row.snapshotId, row);
			}
			return latest;
		},
	};
}

export function createPgCodeSnapshots(db: Db): CodeSnapshotsRepo {
	return {
		async insert(input) {
			const [row] = await db.insert(codeSnapshots).values(input).returning();
			return row as CodeSnapshotRow;
		},
		async listByProject(projectId) {
			const rows = await db
				.select()
				.from(codeSnapshots)
				.where(eq(codeSnapshots.projectId, projectId))
				.orderBy(desc(codeSnapshots.createdAt), desc(codeSnapshots.turnIndex));
			return rows as CodeSnapshotRow[];
		},
		async findById(id) {
			const [row] = await db.select().from(codeSnapshots).where(eq(codeSnapshots.id, id)).limit(1);
			return row as CodeSnapshotRow | undefined;
		},
	};
}

export function createPgReleases(db: Db): ReleasesRepo {
	return {
		async findWithProject(releaseId): Promise<ReleaseWithProject | undefined> {
			const [row] = await releaseWithProjectSelect(db).where(eq(releases.id, releaseId)).limit(1);
			return row;
		},
		async findActiveByProjectId(projectId): Promise<ReleaseRow | undefined> {
			const [row] = await db
				.select()
				.from(releases)
				.where(and(eq(releases.projectId, projectId), eq(releases.state, "active")))
				.orderBy(desc(releases.publishedAt))
				.limit(1);
			return row;
		},
		async listByProjectId(projectId) {
			return releaseWithProjectSelect(db)
				.where(eq(releases.projectId, projectId))
				.orderBy(desc(releases.releaseSeq));
		},
		async listAll(limit, offset, state, q): Promise<Paginated<ReleaseWithProject>> {
			// B6: LIKE wildcards in `q` are passed through on purpose — this is a read-only admin
			// filter, and treating "%"/"_" literally would surprise more than it protects.
			const conditions = [];
			if (state !== undefined) conditions.push(eq(releases.state, state));
			if (q !== undefined && q.length > 0) {
				const pattern = `%${q}%`;
				conditions.push(or(ilike(projects.name, pattern), ilike(projects.slug, pattern)));
			}
			const condition = conditions.length > 0 ? and(...conditions) : undefined;
			// Same joins as the page query: the B6 `q` filter references nb_projects.
			const [rows, totalRow] = await Promise.all([
				releaseWithProjectSelect(db).where(condition).orderBy(desc(releases.createdAt)).limit(limit).offset(offset),
				db
					.select({ value: count() })
					.from(releases)
					.innerJoin(projects, eq(releases.projectId, projects.id))
					.where(condition),
			]);
			return { rows, total: totalRow[0]?.value ?? 0 };
		},
		async createNextVersion(input: CreateReleaseInput) {
			return db.transaction(async (tx) => {
				const [seqRow] = await tx
					.select({ nextSeq: sql<number>`coalesce(max(${releases.releaseSeq}), 0) + 1` })
					.from(releases)
					.where(eq(releases.projectId, input.projectId));
				const releaseSeq = seqRow?.nextSeq ?? 1;
				// Frozen default version format: r{seq} (taskbook).
				const version = input.version ?? `r${releaseSeq}`;
				const [duplicate] = await tx
					.select({ id: releases.id })
					.from(releases)
					.where(and(eq(releases.projectId, input.projectId), eq(releases.version, version)))
					.limit(1);
				if (duplicate !== undefined) {
					return { ok: false as const, reason: "duplicate_version" as const, version };
				}
				const now = new Date();
				const [release] = await tx
					.insert(releases)
					.values({
						id: uuidv7(),
						projectId: input.projectId,
						releaseSeq,
						version,
						state: "building",
						visibility: input.visibility,
						notes: input.notes,
						sourceSnapshotId: input.sourceSnapshotId,
						createdBy: input.createdBy,
						createdAt: now,
						updatedAt: now,
					})
					.returning();
				if (release === undefined) throw new Error("failed to insert release");
				return { ok: true as const, release };
			});
		},
		async rollbackTo(releaseId): Promise<RollbackResult> {
			const [target] = await db.select().from(releases).where(eq(releases.id, releaseId)).limit(1);
			if (target === undefined) return { ok: false, reason: "not_found" };
			if (!(ROLLBACK_ELIGIBLE_STATES as readonly string[]).includes(target.state) || target.artifactPath === null) {
				return { ok: false, reason: "ineligible" };
			}
			const now = new Date();
			const updated = await db.transaction(async (tx) => {
				// Demote the currently active release of this project (conditional = atomic).
				await tx
					.update(releases)
					.set({ state: "superseded", updatedAt: now })
					.where(and(eq(releases.projectId, target.projectId), eq(releases.state, "active")));
				const [promoted] = await tx
					.update(releases)
					.set({ state: "active", publishedAt: now, updatedAt: now })
					.where(and(eq(releases.id, releaseId), inArray(releases.state, [...ROLLBACK_ELIGIBLE_STATES])))
					.returning();
				if (promoted === undefined) throw new Error("rollback target changed concurrently");
				await tx
					.update(projects)
					.set({ activeReleaseId: promoted.id, status: "published", publishedAt: now, updatedAt: now })
					.where(eq(projects.id, target.projectId));
				return promoted;
			});
			return { ok: true, release: updated };
		},
		/**
		 * 审核通过：pending_review → active（旧 active → superseded），项目指向 published。
		 * 与 worker 曾经的激活事务同构；运行时/容器交接由路由层按 RUNTIME_MODE 处理。
		 */
		async activateRelease(
			releaseId: string,
			input: { dockerMode: boolean; reviewedBy: string },
		): Promise<{ ok: true; release: ReleaseRow } | { ok: false; reason: "not_found" | "not_pending_review" }> {
			const [target] = await db.select().from(releases).where(eq(releases.id, releaseId)).limit(1);
			if (target === undefined) return { ok: false, reason: "not_found" };
			if (target.state !== "pending_review") return { ok: false, reason: "not_pending_review" };
			const now = new Date();
			const updated = await db.transaction(async (tx) => {
				await tx
					.update(releases)
					.set({ state: "superseded", updatedAt: now })
					.where(
						and(
							eq(releases.projectId, target.projectId),
							eq(releases.state, "active"),
							ne(releases.id, releaseId),
						),
					);
				const [promoted] = await tx
					.update(releases)
					.set({
						state: "active",
						publishedAt: now,
						// process 模式：node 制品先声明 starting，崩溃窗口由 worker 的周期 reconcile 自愈；
						// docker 模式不写 runtime_state（deployer 是唯一写手）。
						runtimeState: input.dockerMode ? null : target.artifactKind === "node" ? "starting" : null,
						runtimePort: null,
						runtimePid: null,
						runtimeError: null,
						reviewedAt: now,
						reviewedBy: input.reviewedBy,
						updatedAt: now,
					})
					.where(and(eq(releases.id, releaseId), eq(releases.state, "pending_review")))
					.returning();
				if (promoted === undefined) throw new Error("release left pending_review concurrently");
				await tx
					.update(projects)
					.set({ activeReleaseId: releaseId, status: "published", publishedAt: now, updatedAt: now })
					.where(and(eq(projects.id, target.projectId), ne(projects.status, "archived")));
				return promoted;
			});
			return { ok: true, release: updated };
		},
		/** 审核驳回：pending_review → rejected，记录驳回原因与审核人。 */
		async rejectRelease(
			releaseId: string,
			input: { note: string | null; reviewedBy: string },
		): Promise<{ ok: true; release: ReleaseRow } | { ok: false; reason: "not_found" | "not_pending_review" }> {
			const now = new Date();
			const [updated] = await db
				.update(releases)
				.set({
					state: "rejected",
					reviewNote: input.note,
					reviewedAt: now,
					reviewedBy: input.reviewedBy,
					updatedAt: now,
				})
				.where(and(eq(releases.id, releaseId), eq(releases.state, "pending_review")))
				.returning();
			if (updated === undefined) {
				const [existing] = await db
					.select({ id: releases.id })
					.from(releases)
					.where(eq(releases.id, releaseId))
					.limit(1);
				return { ok: false, reason: existing === undefined ? "not_found" : "not_pending_review" };
			}
			return { ok: true, release: updated };
		},
		async takeOffline(releaseId): Promise<OfflineResult> {
			const now = new Date();
			const [offlined] = await db
				.update(releases)
				.set({ state: "offline", updatedAt: now })
				.where(and(eq(releases.id, releaseId), eq(releases.state, "active")))
				.returning();
			if (offlined === undefined) {
				const [existing] = await db
					.select({ id: releases.id })
					.from(releases)
					.where(eq(releases.id, releaseId))
					.limit(1);
				return { ok: false, reason: existing === undefined ? "not_found" : "not_active" };
			}
			// Taskbook (ws2-server.md): project.status falls back to preview_ready when a live
			// preview exists, otherwise draft; active_release_id is cleared.
			const [livePreview] = await db
				.select({ id: previews.id })
				.from(previews)
				.where(and(eq(previews.projectId, offlined.projectId), inArray(previews.state, [...ACTIVE_PREVIEW_STATES])))
				.limit(1);
			await db
				.update(projects)
				.set({
					activeReleaseId: null,
					status: livePreview === undefined ? "draft" : "preview_ready",
					updatedAt: now,
				})
				.where(and(eq(projects.id, offlined.projectId), eq(projects.activeReleaseId, releaseId)));
			return { ok: true, release: offlined };
		},
		async countRuntimeStates(): Promise<Record<string, number>> {
			const rows = await db
				.select({ state: releases.runtimeState, value: count() })
				.from(releases)
				.where(isNotNull(releases.runtimeState))
				.groupBy(releases.runtimeState);
			const result: Record<string, number> = {};
			for (const row of rows) {
				if (row.state !== null) result[row.state] = row.value;
			}
			return result;
		},
		async countAll() {
			const [row] = await db.select({ value: count() }).from(releases);
			return row?.value ?? 0;
		},
	};
}
