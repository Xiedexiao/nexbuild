// 30s reconciler (20-deployment.md §2.6): desired (nb_deployments) vs observed (Docker) drift
// detection + repair. It executes the same operations module as the queue processor, only ever
// touches containers labelled com.nexbuild.managed=true, and reports every repair as an event.
// Every pass is gated on the Redis reconcile lease (deploy/leader.ts): one sweeper per Docker daemon,
// because this pass plans from the database while inventorying a single daemon.

import type { EngineContainerSummary } from "../docker/types.ts";
import { emitDeploymentEvent } from "../lib/events.ts";
import { joinHostPath } from "../lib/hostpath.ts";
import { RepairBackoff, repairSignature } from "./backoff.ts";
import type { KeyedLock } from "./locks.ts";
import { appDataSubdir, MANAGED_LABEL, ROLE_BACKUP, ROLE_DATA_HELPER, ROLE_LABEL } from "./naming.ts";
import { type DeployerDeps, runAction } from "./operations.ts";
import {
	mapHealth,
	type PlanContainer,
	type PlanDeployment,
	planReconcile,
	planReleaseRouteConvergence,
	type ReconcileAction,
	reconcileReasonText,
} from "./plan.ts";
import {
	adoptPublishedProjects,
	claimDeploymentNode,
	type DeploymentSnapshot,
	listActiveDeploymentIds,
	listDeploymentSnapshots,
	loadRelease,
	setActiveReleaseId,
	setDesiredState,
	touchReconciled,
	writeObserved,
} from "./state.ts";

export interface ReconcilerDeps extends DeployerDeps {
	locks: KeyedLock;
}

export interface ReconcileSummary {
	reason: "boot" | "periodic";
	/** published projects adopted into nb_deployments during this pass (hand-off gap) */
	adopted: number;
	/** rows converged onto nb_projects.active_release_id this pass (lost hand-off enqueue) */
	converged: number;
	/** repairs skipped because that deployment keeps failing (throttled) */
	throttled: number;
	deployments: number;
	containers: number;
	observations: number;
	actions: number;
	drift: number;
	errors: number;
}

export interface ReconcilerOptions {
	intervalMs: number;
	/** consecutive failed repairs of the same signature before throttling (default 5) */
	maxFailures?: number;
	/** throttle window once failing repeatedly (default 10 min) */
	backoffMs?: number;
	/** re-emit an unchanged drift event at most every this many ms */
	driftRepeatMs?: number;
	/** safety cap on container inspects per tick */
	maxInspect?: number;
	now?: () => number;
	/**
	 * Leadership gate consulted before EVERY pass (boot and periodic); false skips the pass. Two
	 * deployers on one Docker daemon must not both sweep: the inventory is the daemon's but the plan is
	 * the database's, so a second sweeper removes the first one's containers as orphans. Absent = a
	 * single instance, which sweeps unconditionally. See deploy/leader.ts.
	 */
	leaderGate?: () => Promise<boolean>;
}

const DEFAULT_DRIFT_REPEAT_MS = 10 * 60_000;
const DEFAULT_MAX_FAILURES = 5;
const DEFAULT_BACKOFF_MS = 10 * 60_000;
const DEFAULT_MAX_INSPECT = 100;

export class Reconciler {
	private readonly deps: ReconcilerDeps;
	private readonly options: Required<Omit<ReconcilerOptions, "now" | "leaderGate">> & { now: () => number };
	private readonly leaderGate: (() => Promise<boolean>) | null;
	private timer: NodeJS.Timeout | null = null;
	private running = false;
	private driftSeen = new Map<string, { signature: string; at: number }>();
	/** per-deployment throttle for repairs that keep failing (queue jobs are never throttled) */
	private readonly repairs: RepairBackoff;

	constructor(deps: ReconcilerDeps, options: ReconcilerOptions) {
		this.deps = deps;
		this.leaderGate = options.leaderGate ?? null;
		this.repairs = new RepairBackoff({
			maxFailures: options.maxFailures ?? DEFAULT_MAX_FAILURES,
			backoffMs: options.backoffMs ?? DEFAULT_BACKOFF_MS,
			now: options.now ?? Date.now,
		});
		this.options = {
			intervalMs: options.intervalMs,
			driftRepeatMs: options.driftRepeatMs ?? DEFAULT_DRIFT_REPEAT_MS,
			maxInspect: options.maxInspect ?? DEFAULT_MAX_INSPECT,
			maxFailures: this.repairs.threshold,
			backoffMs: options.backoffMs ?? DEFAULT_BACKOFF_MS,
			now: options.now ?? Date.now,
		};
	}

