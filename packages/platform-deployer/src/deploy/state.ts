// Postgres state layer: nb_deployments (desired vs observed) and nb_deployment_operations
// (queued -> running -> succeeded|failed). The deployer is the only writer of the observed_* /
// container_* / health columns; the API owns desired_state and operation creation.

import type { DeploymentDesiredState, DeploymentObservedState } from "@nexbuild/platform-shared";
import { deploymentOperations, deployments, projects, releases } from "@nexbuild/platform-shared/schema";
import { and, desc, eq, inArray, isNull, or, sql } from "drizzle-orm";
import type { Db } from "../lib/db.ts";
import { joinHostPath } from "../lib/hostpath.ts";
import type { Logger } from "../lib/log.ts";
import { appContainerName, appDataSubdir, dockerSafeSlug } from "./naming.ts";

export interface DeploymentSnapshot {
	id: string;
	projectId: string;
	slug: string;
	projectName: string;
	desiredState: string;
	observedState: string;
	activeReleaseId: string | null;
	/** nb_projects.active_release_id (release route bridge source of truth) */
	projectActiveReleaseId: string | null;
	observedReleaseId: string | null;
	containerId: string | null;
	containerName: string | null;
	imageRef: string | null;
	imageDigest: string | null;
	networkName: string | null;
	networkAlias: string | null;
	/** node whose daemon runs the container and whose disk holds the app data (null = unplaced) */
	nodeId: string | null;
	volumeName: string | null;
	health: string;
	lastError: string | null;
	restartCount: number;
	/** nb_deployments.row_version — bumped by control-plane writes; resets repair backoff */
	rowVersion: number;
}

export interface ReleaseSnapshot {
	releaseId: string;
	projectId: string;
	releaseSeq: number;
	version: string;
	state: string;
	artifactPath: string | null;
	artifactKind: string | null;
}

export interface DeploymentContext extends DeploymentSnapshot {
	release: ReleaseSnapshot | null;
}

const DEPLOYMENT_COLUMNS = {
	id: deployments.id,
	projectId: deployments.projectId,
	slug: projects.slug,
	projectName: projects.name,
	desiredState: deployments.desiredState,
	observedState: deployments.observedState,
	activeReleaseId: deployments.activeReleaseId,
	projectActiveReleaseId: projects.activeReleaseId,
	observedReleaseId: deployments.observedReleaseId,
	containerId: deployments.containerId,
	containerName: deployments.containerName,
	imageRef: deployments.imageRef,
	imageDigest: deployments.imageDigest,
	networkName: deployments.networkName,
	networkAlias: deployments.networkAlias,
	nodeId: deployments.nodeId,
	volumeName: deployments.volumeName,
	health: deployments.health,
	lastError: deployments.lastError,
	restartCount: deployments.restartCount,
	rowVersion: deployments.rowVersion,
};

/** Look up one deployment by deployment id OR project id (both are uuids the API may hand over). */
export async function loadDeploymentSnapshot(db: Db, idOrProjectId: string): Promise<DeploymentSnapshot | null> {
	const rows = await db
		.select(DEPLOYMENT_COLUMNS)
		.from(deployments)
		.innerJoin(projects, eq(projects.id, deployments.projectId))
		.where(or(eq(deployments.id, idOrProjectId), eq(deployments.projectId, idOrProjectId)))
		.limit(1);
	return rows[0] ?? null;
}

export async function loadRelease(db: Db, releaseId: string): Promise<ReleaseSnapshot | null> {
	const rows = await db
		.select({
			releaseId: releases.id,
			projectId: releases.projectId,
			releaseSeq: releases.releaseSeq,
			version: releases.version,
			state: releases.state,
			artifactPath: releases.artifactPath,
			artifactKind: releases.artifactKind,
		})
		.from(releases)
		.where(eq(releases.id, releaseId))
		.limit(1);
	return rows[0] ?? null;
}

