// Process-mode deployment row ownership (defect B7).
//
// In RUNTIME_MODE=process the worker hosts published apps itself, so it is the ONLY writer of the
// project's nb_deployments row: platform-server's release->deployment bridge returns SKIPPED in this
// mode (packages/platform-server/src/lib/release-deployment-bridge.ts) and no QUEUE_DEPLOY job is
// produced, so the deployer's reconciler never runs against a process stack. The row exists only so
// the admin console (发布与运行) can see process deployments: desired_state is the control-plane
// intent, observed_* is mapped from the runtime the worker supervises.
//
// Shape rules (a process row never impersonates a container row):
//   observed_state  running (healthy process / live static artifact) | unknown (process starting)
//                   | stopped (offline, superseded, worker shutdown) | failed (runtime failed)
//   health          healthy | starting | none | unhealthy (same transitions)
//   network_alias   "<workerHost>:<runtimePort>" — the address api's process-mode /apps proxy targets
//                   (WORKER_HOST + nb_releases.runtime_port); null for static artifacts (served from
//                   the artifact, no port) and whenever no process is up
//   container_*, image_*, network_name, volume_name, restart_count  always empty/0: no container
//   active_release_id / observed_release_id  the serving release / the release the observation is for
//   row_version     bumped on intent changes (activation, offline) only — an observed-only update must
//                   not look like new intent to a deployer that may adopt the row later
//
// MODE-SWITCH CAVEAT: nothing in the frozen schema marks a row as "process-owned", so after flipping
// RUNTIME_MODE to docker the deployer adopts these rows like any other (desired_state=online is what
// it wants) and replaces the process runtime with a container; its writeObserved then overwrites the
// process-mapped observed fields. The converse flip (docker -> process) leaves container rows behind:
// syncProcessDeployments() below converges the ones whose release the project no longer serves. The
// worker therefore writes a row here ONLY while it runs in process mode; in docker mode it declares
// intent (src/publish/deploy.ts) and lets the deployer own the observed fields.
import { randomUUID } from "node:crypto";
import { deployments, projects, releases } from "@nexbuild/platform-shared/schema";
import { and, eq, ne, sql } from "drizzle-orm";
import type { Db } from "../lib/db.ts";
import type { Logger } from "../lib/log.ts";

/** nb_deployments.health values (schema comment; the deployer writes the same set from Docker). */
export type DeploymentHealth = "healthy" | "unhealthy" | "starting" | "none";

export interface ProcessDeploymentDeps {
	db: Db;
	log: Logger;
}

/**
 * Every process-mode row carries an empty Docker inventory. Written on each full row write so a row
 * left behind by a docker-mode stack cannot keep claiming a container that this worker knows nothing
 * about (image refs, aliases, volumes, restart counts are deployer facts).
 */
const NO_CONTAINER_FIELDS = {
	containerId: null,
	containerName: null,
	imageRef: null,
	imageDigest: null,
	networkName: null,
	volumeName: null,
	restartCount: 0,
} as const;

export interface ProcessActivationInput {
	projectId: string;
	releaseId: string;
	/** node artifacts get a supervised process; static artifacts are served from the artifact itself */
	kind: "static" | "node";
}

/**
 * Publish hand-off in process mode: declare desired_state='online' for this release and seed the
 * observed fields from what the pipeline already knows. A node artifact is still "unknown" here (the
 * health gate has not passed yet); a static artifact is live as soon as the api can read the artifact
 * directory, so it is observable as running immediately. Never enqueues anything.
 */
export async function upsertProcessDeployment(
	deps: ProcessDeploymentDeps,
	input: ProcessActivationInput,
): Promise<void> {
	const startup = input.kind === "node" ? { observedState: "unknown", health: "starting" } : STATIC_RUNNING;
	await deps.db
		.insert(deployments)
		.values({
			id: randomUUID(),
			projectId: input.projectId,
			desiredState: "online",
			activeReleaseId: input.releaseId,
			observedReleaseId: input.releaseId,
			observedState: startup.observedState,
			health: startup.health,
			networkAlias: null,
			lastError: null,
			lastReconciledAt: new Date(),
			rowVersion: 1,
			...NO_CONTAINER_FIELDS,
		})
		.onConflictDoUpdate({
			target: deployments.projectId,
			set: {
				desiredState: "online",
				activeReleaseId: input.releaseId,
				observedReleaseId: input.releaseId,
				observedState: startup.observedState,
				health: startup.health,
				networkAlias: null,
				lastError: null,
				lastReconciledAt: new Date(),
				rowVersion: sql`${deployments.rowVersion} + 1`,
				updatedAt: new Date(),
				...NO_CONTAINER_FIELDS,
			},
		});
	deps.log.info("process deployment declared", {
		projectId: input.projectId,
		releaseId: input.releaseId,
		kind: input.kind,
	});
}