	start(): void {
		if (this.timer !== null) return;
		this.timer = setInterval(() => {
			void this.tick();
		}, this.options.intervalMs);
		this.timer.unref?.();
	}

	stop(): void {
		if (this.timer !== null) {
			clearInterval(this.timer);
			this.timer = null;
		}
	}

	/** Non-overlapping periodic tick. */
	async tick(): Promise<void> {
		if (this.running) return;
		this.running = true;
		try {
			await this.runIfLeader("periodic");
		} catch (error) {
			this.deps.log.warn("reconcile tick failed", { error: String(error) });
		} finally {
			this.running = false;
		}
	}

	/**
	 * Ask the leader gate whether this instance may sweep. Any failure counts as "may not": with the
	 * election unresolved we cannot prove we are the only reconciler on this daemon, and skipping a
	 * pass merely delays drift repair while two concurrent sweepers can delete live containers.
	 */
	private async maySweep(reason: "boot" | "periodic"): Promise<boolean> {
		if (this.leaderGate === null) return true;
		let allowed: boolean;
		try {
			allowed = await this.leaderGate();
		} catch (error) {
			this.deps.log.warn("reconcile leader election failed; skipping this pass", {
				reason,
				error: String(error),
			});
			return false;
		}
		if (!allowed) {
			// expected and repeating on a standby: debug, never a warn every interval
			this.deps.log.debug?.("not the reconcile leader; skipping this pass", { reason });
		}
		return allowed;
	}

	/** One pass, but only while this instance holds the reconcile lease. null = the pass was skipped. */
	async runIfLeader(reason: "boot" | "periodic"): Promise<ReconcileSummary | null> {
		if (!(await this.maySweep(reason))) return null;
		return this.runOnce(reason);
	}

	private shouldEmitDrift(deploymentId: string, signature: string): boolean {
		const now = this.options.now();
		const previous = this.driftSeen.get(deploymentId);
		if (
			previous === undefined ||
			previous.signature !== signature ||
			now - previous.at > this.options.driftRepeatMs
		) {
			this.driftSeen.set(deploymentId, { signature, at: now });
			return true;
		}
		return false;
	}