/** Deployment + owning project + the release to be served (job release, else active release). */
export async function loadDeploymentContext(
	db: Db,
	idOrProjectId: string,
	releaseOverride?: string | null,
): Promise<DeploymentContext | null> {
	const snapshot = await loadDeploymentSnapshot(db, idOrProjectId);
	if (snapshot === null) return null;
	const releaseId = releaseOverride ?? snapshot.activeReleaseId ?? snapshot.observedReleaseId;
	const release = releaseId === null ? null : await loadRelease(db, releaseId);
	return { ...snapshot, release };
}

export async function listDeploymentSnapshots(db: Db): Promise<DeploymentSnapshot[]> {
	return db
		.select(DEPLOYMENT_COLUMNS)
		.from(deployments)
		.innerJoin(projects, eq(projects.id, deployments.projectId))
		.orderBy(desc(deployments.updatedAt));
}

/** true when a queued/running operation exists — the reconciler must not fight an in-flight action. */
export async function hasActiveOperation(db: Db, deploymentId: string): Promise<boolean> {
	const rows = await db
		.select({ id: deploymentOperations.id })
		.from(deploymentOperations)
		.where(
			and(
				eq(deploymentOperations.deploymentId, deploymentId),
				inArray(deploymentOperations.state, ["queued", "running"]),
			),
		)
		.limit(1);
	return rows.length > 0;
}

export async function listActiveDeploymentIds(db: Db): Promise<Set<string>> {
	const rows = await db
		.select({ deploymentId: deploymentOperations.deploymentId })
		.from(deploymentOperations)
		.where(inArray(deploymentOperations.state, ["queued", "running"]));
	return new Set(rows.map((row) => row.deploymentId));
}

export async function setDesiredState(
	db: Db,
	deploymentId: string,
	desired: DeploymentDesiredState,
	lastError: string | null = null,
): Promise<void> {
	await db.update(deployments).set({ desiredState: desired, lastError }).where(eq(deployments.id, deploymentId));
}

/** Point a deployment row at the release its project serves (release route convergence). */
export async function setActiveReleaseId(db: Db, deploymentId: string, releaseId: string | null): Promise<void> {
	await db.update(deployments).set({ activeReleaseId: releaseId }).where(eq(deployments.id, deploymentId));
}

export type NodeClaimState = "claimed" | "self" | "other" | "missing" | "full";

export interface NodeClaim {
	state: NodeClaimState;
	/**
	 * The node that owns the row. Null only for "missing", or for an "other" that lost the claim race
	 * so fast the winner had not committed yet — the caller must re-read or simply let the winner's own
	 * reconciler converge the project.
	 */
	ownerId: string | null;
}

/**
 * Deployments placed on one node whose control-plane intent is to be online — that node's load metric,
 * reported in its heartbeat and checked against NB_NODE_CAPACITY before claiming new work. Counts
 * intent, not observed state: a container that is momentarily down still occupies this node's capacity
 * and will be repaired here.
 */
export async function countOnlineForNode(db: Db, nodeId: string): Promise<number> {
	const rows = await db
		.select({ value: sql<number>`count(*)::int` })
		.from(deployments)
		.where(and(eq(deployments.nodeId, nodeId), eq(deployments.desiredState, "online")));
	return rows[0]?.value ?? 0;
}

/**
 * Decide WHERE a deployment command must run, and take ownership when it is still unplaced.
 *
 * Why this exists: intake-queue jobs (QUEUE_DEPLOY) carry no target node, so two deployers can pull
 * jobs for the same project at the same time, and KeyedLock is per-process — it cannot arbitrate
 * across nodes. One `UPDATE ... WHERE node_id IS NULL` decides the winner, so exactly one node builds
 * the container and the others forward the job to the owner. Without it a project could end up with a
 * container on two nodes while only one of them holds the app data.
 *
 * The capacity check runs BEFORE the claim and only for unplaced rows: a job already owned here must
 * execute here regardless, because its container and app data are on this node's local disk.
 *
 * Both the queue processor and the reconciler go through this, so the two paths cannot disagree about
 * placement — a reconciler that claimed rows without the capacity guard would silently overfill a node
 * the queue path was carefully refusing work for.
 */
