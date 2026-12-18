// Drizzle/pg repositories for the v3 deployment control plane: nb_deployments (desired vs observed
// state, container inventory written by platform-deployer) and nb_deployment_operations (async
// command records). The server only ever writes the control-plane side: desired_state,
// active_release_id and the operation lifecycle up to `queued`; observed_state/health/container_*
// and the terminal operation states belong to the deployer.
import {
	type DeploymentOperationRow,
	type DeploymentRow,
	deploymentOperations,
	deployments,
	projects,
	releases,
	users,
} from "@nexbuild/platform-shared/schema";
import { and, count, desc, eq, ilike, inArray, ne, or, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/pg-core";
import type { Db } from "../deps.ts";
import type {
	CreateDeploymentInput,
	CreateDeploymentOperationInput,
	DeploymentListFilter,
	DeploymentOperationsRepo,
	DeploymentOperationWithRequester,
	DeploymentsRepo,
	DeploymentWithProject,
	Paginated,
} from "./types.ts";

/** Operation states that mean "a command is already on its way to the deployer". */
const INFLIGHT_OPERATION_STATES = ["queued", "running"] as const;

function deploymentWithProjectSelect(db: Db) {
	const activeRelease = alias(releases, "active_release");
	const observedRelease = alias(releases, "observed_release");
	return db
		.select({
			deployment: deployments,
			projectName: projects.name,
			projectSlug: projects.slug,
			activeReleaseVersion: activeRelease.version,
			observedReleaseVersion: observedRelease.version,
		})
		.from(deployments)
		.innerJoin(projects, eq(deployments.projectId, projects.id))
		.leftJoin(activeRelease, eq(deployments.activeReleaseId, activeRelease.id))
		.leftJoin(observedRelease, eq(deployments.observedReleaseId, observedRelease.id));
}

/** drift = the control plane wants the container online but Docker reports anything but running. */
function driftCondition() {
	return and(eq(deployments.desiredState, "online"), ne(deployments.observedState, "running"));
}

export function createPgDeployments(db: Db): DeploymentsRepo {
	return {
		async findByProjectId(projectId: string): Promise<DeploymentWithProject | undefined> {
			const [row] = await deploymentWithProjectSelect(db).where(eq(deployments.projectId, projectId)).limit(1);
			return row;
		},
		async findById(deploymentId: string): Promise<DeploymentWithProject | undefined> {
			const [row] = await deploymentWithProjectSelect(db).where(eq(deployments.id, deploymentId)).limit(1);
			return row;
		},
		async list(filter: DeploymentListFilter): Promise<Paginated<DeploymentWithProject>> {
			const conditions = [];
			if (filter.projectId !== undefined) conditions.push(eq(deployments.projectId, filter.projectId));
			if (filter.q !== undefined && filter.q.length > 0) {
				// B6: project name/slug search; wildcards are passed through (read-only admin filter).
				const pattern = `%${filter.q}%`;
				conditions.push(or(ilike(projects.name, pattern), ilike(projects.slug, pattern)));
			}
			if (filter.desiredState !== undefined) conditions.push(eq(deployments.desiredState, filter.desiredState));
			if (filter.observedState !== undefined) conditions.push(eq(deployments.observedState, filter.observedState));
			if (filter.health !== undefined) conditions.push(eq(deployments.health, filter.health));
			if (filter.drift !== undefined) {
				conditions.push(
					filter.drift
						? driftCondition()
						: or(ne(deployments.desiredState, "online"), eq(deployments.observedState, "running")),
				);
			}
			const where = conditions.length > 0 ? and(...conditions) : undefined;
			// The count must use the same joins as the page query: filters (B6 `q`) reference
			// nb_projects, so `count(*) FROM nb_deployments` alone would be an invalid query.
			const [rows, totalRow] = await Promise.all([
				deploymentWithProjectSelect(db)
					.where(where)
					.orderBy(desc(deployments.updatedAt))
					.limit(filter.limit)
					.offset(filter.offset),
				db
					.select({ value: count() })
					.from(deployments)
					.innerJoin(projects, eq(deployments.projectId, projects.id))
					.where(where),
			]);
			return { rows, total: totalRow[0]?.value ?? 0 };
		},
		async countAll(): Promise<number> {
			const [row] = await db.select({ value: count() }).from(deployments);
			return row?.value ?? 0;
		},
		async countDrifted(): Promise<number> {
			const [row] = await db.select({ value: count() }).from(deployments).where(driftCondition());
			return row?.value ?? 0;
		},
		async ensureForProject(input: CreateDeploymentInput): Promise<DeploymentRow> {
			const now = new Date();
			const [inserted] = await db
				.insert(deployments)
				.values({
					id: input.id,
					projectId: input.projectId,
					desiredState: input.desiredState,
					activeReleaseId: input.activeReleaseId,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoNothing({ target: deployments.projectId })
				.returning();
			if (inserted !== undefined) return inserted;
			// Unique project_id: another writer (worker publish path) won the race — reuse its row.
			const [existing] = await db
				.select()
				.from(deployments)
				.where(eq(deployments.projectId, input.projectId))
				.limit(1);
			if (existing === undefined) throw new Error("failed to create the deployment row");
			return existing;
		},
		async upsertControlPlane(input): Promise<DeploymentRow> {
			const now = new Date();
			const [row] = await db
				.insert(deployments)
				.values({
					id: input.id,
					projectId: input.projectId,
					desiredState: input.desiredState,
					activeReleaseId: input.activeReleaseId,
					createdAt: now,
					updatedAt: now,
				})
				.onConflictDoUpdate({
					target: deployments.projectId,
					set: {
						desiredState: input.desiredState,
						activeReleaseId: input.activeReleaseId,
						lastError: null,
						rowVersion: sql`${deployments.rowVersion} + 1`,
						updatedAt: now,
					},
				})
				.returning();
			if (row === undefined) throw new Error("failed to upsert the deployment row");
			return row;
		},
		async setLastError(deploymentId, error): Promise<void> {
			await db
				.update(deployments)
				.set({ lastError: error, updatedAt: new Date() })
				.where(eq(deployments.id, deploymentId));
		},
		async setDesiredState(deploymentId, patch): Promise<DeploymentRow | undefined> {
			const now = new Date();
			const [row] = await db
				.update(deployments)
				.set({
					desiredState: patch.desiredState,
					...(patch.activeReleaseId !== undefined ? { activeReleaseId: patch.activeReleaseId } : {}),
					// row_version is the deployer's optimistic-concurrency token: a control-plane
					// change must be visible as a new version.
					rowVersion: sql`${deployments.rowVersion} + 1`,
					updatedAt: now,
				})
				.where(eq(deployments.id, deploymentId))
				.returning();
			return row;
		},
	};
}

export function createPgDeploymentOperations(db: Db): DeploymentOperationsRepo {
	return {
		async create(input: CreateDeploymentOperationInput): Promise<DeploymentOperationRow> {
			const now = new Date();
			const [row] = await db
				.insert(deploymentOperations)
				.values({
					id: input.id,
					deploymentId: input.deploymentId,
					projectId: input.projectId,
					releaseId: input.releaseId,
					action: input.action,
					state: "queued",
					idempotencyKey: input.idempotencyKey,
					requestedBy: input.requestedBy,
					payload: input.payload,
					createdAt: now,
					updatedAt: now,
				})
				.returning();
			if (row === undefined) throw new Error("failed to insert deployment operation");
			return row;
		},
		async findById(operationId: string): Promise<DeploymentOperationWithRequester | undefined> {
			const [row] = await db
				.select({ operation: deploymentOperations, requestedByName: users.username })
				.from(deploymentOperations)
				.leftJoin(users, eq(deploymentOperations.requestedBy, users.id))
				.where(eq(deploymentOperations.id, operationId))
				.limit(1);
			if (row === undefined) return undefined;
			return { ...row.operation, requestedByName: row.requestedByName };
		},
		async findInflightByDeploymentId(deploymentId: string): Promise<DeploymentOperationRow | undefined> {
			const [row] = await db
				.select()
				.from(deploymentOperations)
				.where(
					and(
						eq(deploymentOperations.deploymentId, deploymentId),
						inArray(deploymentOperations.state, [...INFLIGHT_OPERATION_STATES]),
					),
				)
				.orderBy(desc(deploymentOperations.createdAt))
				.limit(1);
			return row;
		},
		async findByIdempotencyKey(
			deploymentId: string,
			idempotencyKey: string,
		): Promise<DeploymentOperationRow | undefined> {
			const [row] = await db
				.select()
				.from(deploymentOperations)
				.where(
					and(
						eq(deploymentOperations.deploymentId, deploymentId),
						eq(deploymentOperations.idempotencyKey, idempotencyKey),
					),
				)
				.orderBy(desc(deploymentOperations.createdAt))
				.limit(1);
			return row;
		},
		async markFailed(operationId: string, error: string): Promise<DeploymentOperationRow | undefined> {
			const now = new Date();
			const [row] = await db
				.update(deploymentOperations)
				.set({ state: "failed", error, finishedAt: now, updatedAt: now })
				.where(and(eq(deploymentOperations.id, operationId), eq(deploymentOperations.state, "queued")))
				.returning();
			return row;
		},
		async listByDeploymentId(
			deploymentId: string,
			limit: number,
			offset: number,
		): Promise<Paginated<DeploymentOperationWithRequester>> {
			const condition = eq(deploymentOperations.deploymentId, deploymentId);
			const [rows, totalRow] = await Promise.all([
				db
					.select({ operation: deploymentOperations, requestedByName: users.username })
					.from(deploymentOperations)
					.leftJoin(users, eq(deploymentOperations.requestedBy, users.id))
					.where(condition)
					.orderBy(desc(deploymentOperations.createdAt))
					.limit(limit)
					.offset(offset),
				db.select({ value: count() }).from(deploymentOperations).where(condition),
			]);
			return {
				rows: rows.map((row) => ({ ...row.operation, requestedByName: row.requestedByName })),
				total: totalRow[0]?.value ?? 0,
			};
		},
	};
}