const STATIC_RUNNING = { observedState: "running", health: "healthy" } as const;

interface TransitionInput {
	projectId: string;
	releaseId: string;
}

export interface RuntimeAddressInput extends TransitionInput {
	/** host the api reaches this worker on (WORKER_HOST) */
	workerHost: string;
	/** nb_releases.runtime_port of the running process */
	port: number;
}

/** Runtime process is spawning: nothing is observable yet, but the address already is. */
export async function markProcessDeploymentStarting(
	deps: ProcessDeploymentDeps,
	input: RuntimeAddressInput,
): Promise<boolean> {
	return writeTransition(deps, input, "claim", {
		observedState: "unknown",
		health: "starting",
		networkAlias: `${input.workerHost}:${input.port}`,
		desiredState: "online",
	});
}

/** Health gate passed: the app is serving on this address. */
export async function markProcessDeploymentRunning(
	deps: ProcessDeploymentDeps,
	input: RuntimeAddressInput,
): Promise<boolean> {
	return writeTransition(deps, input, "claim", {
		observedState: "running",
		health: "healthy",
		networkAlias: `${input.workerHost}:${input.port}`,
		desiredState: "online",
		lastError: null,
	});
}

/**
 * No process is serving this release any more (offline, superseded, restart, worker shutdown). The
 * control-plane intent is mirrored from the release row: only an explicitly offlined release turns
 * desired_state to 'offline'; a superseded/replaced release leaves it alone (the new activation
 * already re-pointed the row) and a shutdown/restart keeps it 'online' so the next boot self-heals.
 */
export async function markProcessDeploymentStopped(
	deps: ProcessDeploymentDeps,
	input: TransitionInput & { reason: string },
): Promise<boolean> {
	const releaseState = await loadReleaseState(deps, input.releaseId);
	const offline = releaseState === "offline";
	const written = await writeTransition(deps, input, "pinned", {
		observedState: "stopped",
		health: "none",
		networkAlias: null,
		observedReleaseId: null,
		// an intentional offline also clears the ledger: an error from an earlier run must not sit next
		// to "offline / stopped" as if the app were broken right now (restart/shutdown keeps it)
		...(offline ? { desiredState: "offline" as const, lastError: null, bumpRowVersion: true } : {}),
	});
	if (written) deps.log.info("process deployment stopped", { ...input, releaseState });
	return written;
}

/** Runtime failed (spawn, health gate, or a missing/unusable artifact). */
export async function markProcessDeploymentFailed(
	deps: ProcessDeploymentDeps,
	input: TransitionInput & { error: string },
): Promise<boolean> {
	return writeTransition(deps, input, "claim", {
		observedState: "failed",
		health: "unhealthy",
		networkAlias: null,
		lastError: input.error.slice(0, 1000),
	});
}

interface TransitionPatch {
	observedState: string;
	health: DeploymentHealth;
	networkAlias: string | null;
	desiredState?: "online" | "offline";
	observedReleaseId?: string | null;
	lastError?: string | null;
	/** intent changed (desired_state), so the deployer-visible version must move */
	bumpRowVersion?: boolean;
}

/**
 * Guard mode of one row update:
 *   "claim"  — the release IS the project's serving release (publish, rollback promotion, self-heal,
 *              runtime failure): the row is re-pointed at it and desired_state follows.
 *   "pinned" — the release may have been replaced (a superseded runtime stopping, an offline release
 *              retiring): only a row still pinned to it is touched, so the deployment the project
 *              actually serves can never be rewritten by a stale transition.
 */
type TransitionMode = "claim" | "pinned";

/**
 * One guarded row update; returns true when a row was updated. Never throws (admin visibility must
 * not break the runtime path).
 */
