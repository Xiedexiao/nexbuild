// Reconciliation planner (20-deployment.md §2.6): pure diff between the desired state recorded in
// nb_deployments and what Docker actually reports, every 30s by default.
//
// Guarantees encoded here:
//   - only resources labelled com.nexbuild.managed=true are ever planned for an action
//   - unlabelled containers are reported (drift) and never adopted or removed
//   - a deployment with a queued/running operation is left alone (the processor owns it)
//   - a container still serving traffic is never torn down while its replacement is missing
import type { DeploymentDesiredState, DeploymentObservedState } from "@nexbuild/platform-shared";
import { isManaged, RELEASE_SEQ_LABEL, ROLE_APP, ROLE_BACKUP, ROLE_DATA_HELPER } from "./naming.ts";

export type ReconcileReason =
	| "container-missing"
	| "container-stopped"
	| "release-changed"
	| "network-detached"
	| "health-degraded"
	| "offline"
	| "deleted"
	| "stale-release-container"
	| "unknown-project"
	| "storage-changed"
	| "helper";

export interface PlanDeployment {
	deploymentId: string;
	projectId: string;
	slug: string;
	desiredState: DeploymentDesiredState | string;
	observedState: DeploymentObservedState | string;
	health: string;
	activeReleaseId: string | null;
	/** nb_projects.active_release_id — the release route bridge's source of truth */
	projectActiveReleaseId: string | null;
	/** host directory this deployment's app data must be bound from (null = unknown/legacy) */
	expectedAppDataDir?: string | null;
	containerId: string | null;
	containerName: string | null;
	/** nb_deployments.row_version */
	rowVersion: number;
	/** an operation is queued/running for this deployment */
	busy: boolean;
}

export type ReleaseRouteActionKind = "converge-release" | "converge-offline";

export interface ReleaseRouteAction {
	kind: ReleaseRouteActionKind;
	deploymentId: string;
	projectId: string;
	slug: string;
	/** nb_deployments.active_release_id before/after */
	fromReleaseId: string | null;
	toReleaseId: string | null;
	detail: string;
}

/**
 * Safety net for the publish route (20-deployment.md §2.4/§2.5): platform-server converges
 * nb_deployments.active_release_id onto nb_projects.active_release_id when a release is activated,
 * rolled back or taken offline, and enqueues QUEUE_DEPLOY. If that enqueue is lost, the deployment
 * row keeps pointing at the old release forever. The reconciler therefore treats a mismatch as
 * drift and converges the ROW to the project's truth:
 *   - project has an active release, row points elsewhere  -> adopt the project's release id
 *     (desired_state is left untouched, so an intentionally offline app is not resurrected)
 *   - project has NO active release while desired_state=online -> desired_state=offline (the normal
 *     planner then stops the container in the same pass)
 * Busy deployments (queued/running operation) and desired_state=deleted are never touched, so an
 * in-flight deploy is never fought.
 */
export function planReleaseRouteConvergence(deployments: readonly PlanDeployment[]): ReleaseRouteAction[] {
	const actions: ReleaseRouteAction[] = [];
	for (const deployment of deployments) {
		if (deployment.busy) continue;
		if (deployment.desiredState === "deleted") continue;
		const projectRelease = deployment.projectActiveReleaseId;
		if (projectRelease === null) {
			if (deployment.desiredState !== "online") continue;
			actions.push({
				kind: "converge-offline",
				deploymentId: deployment.deploymentId,
				projectId: deployment.projectId,
				slug: deployment.slug,
				fromReleaseId: deployment.activeReleaseId,
				toReleaseId: null,
				detail: "项目已无活动版本（active_release_id 为空），收敛为下线并停止容器",
			});
			continue;
		}
		if (projectRelease === deployment.activeReleaseId) continue;
		actions.push({
			kind: "converge-release",
			deploymentId: deployment.deploymentId,
			projectId: deployment.projectId,
			slug: deployment.slug,
			fromReleaseId: deployment.activeReleaseId,
			toReleaseId: projectRelease,
			detail: `部署行版本（${deployment.activeReleaseId ?? "空"}）与项目活动版本（${projectRelease}）不一致，按项目为准收敛`,
		});
	}
	return actions;
}

export interface PlanContainer {
	id: string;
	name: string;
	state: string;
	health: string | null;
	restartCount: number;
	labels: Record<string, string>;
	/** container creation time, epoch seconds (orphan grace period) */
	createdAt: number;
	/** mount type backing /data: "bind" for current containers, "volume" for pre-migration ones */
	dataMountType?: string | null;
	/** host source of the /data mount (bind) — compared against the expected app data directory */
	dataMountSource?: string | null;
	/** whether the container is attached to the node's runtime network (null/undefined = unknown) */
	runtimeNetworkAttached?: boolean | null;
}