export async function claimDeploymentNode(
	db: Db,
	deploymentId: string,
	nodeId: string,
	capacity: number | null,
): Promise<NodeClaim> {
	const rows = await db
		.select({ nodeId: deployments.nodeId })
		.from(deployments)
		.where(eq(deployments.id, deploymentId));
	if (rows.length === 0) return { state: "missing", ownerId: null };
	const owner = rows[0]?.nodeId ?? null;
	if (owner === nodeId) return { state: "self", ownerId: nodeId };
	if (owner !== null) return { state: "other", ownerId: owner };

	if (capacity !== null && (await countOnlineForNode(db, nodeId)) >= capacity) {
		return { state: "full", ownerId: null };
	}

	const claimed = await db
		.update(deployments)
		.set({ nodeId })
		.where(and(eq(deployments.id, deploymentId), isNull(deployments.nodeId)))
		.returning({ id: deployments.id });
	if (claimed.length > 0) return { state: "claimed", ownerId: nodeId };

	// Lost the race: re-read so the caller can forward to the winner instead of dropping the job
	const after = await db
		.select({ nodeId: deployments.nodeId })
		.from(deployments)
		.where(eq(deployments.id, deploymentId));
	const winner = after[0]?.nodeId ?? null;
	if (winner === null) return { state: "missing", ownerId: null };
	return { state: winner === nodeId ? "self" : "other", ownerId: winner };
}

export interface ObservedPatch {
	observedState?: DeploymentObservedState;
	observedReleaseId?: string | null;
	containerId?: string | null;
	containerName?: string | null;
	imageRef?: string | null;
	imageDigest?: string | null;
	networkName?: string | null;
	networkAlias?: string | null;
	/** node that owns the container this patch describes (kept when the container goes missing) */
	nodeId?: string | null;
	volumeName?: string | null;
	health?: "healthy" | "unhealthy" | "starting" | "none";
	lastError?: string | null;
	restartCount?: number;
	lastReconciledAt?: Date;
}

/** Write what Docker actually reports. `rowVersion` is intentionally left to the API. */
export async function writeObserved(db: Db, deploymentId: string, patch: ObservedPatch): Promise<void> {
	await db.update(deployments).set(patch).where(eq(deployments.id, deploymentId));
}

export interface OperationRecord {
	id: string;
	state: string;
	action: string;
}

/**
 * Resolve the nb_deployment_operations row this job fulfils. The API creates it when a user triggers
 * an action; worker-initiated deploys (publish → QUEUE_DEPLOY) carry no operation id, so the
 * deployer creates one to keep the operation timeline complete.
 */
export async function ensureOperation(
	db: Db,
	input: {
		operationId: string | null;
		deploymentId: string;
		projectId: string;
		releaseId: string | null;
		action: string;
		jobId?: string;
	},
	log?: Logger,
): Promise<OperationRecord> {
	if (input.operationId !== null && input.operationId !== "") {
		const rows = await db
			.select({
				id: deploymentOperations.id,
				state: deploymentOperations.state,
				action: deploymentOperations.action,
			})
			.from(deploymentOperations)
			.where(eq(deploymentOperations.id, input.operationId))
			.limit(1);
		if (rows[0] !== undefined) return rows[0];
		log?.warn("operation row missing; creating a replacement", { operationId: input.operationId });
	}
	const inserted = await db
		.insert(deploymentOperations)
		.values({
			deploymentId: input.deploymentId,
			projectId: input.projectId,
			releaseId: input.releaseId,
			action: input.action,
			state: "queued",
			payload: { source: "queue", jobId: input.jobId ?? null },
		})
		.returning({
			id: deploymentOperations.id,
			state: deploymentOperations.state,
			action: deploymentOperations.action,
		});
	const row = inserted[0];
	if (row === undefined) throw new Error("failed to create deployment operation row");
	return row;
}

export async function markOperationRunning(db: Db, operationId: string): Promise<void> {
	await db
		.update(deploymentOperations)
		.set({ state: "running", startedAt: new Date() })
		.where(eq(deploymentOperations.id, operationId));
}