	/** One full pass: inventory -> plan -> write observations/drift -> execute repairs. */
	async runOnce(reason: "boot" | "periodic"): Promise<ReconcileSummary> {
		const deps = this.deps;
		const summary: ReconcileSummary = {
			reason,
			adopted: 0,
			converged: 0,
			throttled: 0,
			deployments: 0,
			containers: 0,
			observations: 0,
			actions: 0,
			drift: 0,
			errors: 0,
		};
		// adoption first: projects the worker published but never handed off become normal rows and are
		// deployed by the container-missing branch below in this same pass
		const adopted = await adoptPublishedProjects(deps.db, deps.env, deps.log);
		summary.adopted = adopted.length;
		for (const item of adopted) {
			await emitDeploymentEvent(
				deps.db,
				deps.events,
				item.projectId,
				"deployment.reconciled",
				{
					deploymentId: item.id,
					action: "adopt",
					ok: true,
					detail: `项目已发布但没有部署记录，自动接管 ${item.containerName}`,
				},
				deps.log,
			);
		}
		const rows = await listDeploymentSnapshots(deps.db);
		summary.deployments = rows.length;
		const byIdBefore = new Map(rows.map((row) => [row.id, row]));
		// Node ownership (clustering). PLANNING still sees every row, so container<->row matching and
		// orphan detection behave exactly as before clustering: a container whose row belongs to another
		// node must not look like an orphan here, otherwise two deployers sharing one Docker daemon would
		// delete each other's containers. Only EXECUTION is scoped — this node repairs and observes what
		// it owns, and competes for unplaced rows through the same atomic claim the queue path uses.
		const nodeId = this.deps.env.nodeId;
		const ownerOf = (deploymentId: string): string | null => byIdBefore.get(deploymentId)?.nodeId ?? null;
		const busy = await listActiveDeploymentIds(deps.db);
		const deployments: PlanDeployment[] = rows.map((row) => ({
			deploymentId: row.id,
			projectId: row.projectId,
			slug: row.slug,
			desiredState: row.desiredState,
			observedState: row.observedState,
			health: row.health,
			activeReleaseId: row.activeReleaseId,
			projectActiveReleaseId: row.projectActiveReleaseId,
			// must byte-match resolveAppDataDir's output (stored as volumeName): describeStorageMismatch
			// compares it against the Source the daemon echoes back, so any separator drift here would
			// make the reconciler recreate every container on each sweep.
			expectedAppDataDir: joinHostPath(this.deps.env.appDataHostDir, appDataSubdir(row.projectId)),
			containerId: row.containerId,
			containerName: row.containerName,
			rowVersion: row.rowVersion,
			busy: busy.has(row.id),
		}));

		// release route safety net (see planReleaseRouteConvergence): converge nb_deployments onto
		// nb_projects BEFORE diffing against Docker, so a lost hand-off enqueue cannot leave a row
		// pointing at a superseded release forever.
		const convergence = planReleaseRouteConvergence(deployments);
		for (const item of convergence) {
			const row = byIdBefore.get(item.deploymentId);
			if (row === undefined) continue;
			try {
				await deps.locks.run(row.id, async () => {
					if (item.kind === "converge-release") {
						await setActiveReleaseId(deps.db, row.id, item.toReleaseId);
					} else {
						await setDesiredState(deps.db, row.id, "offline");
					}
				});
				summary.converged += 1;
				if (this.shouldEmitDrift(item.deploymentId, `route|${item.fromReleaseId}|${item.toReleaseId}`)) {
					await emitDeploymentEvent(
						deps.db,
						deps.events,
						row.projectId,
						"deployment.drift.detected",
						{
							deploymentId: row.id,
							desired: item.toReleaseId === null ? "offline" : `release:${item.toReleaseId}`,
							observed: `release:${item.fromReleaseId ?? "none"}`,
							detail: item.detail,
						},
						deps.log,
					);
				}
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					row.projectId,
					"deployment.reconciled",
					{
						deploymentId: row.id,
						action: item.kind,
						ok: true,
						detail: item.detail,
					},
					deps.log,
				);
				deps.log.warn("converged release route drift", {
					deploymentId: row.id,
					kind: item.kind,
					from: item.fromReleaseId,
					to: item.toReleaseId,
				});
				if (row !== undefined) {
					row.activeReleaseId = item.toReleaseId;
					if (item.kind === "converge-offline") row.desiredState = "offline";
				}
			} catch (error) {
				summary.errors += 1;
				deps.log.warn("release route convergence failed", {
					deploymentId: item.deploymentId,
					error: String(error),
				});
			}
		}

		const summaries = await deps.engine.listContainers({ label: [`${MANAGED_LABEL}=true`], all: true });
		const appSummaries = summaries.filter((summaryItem) => {
			const role = summaryItem.Labels?.[ROLE_LABEL];
			return role !== ROLE_DATA_HELPER && role !== ROLE_BACKUP;
		});
		summary.containers = appSummaries.length;
		const containers: PlanContainer[] = [];
		for (const item of appSummaries.slice(0, this.options.maxInspect)) {
			containers.push(await this.snapshotContainer(item));
		}
		const nowSeconds = Math.floor(this.options.now() / 1000);
		const plan = planReconcile({ deployments, containers, nowSeconds });