export type ReconcileAction =
	| {
			kind: "deploy";
			deploymentId: string;
			projectId: string;
			slug: string;
			releaseId: string | null;
			reason: ReconcileReason;
	  }
	| {
			kind: "start";
			deploymentId: string;
			projectId: string;
			slug: string;
			containerId: string;
			reason: ReconcileReason;
	  }
	| {
			kind: "attach-network";
			deploymentId: string;
			projectId: string;
			slug: string;
			containerId: string;
			containerName: string;
			reason: ReconcileReason;
	  }
	| { kind: "stop"; deploymentId: string; projectId: string; containerId: string; reason: ReconcileReason }
	| {
			kind: "remove";
			deploymentId: string;
			projectId: string;
			containerId: string;
			slug: string;
			reason: ReconcileReason;
	  }
	| {
			kind: "remove-orphan";
			containerId: string;
			containerName: string;
			projectId: string | null;
			reason: ReconcileReason;
	  };

export interface PlanObservation {
	deploymentId: string;
	observedState: DeploymentObservedState;
	health: "healthy" | "unhealthy" | "starting" | "none";
	containerId: string | null;
	observedReleaseId: string | null;
}

export interface PlanDrift {
	deploymentId: string;
	desired: string;
	observed: string;
	detail: string;
}

export interface PlanResult {
	actions: ReconcileAction[];
	observations: PlanObservation[];
	drift: PlanDrift[];
	/** managed containers that do not belong to any known deployment and were reported only */
	unmanaged: string[];
}

/**
 * Why a running container must be recreated for storage reasons, or null when its /data is backed by
 * the expected host directory. Covers both a legacy docker volume and a bind from a stale path (the
 * pre-hash uuid-prefix directory, or a project whose data directory was renamed).
 */
export function describeStorageMismatch(
	container: Pick<PlanContainer, "dataMountType" | "dataMountSource">,
	expectedDir: string | null,
): string | null {
	if (container.dataMountType === "volume") {
		return "容器仍挂载 docker 卷而非 deploy/data/apps 宿主目录，按新存储布局重建";
	}
	if (container.dataMountType !== "bind") return null;
	const source = container.dataMountSource ?? null;
	if (expectedDir === null || source === null || source === "") return null;
	if (source === expectedDir) return null;
	return `应用数据挂载目录不一致（容器 ${source} ≠ 期望 ${expectedDir}），重建到当前目录`;
}

/** Container state -> observed deployment state (Docker truth, not platform intent). */
export function mapObservedState(state: string): DeploymentObservedState {
	switch (state) {
		case "running":
			return "running";
		case "restarting":
			// the restart policy is cycling the container: it exists but is not serving
			return "failed";
		case "created":
		case "exited":
		case "paused":
			return "stopped";
		case "dead":
		case "removing":
			return "failed";
		default:
			return "unknown";
	}
}

/** Docker health string -> DeploymentDto health union. */
export function mapHealth(health: string | null | undefined): "healthy" | "unhealthy" | "starting" | "none" {
	if (health === "healthy" || health === "unhealthy" || health === "starting") return health;
	return "none";
}

export const ORPHAN_GRACE_SECONDS = 300;

function containerRole(labels: Record<string, string>): string {
	return labels["com.nexbuild.role"] ?? ROLE_APP;
}

function projectIdOf(labels: Record<string, string>): string | null {
	const value = labels["com.nexbuild.project"];
	return value === undefined || value === "" ? null : value;
}

function releaseIdOf(labels: Record<string, string>): string | null {
	const value = labels["com.nexbuild.release"];
	return value === undefined || value === "" ? null : value;
}

/**
 * Diff one tick of desired (DB) vs observed (Docker).
 * `nowSeconds` anchors the orphan grace period; `runtimeManaged` marks containers whose labels are
 * ours, everything else is reported but never acted on.
 */