async function writeTransition(
	deps: ProcessDeploymentDeps,
	input: TransitionInput,
	mode: TransitionMode,
	patch: TransitionPatch,
): Promise<boolean> {
	const pinned = and(eq(deployments.projectId, input.projectId), eq(deployments.activeReleaseId, input.releaseId));
	try {
		const updated = await deps.db
			.update(deployments)
			.set({
				observedState: patch.observedState,
				health: patch.health,
				networkAlias: patch.networkAlias,
				observedReleaseId: patch.observedReleaseId === undefined ? input.releaseId : patch.observedReleaseId,
				...(mode === "claim" ? { activeReleaseId: input.releaseId } : {}),
				...(patch.desiredState === undefined ? {} : { desiredState: patch.desiredState }),
				...(patch.lastError === undefined ? {} : { lastError: patch.lastError }),
				...(patch.bumpRowVersion === true ? { rowVersion: sql`${deployments.rowVersion} + 1` } : {}),
				lastReconciledAt: new Date(),
				updatedAt: new Date(),
			})
			.where(mode === "claim" ? eq(deployments.projectId, input.projectId) : pinned)
			.returning({ id: deployments.id });
		return updated.length > 0;
	} catch (error) {
		deps.log.warn("process deployment row update failed", { ...input, mode, error: String(error) });
		return false;
	}
}

async function loadReleaseState(deps: ProcessDeploymentDeps, releaseId: string): Promise<string | null> {
	try {
		const rows = await deps.db
			.select({ state: releases.state })
			.from(releases)
			.where(eq(releases.id, releaseId))
			.limit(1);
		return rows[0]?.state ?? null;
	} catch (error) {
		deps.log.warn("release state read failed for deployment sync", { releaseId, error: String(error) });
		return null;
	}
}

export interface ProcessDeploymentSyncSummary {
	scanned: number;
	updated: number;
}

/**
 * Reconcile-time projection for the transitions no process can report: a project that no longer
 * serves the row's release (offline, or another release promoted) and static artifacts, which have no
 * runtime to start or stop. Node releases with an active process are left to the reporter hooks, so
 * the two writers never fight over one row.
 */
export async function syncProcessDeployments(deps: ProcessDeploymentDeps): Promise<ProcessDeploymentSyncSummary> {
	const summary: ProcessDeploymentSyncSummary = { scanned: 0, updated: 0 };
	let rows: {
		projectId: string;
		activeReleaseId: string | null;
		observedState: string;
		desiredState: string;
		projectActiveReleaseId: string | null;
		releaseState: string;
		artifactKind: string | null;
	}[];
	try {
		rows = await deps.db
			.select({
				projectId: deployments.projectId,
				activeReleaseId: deployments.activeReleaseId,
				observedState: deployments.observedState,
				desiredState: deployments.desiredState,
				projectActiveReleaseId: projects.activeReleaseId,
				releaseState: releases.state,
				artifactKind: releases.artifactKind,
			})
			.from(deployments)
			.innerJoin(projects, eq(projects.id, deployments.projectId))
			// rows without a release are dropped by the join: there is nothing to observe
			.innerJoin(releases, eq(releases.id, deployments.activeReleaseId))
			// a deployment the operator removed (desired_state='deleted') is not resurrected here
			.where(ne(deployments.desiredState, "deleted"));
	} catch (error) {
		deps.log.warn("process deployment sync query failed", { error: String(error) });
		return summary;
	}
	for (const row of rows) {
		const releaseId = row.activeReleaseId;
		if (releaseId === null) continue;
		summary.scanned += 1;
		const served = row.releaseState === "active" && row.projectActiveReleaseId === releaseId;
		if (!served) {
			if (row.observedState === "stopped" && row.desiredState === "offline") continue;
			const wrote = await writeTransition(deps, { projectId: row.projectId, releaseId }, "pinned", {
				observedState: "stopped",
				health: "none",
				networkAlias: null,
				observedReleaseId: null,
				desiredState: "offline",
				lastError: null,
				bumpRowVersion: true,
			});
			if (wrote) summary.updated += 1;
			continue;
		}
		// a static artifact is served straight from the artifact dir: observable as running, but with
		// no runtime address and no process to supervise
		if (row.artifactKind !== "static") continue;
		if (row.observedState === "running" && row.desiredState === "online") continue;
		const wrote = await writeTransition(deps, { projectId: row.projectId, releaseId }, "pinned", {
			...STATIC_RUNNING,
			networkAlias: null,
			desiredState: "online",
		});
		if (wrote) summary.updated += 1;
	}
	return summary;
}
