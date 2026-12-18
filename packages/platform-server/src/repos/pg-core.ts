// Drizzle/pg repositories: users, projects, conversations, turns.
import {
	appUsageDaily,
	type ConversationRow,
	codeSnapshots,
	conversations,
	deploymentOperations,
	deployments,
	events,
	interactions,
	messageImages,
	messages,
	type ProjectRow,
	previews,
	projects,
	releases,
	type TurnRow,
	tokenUsage,
	turns,
	type UserRow,
	users,
} from "@nexbuild/platform-shared/schema";
import { and, count, desc, eq, inArray, isNull, ne, type SQL, sql } from "drizzle-orm";
import type { PgTable } from "drizzle-orm/pg-core";
import type { Db } from "../deps.ts";
import { ACTIVE_TURN_STATES } from "../lib/turns.ts";
import type {
	ConversationSummaryRow,
	ConversationsRepo,
	CreateUserInput,
	GalleryProjectRow,
	Paginated,
	ProjectsRepo,
	ProjectWithConversation,
	ProjectWithOwner,
	TurnsRepo,
	TurnWithOwnership,
	UsersRepo,
} from "./types.ts";

async function countRows(db: Db, table: PgTable, condition?: SQL): Promise<number> {
	const [row] = await db.select({ value: count() }).from(table).where(condition);
	return row?.value ?? 0;
}