/** payload of the operation row (the API stores `deploymentActionRequest` extras such as purgeVolume). */
export async function loadOperationPayload(db: Db, operationId: string): Promise<Record<string, unknown>> {
	const rows = await db
		.select({ payload: deploymentOperations.payload })
		.from(deploymentOperations)
		.where(eq(deploymentOperations.id, operationId))
		.limit(1);
	const payload = rows[0]?.payload;
	return payload !== null && typeof payload === "object" ? (payload as Record<string, unknown>) : {};
}

/** Mark a deployment as reconciled without touching its observed fields (busy rows keep their data). */
export async function touchReconciled(db: Db, deploymentId: string): Promise<void> {
	await db.update(deployments).set({ lastReconciledAt: new Date() }).where(eq(deployments.id, deploymentId));
}

export async function finishOperation(
	db: Db,
	operationId: string,
	outcome: { ok: boolean; result?: unknown; error?: string | null },
): Promise<void> {
	await db
		.update(deploymentOperations)
		.set({
			state: outcome.ok ? "succeeded" : "failed",
			result: outcome.result ?? null,
			error: outcome.ok ? null : (outcome.error ?? "unknown error"),
			finishedAt: new Date(),
		})
		.where(eq(deploymentOperations.id, operationId));
}

export interface AdoptedDeployment {
	id: string;
	projectId: string;
	slug: string;
	releaseId: string;
	containerName: string;
}

/**
 * Durability gap closer (§2.4 hand-off): the worker activates a release and sets
 * nb_projects.status='published' + active_release_id, then writes nb_deployments and enqueues
 * QUEUE_DEPLOY. If it dies in between, nothing ever deploys that release. The reconciler adopts such
 * projects: it creates the missing deployment row with desired_state='online' so the normal
 * container-missing path deploys it in the same pass. Idempotent (ON CONFLICT DO NOTHING) and safe
 * against a concurrent API/worker insert.
 */
export async function adoptPublishedProjects(
	db: Db,
	env: { runtimeNetwork: string; appDataHostDir: string; nodeId: string },
	log?: Logger,
): Promise<AdoptedDeployment[]> {
	const rows = await db
		.select({
			projectId: projects.id,
			slug: projects.slug,
			releaseId: releases.id,
			releaseSeq: releases.releaseSeq,
			releaseState: releases.state,
		})
		.from(projects)
		.innerJoin(releases, eq(releases.id, projects.activeReleaseId))
		.leftJoin(deployments, eq(deployments.projectId, projects.id))
		.where(and(eq(projects.status, "published"), isNull(deployments.id)));
	const adopted: AdoptedDeployment[] = [];
	for (const row of rows) {
		if (row.releaseState !== "active") continue; // only serve releases that are actually active
		const containerName = appContainerName(dockerSafeSlug(row.slug), row.releaseSeq);
		// same storage identifier the deploy path writes: the absolute host directory
		const volumeName = joinHostPath(env.appDataHostDir, appDataSubdir(row.projectId));
		const inserted = await db
			.insert(deployments)
			.values({
				projectId: row.projectId,
				desiredState: "online",
				observedState: "missing",
				activeReleaseId: row.releaseId,
				containerName,
				volumeName,
				networkName: env.runtimeNetwork,
				// adoption only fires when NO deployment row exists, i.e. no node ever placed this
				// project; onConflictDoNothing makes the first node to see it the owner
				nodeId: env.nodeId,
				health: "none",
			})
			.onConflictDoNothing({ target: deployments.projectId })
			.returning({ id: deployments.id });
		const id = inserted[0]?.id;
		if (id === undefined) continue;
		adopted.push({ id, projectId: row.projectId, slug: row.slug, releaseId: row.releaseId, containerName });
		log?.warn("adopted published project without a deployment row", {
			projectId: row.projectId,
			slug: row.slug,
			deploymentId: id,
		});
	}
	return adopted;
}

/** Recent operation rows for one deployment (used by the internal resources/logs API). */
export async function listOperations(db: Db, deploymentId: string, limit = 20): Promise<OperationRecord[]> {
	return db
		.select({ id: deploymentOperations.id, state: deploymentOperations.state, action: deploymentOperations.action })
		.from(deploymentOperations)
		.where(eq(deploymentOperations.deploymentId, deploymentId))
		.orderBy(desc(deploymentOperations.createdAt))
		.limit(limit);
}