		const byId = new Map(rows.map((row) => [row.id, row]));
		for (const observation of plan.observations) {
			// Never observe another node's deployment: its container is not on THIS daemon, so the
			// observation would be a false "missing" and could trigger a pointless repair. An unplaced
			// row is observed only when a container for it actually exists here.
			const observationOwner = ownerOf(observation.deploymentId);
			if (observationOwner !== nodeId && !(observationOwner === null && observation.containerId !== null)) {
				continue;
			}
			const previous = byId.get(observation.deploymentId);
			await writeObserved(deps.db, observation.deploymentId, {
				observedState: observation.observedState,
				health: observation.health,
				containerId: observation.containerId,
				observedReleaseId: observation.observedReleaseId,
				// an observation comes from THIS daemon's inventory, so a container seen here is owned
				// here. This also backfills node_id on rows written before clustering existed.
				...(observation.containerId === null ? {} : { nodeId: deps.env.nodeId }),
				// restart_count is a platform counter (restart actions performed), never Docker's
				// per-container counter — it must not be reset by a reconcile pass
				lastReconciledAt: new Date(),
			});
			summary.observations += 1;
			if (previous !== undefined && previous.observedState !== observation.observedState) {
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					previous.projectId,
					"deployment.observed_state.changed",
					{
						deploymentId: observation.deploymentId,
						from: previous.observedState,
						to: observation.observedState,
						containerId: observation.containerId ?? undefined,
					},
					deps.log,
				);
			}
			if (previous !== undefined && observation.health === "unhealthy" && previous.health !== "unhealthy") {
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					previous.projectId,
					"deployment.health.degraded",
					{
						deploymentId: observation.deploymentId,
						health: observation.health,
						reason: "Docker healthcheck reports unhealthy",
					},
					deps.log,
				);
			}
		}
		// busy rows keep their data but still get a fresh reconcile timestamp for the admin view
		for (const id of busy) {
			await touchReconciled(deps.db, id);
		}

		for (const item of plan.drift) {
			const signature = `${item.desired}|${item.observed}|${item.detail}`;
			if (!this.shouldEmitDrift(item.deploymentId, signature)) continue;
			const row = byId.get(item.deploymentId);
			if (row === undefined) continue;
			summary.drift += 1;
			await emitDeploymentEvent(
				deps.db,
				deps.events,
				row.projectId,
				"deployment.drift.detected",
				{
					deploymentId: item.deploymentId,
					desired: item.desired,
					observed: item.observed,
					detail: item.detail,
				},
				deps.log,
			);
		}

		const repairedIds = new Set<string>();
		for (const action of plan.actions) {
			const row = action.kind === "remove-orphan" ? undefined : byId.get(action.deploymentId);
			// Node scoping. Another node's deployment is never repaired here. An unplaced row is claimed
			// first so exactly one node acts on it — without this, two reconcilers would each build a
			// container for the same project while only one of them holds the app data. remove-orphan has
			// no row and is deliberately left unscoped (see the planning note above).
			if (row !== undefined && ownerOf(row.id) !== nodeId) {
				if (ownerOf(row.id) !== null) continue;
				const claim = await claimDeploymentNode(deps.db, row.id, nodeId, deps.env.nodeCapacity);
				if (claim.state !== "claimed" && claim.state !== "self") {
					if (claim.state === "full") {
						deps.log.warn("unplaced deployment left alone: this node is at capacity", {
							deploymentId: row.id,
							capacity: deps.env.nodeCapacity,
						});
					}
					continue;
				}
			}
			if (row !== undefined) {
				const signature = repairSignature({
					kind: action.kind,
					reason: action.reason,
					desiredState: row.desiredState,
					activeReleaseId: row.activeReleaseId,
					rowVersion: row.rowVersion,
				});
				if (this.repairs.shouldSkip(row.id, signature)) {
					// permanently failing repair: stay quiet until the backoff window elapses
					summary.throttled += 1;
					continue;
				}
				repairedIds.add(row.id);
				try {
					await this.execute(action, byId);
					this.repairs.recordSuccess(row.id);
					summary.actions += 1;
				} catch (error) {
					const outcome = this.repairs.recordFailure(row.id, signature);
					if (outcome.throttledUntil !== null && outcome.failures === this.repairs.threshold) {
						deps.log.error("reconcile repair keeps failing; throttling this deployment", {
							deploymentId: row.id,
							failures: outcome.failures,
							retryAt: new Date(outcome.throttledUntil).toISOString(),
						});
					}
					summary.errors += 1;
					deps.log.warn("reconcile action failed", {
						kind: action.kind,
						deploymentId: row.id,
						failures: outcome.failures,
						error: String(error),
					});
					await emitDeploymentEvent(
						deps.db,
						deps.events,
						row.projectId,
						"deployment.reconciled",
						{
							deploymentId: row.id,
							action: action.kind,
							ok: false,
							detail: String(error).slice(0, 300),
						},
						deps.log,
					);
					continue;
				}
			}
			// orphan cleanup has no deployment row
			if (row === undefined) {
				try {
					await this.execute(action, byId);
					summary.actions += 1;
				} catch (error) {
					summary.errors += 1;
					deps.log.warn("reconcile action failed", { kind: action.kind, error: String(error) });
				}
			}
		}
		// a deployment that needs no repair is healthy: forget its failure history (covers repairs the
		// queue processor performed, and any intent change that made the drift disappear)
		for (const row of rows) {
			if (!repairedIds.has(row.id)) this.repairs.reset(row.id);
		}
		deps.log.info("reconcile pass done", summary);
		return summary;
	}

	private async snapshotContainer(item: EngineContainerSummary): Promise<PlanContainer> {
		const name = (item.Names[0] ?? item.Id.slice(0, 12)).replace(/^\//, "");
		const base: PlanContainer = {
			id: item.Id,
			name,
			state: item.State,
			health: null,
			restartCount: 0,
			labels: item.Labels ?? {},
			createdAt: item.Created,
		};
		try {
			const inspect = await this.deps.engine.inspectContainer(item.Id);
			if (inspect === null) return base;
			return {
				...base,
				state: inspect.State.Status,
				health: mapHealth(inspect.State.Health?.Status),
				restartCount: inspect.RestartCount,
				dataMountType: inspect.Mounts.find((mount) => mount.Destination === "/data")?.Type ?? null,
				dataMountSource: inspect.Mounts.find((mount) => mount.Destination === "/data")?.Source ?? null,
				runtimeNetworkAttached: inspect.NetworkSettings.Networks?.[this.deps.env.runtimeNetwork] !== undefined,
			};
		} catch {
			return base;
		}
	}

	private async execute(action: ReconcileAction, byId: Map<string, DeploymentSnapshot>): Promise<void> {
		const deps = this.deps;
		if (action.kind === "attach-network") {
			// Re-attach a live container the runtime network lost (see plan.ts): cheaper than a
			// recreate and keeps the container id/data. The alias must be restored — the api
			// proxies to the container by that DNS name on this network.
			const row = byId.get(action.deploymentId);
			if (row === undefined) return;
			await deps.locks.run(row.id, async () => {
				await deps.engine.connectNetwork(this.deps.env.runtimeNetwork, action.containerId, {
					aliases: [row.networkAlias ?? action.containerName],
				});
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					row.projectId,
					"deployment.reconciled",
					{
						deploymentId: row.id,
						action: "attach-network",
						ok: true,
						detail: reconcileReasonText(action.reason),
					},
					deps.log,
				);
				deps.log.info("reconcile repaired drift", {
					deploymentId: row.id,
					action: action.kind,
					reason: action.reason,
				});
			});
			return;
		}
		if (action.kind === "remove-orphan") {
			deps.log.warn("removing orphan managed container", {
				container: action.containerName,
				reason: reconcileReasonText(action.reason),
			});
			await deps.engine.removeContainer(action.containerId, { force: true });
			if (action.projectId !== null) {
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					action.projectId,
					"deployment.reconciled",
					{
						deploymentId: "orphan",
						action: "remove-orphan",
						ok: true,
						detail: `${action.containerName}: ${reconcileReasonText(action.reason)}`,
					},
					deps.log,
				);
			}
			return;
		}
		const row = byId.get(action.deploymentId);
		if (row === undefined) return;
		await deps.locks.run(row.id, async () => {
			const releaseId =
				action.kind === "deploy"
					? (action.releaseId ?? row.activeReleaseId)
					: (row.activeReleaseId ?? row.observedReleaseId);
			const release = releaseId === null ? null : await loadRelease(deps.db, releaseId);
			const outcome = await runAction(deps, {
				action:
					action.kind === "deploy"
						? "deploy"
						: action.kind === "start"
							? "start"
							: action.kind === "stop"
								? "stop"
								: "remove",
				snapshot: row,
				release,
				purgeVolume: false,
			});
			await writeObserved(deps.db, row.id, {
				observedState: outcome.observedState,
				observedReleaseId:
					outcome.observedState === "missing" ? null : (release?.releaseId ?? row.observedReleaseId),
				containerId: outcome.containerId,
				// a reconciler-driven first deploy must persist the created container too
				containerName: outcome.containerName ?? row.containerName,
				imageRef: outcome.imageRef ?? row.imageRef,
				imageDigest: outcome.imageDigest ?? row.imageDigest,
				networkAlias: outcome.networkAlias ?? row.networkAlias,
				volumeName: outcome.volumeName,
				health: outcome.health,
				lastError: null,
				restartCount: Math.max(row.restartCount, outcome.restartCount),
				lastReconciledAt: new Date(),
			});
			if (row.desiredState === "deleted") {
				await emitDeploymentEvent(
					deps.db,
					deps.events,
					row.projectId,
					"deployment.observed_state.changed",
					{
						deploymentId: row.id,
						from: row.observedState,
						to: outcome.observedState,
					},
					deps.log,
				);
			}
			await emitDeploymentEvent(
				deps.db,
				deps.events,
				row.projectId,
				"deployment.reconciled",
				{
					deploymentId: row.id,
					action: action.kind,
					ok: true,
					detail: reconcileReasonText(action.reason),
				},
				deps.log,
			);
			deps.log.info("reconcile repaired drift", {
				deploymentId: row.id,
				action: action.kind,
				reason: action.reason,
				observedState: outcome.observedState,
			});
		});
	}
}