export function createPgUsers(db: Db): UsersRepo {
	return {
		async findById(id) {
			const [row] = await db.select().from(users).where(eq(users.id, id)).limit(1);
			return row;
		},
		async findByUsername(username) {
			const [row] = await db.select().from(users).where(eq(users.username, username)).limit(1);
			return row;
		},
		async create(input: CreateUserInput): Promise<UserRow> {
			const now = new Date();
			const [row] = await db
				.insert(users)
				.values({
					id: input.id,
					username: input.username,
					passwordHash: input.passwordHash,
					displayName: input.displayName,
					role: input.role,
					status: "active",
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (row === undefined) throw new Error("failed to insert user");
			return row;
		},
		async update(id, patch) {
			const [row] = await db
				.update(users)
				.set({ ...patch, updatedAt: new Date() })
				.where(eq(users.id, id))
				.returning();
			return row;
		},
		async list(limit, offset): Promise<Paginated<UserRow>> {
			const [rows, total] = await Promise.all([
				db.select().from(users).orderBy(desc(users.createdAt)).limit(limit).offset(offset),
				countRows(db, users),
			]);
			return { rows, total };
		},
		countAll: () => countRows(db, users),
		countActive: () => countRows(db, users, eq(users.status, "active")),
		async isEmpty() {
			return (await countRows(db, users)) === 0;
		},
	};
}

export function createPgProjects(db: Db): ProjectsRepo {
	/** Shared projection: project + owner display name + active-release published_at. */
	const projectDetailSelect = () =>
		db
			.select({
				project: projects,
				ownerName: users.displayName,
				ownerUsername: users.username,
				activeReleasePublishedAt: releases.publishedAt,
			})
			.from(projects)
			.leftJoin(users, eq(users.id, projects.ownerId))
			.leftJoin(releases, eq(releases.id, projects.activeReleaseId));

	/**
	 * The branch a project card links to: newest non-archived conversation first, archived branches
	 * last, so the list agrees with ConversationsRepo.findByProjectId on which branch is active.
	 *
	 * LATERAL + LIMIT 1 instead of a plain left join. Joining nb_conversations multiplies the result
	 * set by the branch count, which is what made the unbounded listing pull every branch of every
	 * project into memory and then dedupe it in JS; the subquery resolves exactly one row per project
	 * inside Postgres through nb_conversations_project_idx.
	 */
	const activeBranchLateral = () =>
		db
			.select({ id: conversations.id })
			.from(conversations)
			.where(eq(conversations.projectId, projects.id))
			.orderBy(
				desc(sql`(${conversations.archivedAt} IS NULL)`),
				desc(conversations.createdAt),
				desc(conversations.id),
			)
			.limit(1)
			.as("active_branch");

	return {
		async findById(id) {
			const [row] = await db.select().from(projects).where(eq(projects.id, id)).limit(1);
			return row;
		},
		async findBySlug(slug) {
			const [row] = await db.select().from(projects).where(eq(projects.slug, slug)).limit(1);
			return row;
		},
		async findByIdWithOwner(id): Promise<ProjectWithOwner | undefined> {
			const [row] = await projectDetailSelect().where(eq(projects.id, id)).limit(1);
			if (row === undefined) return undefined;
			return {
				project: row.project,
				ownerName: row.ownerName ?? row.ownerUsername,
				activeReleasePublishedAt: row.activeReleasePublishedAt,
			};
		},
		async listVisible(ownerId, includeArchived, page): Promise<ProjectWithConversation[]> {
			const conditions = [];
			if (ownerId !== null) conditions.push(eq(projects.ownerId, ownerId));
			if (!includeArchived) conditions.push(ne(projects.status, "archived"));
			// purge-keep-runtime 墓碑：用户侧已删除，任何列表都不再展示（/apps 仍服务）。
			conditions.push(isNull(projects.purgedAt));
			const branch = activeBranchLateral();
			const rows = await db
				.select({
					project: projects,
					conversationId: branch.id,
					ownerName: users.displayName,
					ownerUsername: users.username,
					activeReleasePublishedAt: releases.publishedAt,
				})
				.from(projects)
				.leftJoin(users, eq(users.id, projects.ownerId))
				.leftJoin(releases, eq(releases.id, projects.activeReleaseId))
				.leftJoinLateral(branch, sql`true`)
				.where(conditions.length > 0 ? and(...conditions) : undefined)
				.orderBy(desc(projects.updatedAt))
				.limit(page.limit)
				.offset(page.offset);
			return rows.map((row) => ({
				...row.project,
				conversationId: row.conversationId,
				ownerName: row.ownerName ?? row.ownerUsername,
				activeReleasePublishedAt: row.activeReleasePublishedAt,
			}));
		},
		async listGallery(page): Promise<GalleryProjectRow[]> {
			const rows = await projectDetailSelect()
				.where(and(eq(projects.visibility, "public"), eq(projects.status, "published")))
				.orderBy(desc(sql`coalesce(${projects.publishedAt}, ${releases.publishedAt})`), desc(projects.updatedAt))
				.limit(page.limit)
				.offset(page.offset);
			return rows.map((row) => ({
				project: row.project,
				ownerName: row.ownerName ?? row.ownerUsername,
				activeReleasePublishedAt: row.activeReleasePublishedAt,
			}));
		},
		async update(id, patch): Promise<ProjectRow | undefined> {
			const [row] = await db
				.update(projects)
				.set({ ...patch, updatedAt: new Date() })
				.where(eq(projects.id, id))
				.returning();
			return row;
		},
		countAll: () => countRows(db, projects),
		async countByStatus(): Promise<Record<string, number>> {
			const rows = await db
				.select({ status: projects.status, value: count() })
				.from(projects)
				.groupBy(projects.status);
			const result: Record<string, number> = {};
			for (const row of rows) result[row.status] = row.value;
			return result;
		},
		async countByTemplateKey(templateKey) {
			return countRows(db, projects, eq(projects.templateKey, templateKey));
		},
		/**
		 * 物理删除：单事务内按 FK 依赖序级联删除项目全部子表行。预览必须最先删（nb_previews 同时
		 * 引用 conversation_id 与 snapshot_id）；代码快照必须晚于预览/发布删除（nb_previews.snapshot_id
		 * 与 nb_releases.source_snapshot_id 指向它）；会话晚于预览删除；最后删项目行。
		 * 调用方（路由）负责前置守卫与磁盘清理。
		 */
		async purge(projectId): Promise<void> {
			await db.transaction(async (tx) => {
				// 预览引用会话与快照，必须先于两者删除，否则删会话时违反 nb_previews_conversation_id 外键。
				await tx.delete(previews).where(eq(previews.projectId, projectId));
				const convRows = await tx
					.select({ id: conversations.id })
					.from(conversations)
					.where(eq(conversations.projectId, projectId));
				const convIds = convRows.map((row) => row.id);
				if (convIds.length > 0) {
					const turnRows = await tx
						.select({ id: turns.id })
						.from(turns)
						.where(inArray(turns.conversationId, convIds));
					const turnIds = turnRows.map((row) => row.id);
					if (turnIds.length > 0) {
						await tx.delete(tokenUsage).where(inArray(tokenUsage.turnId, turnIds));
					}
					await tx.delete(messages).where(inArray(messages.conversationId, convIds));
					await tx.delete(events).where(inArray(events.conversationId, convIds));
					await tx.delete(interactions).where(inArray(interactions.conversationId, convIds));
					await tx.delete(turns).where(inArray(turns.conversationId, convIds));
					await tx.delete(conversations).where(inArray(conversations.id, convIds));
				}
				await tx.delete(appUsageDaily).where(eq(appUsageDaily.projectId, projectId));
				await tx.delete(deploymentOperations).where(eq(deploymentOperations.projectId, projectId));
				await tx.delete(deployments).where(eq(deployments.projectId, projectId));
				await tx.delete(releases).where(eq(releases.projectId, projectId));
				await tx.delete(codeSnapshots).where(eq(codeSnapshots.projectId, projectId));
				await tx.delete(projects).where(eq(projects.id, projectId));
			});
		},
		async purgeKeepRuntime(projectId): Promise<void> {
			await db.transaction(async (tx) => {
				// 预览引用会话与快照，先删；会话子表按 FK 序清；保留 deployment/release/snapshot/项目行。
				await tx.delete(previews).where(eq(previews.projectId, projectId));
				const convRows = await tx
					.select({ id: conversations.id })
					.from(conversations)
					.where(eq(conversations.projectId, projectId));
				const convIds = convRows.map((row) => row.id);
				if (convIds.length > 0) {
					const turnRows = await tx
						.select({ id: turns.id })
						.from(turns)
						.where(inArray(turns.conversationId, convIds));
					const turnIds = turnRows.map((row) => row.id);
					if (turnIds.length > 0) {
						await tx.delete(tokenUsage).where(inArray(tokenUsage.turnId, turnIds));
					}
					await tx.delete(messages).where(inArray(messages.conversationId, convIds));
					await tx.delete(events).where(inArray(events.conversationId, convIds));
					await tx.delete(interactions).where(inArray(interactions.conversationId, convIds));
					await tx.delete(turns).where(inArray(turns.conversationId, convIds));
					await tx.delete(conversations).where(inArray(conversations.id, convIds));
				}
				// 墓碑：status/visibility/slug 不变 → /apps 与 deployer 继续服务已发布应用。
				await tx
					.update(projects)
					.set({ purgedAt: new Date(), updatedAt: new Date() })
					.where(eq(projects.id, projectId));
			});
		},
	};
}

export function createPgConversations(db: Db): ConversationsRepo {
	return {
		async findByProjectId(projectId) {
			// Active branch = newest non-archived conversation; archived rows only win when every
			// branch is archived (a project must never be left without a conversation).
			const [row] = await db
				.select()
				.from(conversations)
				.where(eq(conversations.projectId, projectId))
				// id is the tiebreaker: uuid v7 ids are time-ordered, so a branch created in the same
				// millisecond as its source still wins (a copy must become the active conversation).
				.orderBy(
					desc(sql`(${conversations.archivedAt} IS NULL)`),
					desc(conversations.createdAt),
					desc(conversations.id),
				)
				.limit(1);
			return row;
		},
		async findWithProject(conversationId) {
			const [row] = await db
				.select({ conversation: conversations, project: projects })
				.from(conversations)
				.innerJoin(projects, eq(conversations.projectId, projects.id))
				.where(eq(conversations.id, conversationId))
				.limit(1);
			return row;
		},
		async listSummaries(projectId, includeArchived): Promise<ConversationSummaryRow[]> {
			const conditions = [eq(conversations.projectId, projectId)];
			if (!includeArchived) conditions.push(isNull(conversations.archivedAt));
			const rows = await db
				.select({ conversation: conversations, messageCount: sql<number>`count(${messages.id})::int` })
				.from(conversations)
				.leftJoin(messages, eq(messages.conversationId, conversations.id))
				.where(and(...conditions))
				.groupBy(conversations.id)
				.orderBy(conversations.createdAt);
			return rows;
		},
		async countMessages(conversationId): Promise<number> {
			const [row] = await db
				.select({ value: count() })
				.from(messages)
				.where(eq(messages.conversationId, conversationId));
			return row?.value ?? 0;
		},
		async findMessageImage(conversationId, messageId, imageId) {
			// message + image 双重限定：会话访问检查已收窄 conversationId，这里只补齐消息归属。
			const [row] = await db
				.select({ mimeType: messageImages.mimeType, dataBase64: messageImages.dataBase64 })
				.from(messageImages)
				.innerJoin(messages, eq(messages.id, messageImages.messageId))
				.where(
					and(
						eq(messageImages.id, imageId),
						eq(messageImages.messageId, messageId),
						eq(messageImages.conversationId, conversationId),
					),
				)
				.limit(1);
			return row;
		},
		async update(id, patch): Promise<ConversationRow | undefined> {
			const [row] = await db
				.update(conversations)
				.set({ ...patch, updatedAt: new Date() })
				.where(eq(conversations.id, id))
				.returning();
			return row;
		},
	};
}

export function createPgTurns(db: Db): TurnsRepo {
	return {
		async findWithOwnership(turnId): Promise<TurnWithOwnership | undefined> {
			const [row] = await db
				.select({ turn: turns, conversation: conversations, project: projects })
				.from(turns)
				.innerJoin(conversations, eq(turns.conversationId, conversations.id))
				.innerJoin(projects, eq(conversations.projectId, projects.id))
				.where(eq(turns.id, turnId))
				.limit(1);
			return row;
		},
		async countActiveByUser(userId) {
			const [row] = await db
				.select({ value: count() })
				.from(turns)
				.innerJoin(conversations, eq(turns.conversationId, conversations.id))
				.innerJoin(projects, eq(conversations.projectId, projects.id))
				.where(
					and(
						eq(projects.ownerId, userId),
						inArray(turns.state, [...ACTIVE_TURN_STATES]),
						// defensive: a finished turn never occupies quota, even if a state write raced
						// with cancellation and left a stale 'running'/'queued' behind (e2e quota deadlock)
						isNull(turns.finishedAt),
					),
				);
			return row?.value ?? 0;
		},
		async findActiveByConversation(conversationId) {
			const [row] = await db
				.select({ id: turns.id, state: turns.state })
				.from(turns)
				.where(
					and(
						eq(turns.conversationId, conversationId),
						inArray(turns.state, [...ACTIVE_TURN_STATES]),
						isNull(turns.finishedAt),
					),
				)
				.limit(1);
			return row;
		},
		async listActiveForOwner(ownerId): Promise<TurnRow[]> {
			return db
				.select({ turn: turns })
				.from(turns)
				.innerJoin(conversations, eq(turns.conversationId, conversations.id))
				.innerJoin(projects, eq(conversations.projectId, projects.id))
				.where(and(eq(projects.ownerId, ownerId), inArray(turns.state, [...ACTIVE_TURN_STATES])))
				.then((rows) => rows.map((row) => row.turn));
		},
		countByState: (state) => countRows(db, turns, eq(turns.state, state)),
	};
}