export function planReconcile(input: {
	deployments: readonly PlanDeployment[];
	containers: readonly PlanContainer[];
	nowSeconds: number;
	orphanGraceSeconds?: number;
}): PlanResult {
	const actions: ReconcileAction[] = [];
	const observations: PlanObservation[] = [];
	const drift: PlanDrift[] = [];
	const unmanaged: string[] = [];
	const grace = input.orphanGraceSeconds ?? ORPHAN_GRACE_SECONDS;

	const byName = new Map<string, PlanContainer>();
	for (const container of input.containers) {
		const name = container.name.replace(/^\//, "");
		if (!isManaged(container.labels)) {
			unmanaged.push(name);
			continue;
		}
		const role = containerRole(container.labels);
		if (role === ROLE_DATA_HELPER || role === ROLE_BACKUP) continue; // short-lived deployer helpers
		byName.set(name, container);
	}

	const claimedContainerIds = new Set<string>();
	for (const deployment of input.deployments) {
		const container = deployment.containerName === null ? undefined : byName.get(deployment.containerName);
		if (deployment.busy) {
			// an operation is in flight: report nothing, touch nothing
			if (container !== undefined) claimedContainerIds.add(container.id);
			continue;
		}
		if (container === undefined) {
			observations.push({
				deploymentId: deployment.deploymentId,
				observedState: "missing",
				health: "none",
				containerId: null,
				observedReleaseId: null,
			});
			if (deployment.desiredState === "online") {
				actions.push({
					kind: "deploy",
					deploymentId: deployment.deploymentId,
					projectId: deployment.projectId,
					slug: deployment.slug,
					releaseId: deployment.activeReleaseId,
					reason: "container-missing",
				});
				drift.push({
					deploymentId: deployment.deploymentId,
					desired: String(deployment.desiredState),
					observed: "missing",
					detail: "容器不存在，计划重新部署",
				});
			}
			continue;
		}

		claimedContainerIds.add(container.id);
		const observedState = mapObservedState(container.state);
		const health = mapHealth(container.health);
		observations.push({
			deploymentId: deployment.deploymentId,
			observedState,
			health,
			containerId: container.id,
			observedReleaseId: releaseIdOf(container.labels),
		});

		const containerRelease = releaseIdOf(container.labels);
		const desiredRelease = deployment.activeReleaseId;

		if (deployment.desiredState === "online") {
			const storageMismatch = describeStorageMismatch(container, deployment.expectedAppDataDir ?? null);
			if (storageMismatch !== null) {
				// the container's /data is a docker volume (pre-migration) or a bind from a DIFFERENT host
				// directory (e.g. the pre-hash {uuid-prefix} name) — recreate it on the current path
				actions.push({
					kind: "deploy",
					deploymentId: deployment.deploymentId,
					projectId: deployment.projectId,
					slug: deployment.slug,
					releaseId: desiredRelease,
					reason: "storage-changed",
				});
				drift.push({
					deploymentId: deployment.deploymentId,
					desired: "online",
					observed: container.state,
					detail: storageMismatch,
				});
				continue;
			}
			if (container.state === "running") {
				if (desiredRelease !== null && containerRelease !== null && containerRelease !== desiredRelease) {
					actions.push({
						kind: "deploy",
						deploymentId: deployment.deploymentId,
						projectId: deployment.projectId,
						slug: deployment.slug,
						releaseId: desiredRelease,
						reason: "release-changed",
					});
					drift.push({
						deploymentId: deployment.deploymentId,
						desired: "online",
						observed: "running",
						detail: `容器运行的是旧版本（${containerRelease}），目标版本 ${desiredRelease}`,
					});
				} else if (container.runtimeNetworkAttached === false) {
					// Running + healthy in Docker's eyes but unreachable: the runtime network was deleted
					// under the container (docker network rm -f, or a network recreate that did not adopt
					// live endpoints). The api proxies to the container by DNS name ON that network, so a
					// detached container 502s/ENOTFOUNDs forever while every healthcheck stays green —
					// re-attach it instead of recreating (no restart, data and container id preserved).
					actions.push({
						kind: "attach-network",
						deploymentId: deployment.deploymentId,
						projectId: deployment.projectId,
						slug: deployment.slug,
						containerId: container.id,
						containerName: container.name,
						reason: "network-detached",
					});
					drift.push({
						deploymentId: deployment.deploymentId,
						desired: "online",
						observed: "running",
						detail: "容器运行中但已脱离运行时网络，平台无法按容器名反代，自动重新接入",
					});
				} else if (health === "unhealthy") {
					drift.push({
						deploymentId: deployment.deploymentId,
						desired: "online",
						observed: "unhealthy",
						detail: "容器健康检查失败，等待 Docker 重启策略或人工重部署",
					});
				}
			} else if (container.state === "created" || container.state === "exited" || container.state === "paused") {
				// §2.6/§5.5: a stopped container IS drift — report it next to the repair, like every other
				// drift class (the repeat memory keeps it from firing every 30s while it stays stopped)
				drift.push({
					deploymentId: deployment.deploymentId,
					desired: "online",
					observed: container.state === "created" ? "created" : "stopped",
					detail: `容器未运行（${container.state}），按期望状态自动启动`,
				});
				actions.push({
					kind: "start",
					deploymentId: deployment.deploymentId,
					projectId: deployment.projectId,
					slug: deployment.slug,
					containerId: container.id,
					reason: "container-stopped",
				});
			} else if (container.state === "dead" || container.state === "removing") {
				actions.push({
					kind: "deploy",
					deploymentId: deployment.deploymentId,
					projectId: deployment.projectId,
					slug: deployment.slug,
					releaseId: desiredRelease,
					reason: "container-missing",
				});
			}
			continue;
		}

		if (deployment.desiredState === "offline" && container.state === "running") {
			actions.push({
				kind: "stop",
				deploymentId: deployment.deploymentId,
				projectId: deployment.projectId,
				containerId: container.id,
				reason: "offline",
			});
			continue;
		}

		if (deployment.desiredState === "deleted") {
			actions.push({
				kind: "remove",
				deploymentId: deployment.deploymentId,
				projectId: deployment.projectId,
				containerId: container.id,
				slug: deployment.slug,
				reason: "deleted",
			});
		}
	}

	// containers labelled as managed apps that no deployment claims
	for (const [name, container] of byName) {
		if (claimedContainerIds.has(container.id)) continue;
		const projectId = projectIdOf(container.labels);
		const known = input.deployments.some((deployment) => deployment.projectId === projectId);
		if (known) {
			// a stale container from an older release: only removed when the project's current
			// container is already running, so traffic is never dropped for a cleanup
			const owner = input.deployments.find((deployment) => deployment.projectId === projectId);
			const serving =
				owner?.containerName !== null && owner?.containerName !== undefined
					? byName.get(owner.containerName)?.state === "running"
					: false;
			if (serving) {
				actions.push({
					kind: "remove-orphan",
					containerId: container.id,
					containerName: name,
					projectId,
					reason: "stale-release-container",
				});
			} else {
				drift.push({
					deploymentId: owner?.deploymentId ?? "unknown",
					desired: String(owner?.desiredState ?? "online"),
					observed: container.state,
					detail: `发现无对应版本的残留容器 ${name}，当前容器未运行，暂不清理`,
				});
			}
			continue;
		}
		if (input.nowSeconds - container.createdAt < grace) continue; // let a just-created container settle
		actions.push({
			kind: "remove-orphan",
			containerId: container.id,
			containerName: name,
			projectId,
			reason: "unknown-project",
		});
	}

	return { actions, observations, drift, unmanaged };
}

/**
 * Containers of the same project that belong to an older release and must be retired after a new
 * release is running (20-deployment.md §2.2: one container per project). Only managed app containers
 * are considered; the freshly deployed container is always kept. Used by the deploy path (immediate
 * retirement) and mirrored by the periodic sweep in planReconcile.
 */
export function selectSupersededContainers(
	containers: readonly PlanContainer[],
	input: { projectId: string; releaseSeq: number; keepContainerId: string | null },
): PlanContainer[] {
	return containers.filter((container) => {
		if (!isManaged(container.labels)) return false;
		const role = containerRole(container.labels);
		if (role !== ROLE_APP && role !== "") return false;
		if (projectIdOf(container.labels) !== input.projectId) return false;
		if (input.keepContainerId !== null && container.id === input.keepContainerId) return false;
		const seq = container.labels[RELEASE_SEQ_LABEL];
		if (seq === String(input.releaseSeq)) return false;
		return true;
	});
}

/** Human-readable reason for logs and deployment.reconciled payloads. */
export function reconcileReasonText(reason: ReconcileReason): string {
	switch (reason) {
		case "container-missing":
			return "容器缺失，自动重新部署";
		case "container-stopped":
			return "容器已停止，自动启动";
		case "release-changed":
			return "期望版本已切换，重建容器";
		case "network-detached":
			return "容器已脱离运行时网络，重新接入";
		case "health-degraded":
			return "健康检查异常";
		case "offline":
			return "期望状态为下线，停止容器";
		case "deleted":
			return "部署已删除，移除容器";
		case "stale-release-container":
			return "历史版本容器残留，清理";
		case "unknown-project":
			return "无对应部署记录的托管容器，清理";
		case "storage-changed":
			return "应用数据存储布局变更（卷 → 宿主目录），重建容器";
		case "helper":
			return "部署器辅助容器";
	}
}
