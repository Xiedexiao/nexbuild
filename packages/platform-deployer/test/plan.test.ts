import { describe, expect, test } from "vitest";
import { MANAGED_LABEL, PROJECT_LABEL, RELEASE_LABEL, ROLE_LABEL } from "../src/deploy/naming.ts";
import {
	describeStorageMismatch,
	mapObservedState,
	type PlanContainer,
	type PlanDeployment,
	planReconcile,
	planReleaseRouteConvergence,
	selectSupersededContainers,
} from "../src/deploy/plan.ts";

const projectId = "01a0a513-1233-7b05-b4df-15d8d21bdd04";
const releaseOld = "01a0a513-0000-0000-0000-000000000001";
const releaseNew = "01a0a513-0000-0000-0000-000000000002";

function deployment(overrides: Partial<PlanDeployment> = {}): PlanDeployment {
	return {
		deploymentId: "dep-1",
		projectId,
		slug: "demo",
		desiredState: "online",
		observedState: "running",
		health: "healthy",
		activeReleaseId: releaseNew,
		projectActiveReleaseId: releaseNew,
		containerId: "cid-1",
		containerName: "nb-app-demo-r2",
		rowVersion: 1,
		busy: false,
		...overrides,
	};
}

function container(overrides: Partial<PlanContainer> = {}): PlanContainer {
	return {
		id: "cid-1",
		name: "nb-app-demo-r2",
		state: "running",
		health: "healthy",
		restartCount: 0,
		labels: {
			[MANAGED_LABEL]: "true",
			[PROJECT_LABEL]: projectId,
			[RELEASE_LABEL]: releaseNew,
			[ROLE_LABEL]: "app",
		},
		createdAt: 1_700_000_000,
		...overrides,
	};
}

const NOW = 1_700_000_100;

describe("mapObservedState", () => {
	test("maps docker states onto the frozen observed-state vocabulary", () => {
		expect(mapObservedState("running")).toBe("running");
		expect(mapObservedState("restarting")).toBe("failed");
		expect(mapObservedState("exited")).toBe("stopped");
		expect(mapObservedState("created")).toBe("stopped");
		expect(mapObservedState("dead")).toBe("failed");
		expect(mapObservedState("weird")).toBe("unknown");
	});
});

describe("planReconcile", () => {
	test("no drift: a healthy running container produces observations but no actions", () => {
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [container({ health: "healthy" })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([]);
		expect(plan.drift).toEqual([]);
		expect(plan.observations).toEqual([
			{
				deploymentId: "dep-1",
				observedState: "running",
				health: "healthy",
				containerId: "cid-1",
				observedReleaseId: releaseNew,
			},
		]);
	});

	test("repairs a container that a human stopped (spec §5.5)", () => {
		const plan = planReconcile({
			deployments: [deployment({ observedState: "stopped" })],
			containers: [container({ state: "exited", health: null })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([
			{
				kind: "start",
				deploymentId: "dep-1",
				projectId,
				slug: "demo",
				containerId: "cid-1",
				reason: "container-stopped",
			},
		]);
		expect(plan.observations[0]?.observedState).toBe("stopped");
	});

	test("re-deploys when the container serves an older release", () => {
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [container({ labels: { ...container().labels, [RELEASE_LABEL]: releaseOld } })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([
			{
				kind: "deploy",
				deploymentId: "dep-1",
				projectId,
				slug: "demo",
				releaseId: releaseNew,
				reason: "release-changed",
			},
		]);
		expect(plan.drift[0]?.detail).toContain("旧版本");
	});

	test("re-attaches a running container that lost the runtime network (no recreate)", () => {
		// 网络被强删后容器仍 running+healthy，但 api 按容器名反代不可达；计划重接而非重建
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [container({ runtimeNetworkAttached: false })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([
			{
				kind: "attach-network",
				deploymentId: "dep-1",
				projectId,
				slug: "demo",
				containerId: "cid-1",
				containerName: "nb-app-demo-r2",
				reason: "network-detached",
			},
		]);
		expect(plan.drift[0]?.detail).toContain("脱离运行时网络");
		// 已接入（true）或未知（旧容器未上报）都不动作：保持向后兼容
		for (const attached of [true, undefined]) {
			const quiet = planReconcile({
				deployments: [deployment()],
				containers: [container({ runtimeNetworkAttached: attached })],
				nowSeconds: NOW,
			});
			expect(quiet.actions).toEqual([]);
		}
	});

	test("re-deploys when the container disappeared while desired=online", () => {
		const plan = planReconcile({ deployments: [deployment()], containers: [], nowSeconds: NOW });
		expect(plan.actions[0]).toMatchObject({ kind: "deploy", reason: "container-missing" });
		expect(plan.observations[0]?.observedState).toBe("missing");
	});

	test("offline stops a running container and otherwise only observes", () => {
		const running = planReconcile({
			deployments: [deployment({ desiredState: "offline" })],
			containers: [container()],
			nowSeconds: NOW,
		});
		expect(running.actions).toEqual([
			{ kind: "stop", deploymentId: "dep-1", projectId, containerId: "cid-1", reason: "offline" },
		]);
		const alreadyStopped = planReconcile({
			deployments: [deployment({ desiredState: "offline", observedState: "stopped" })],
			containers: [container({ state: "exited" })],
			nowSeconds: NOW,
		});
		expect(alreadyStopped.actions).toEqual([]);
		expect(alreadyStopped.observations[0]?.observedState).toBe("stopped");
	});

	test("deleted removes the container", () => {
		const plan = planReconcile({
			deployments: [deployment({ desiredState: "deleted" })],
			containers: [container()],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([
			{ kind: "remove", deploymentId: "dep-1", projectId, containerId: "cid-1", slug: "demo", reason: "deleted" },
		]);
	});

	test("leaves a deployment alone while an operation is in flight", () => {
		const plan = planReconcile({
			deployments: [deployment({ busy: true })],
			containers: [container({ state: "exited", health: null })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([]);
		expect(plan.observations).toEqual([]);
	});

	test("reports unlabelled containers without ever adopting them", () => {
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [container(), container({ id: "cid-foreign", name: "some-other-container", labels: {} })],
			nowSeconds: NOW,
		});
		expect(plan.unmanaged).toEqual(["some-other-container"]);
		expect(plan.actions).toEqual([]);
	});

	test("ignores deployer helper containers", () => {
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [
				container(),
				container({
					id: "cid-helper",
					name: "nb-data-01a0a513-x",
					labels: { [MANAGED_LABEL]: "true", [PROJECT_LABEL]: projectId, [ROLE_LABEL]: "data-helper" },
				}),
			],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([]);
		expect(plan.unmanaged).toEqual([]);
	});

	test("removes a stale release container only while the current one is running", () => {
		const current = container();
		const stale = container({
			id: "cid-old",
			name: "nb-app-demo-r1",
			labels: { ...current.labels, [RELEASE_LABEL]: releaseOld },
		});
		const serving = planReconcile({ deployments: [deployment()], containers: [current, stale], nowSeconds: NOW });
		expect(serving.actions).toEqual([
			{
				kind: "remove-orphan",
				containerId: "cid-old",
				containerName: "nb-app-demo-r1",
				projectId,
				reason: "stale-release-container",
			},
		]);

		const notServing = planReconcile({
			deployments: [deployment({ observedState: "stopped" })],
			containers: [container({ state: "exited" }), stale],
			nowSeconds: NOW,
		});
		expect(notServing.actions.some((action) => action.kind === "remove-orphan")).toBe(false);
		expect(notServing.drift.some((item) => item.detail.includes("残留容器"))).toBe(true);
	});

	test("cleans up managed containers of deleted projects after the grace period", () => {
		const orphan = container({ id: "cid-gone", name: "nb-app-gone-r1", createdAt: NOW - 3600 });
		const plan = planReconcile({ deployments: [], containers: [orphan], nowSeconds: NOW });
		expect(plan.actions).toEqual([
			{
				kind: "remove-orphan",
				containerId: "cid-gone",
				containerName: "nb-app-gone-r1",
				projectId,
				reason: "unknown-project",
			},
		]);

		const fresh = planReconcile({
			deployments: [],
			containers: [container({ id: "cid-new", name: "nb-app-new-r1", createdAt: NOW - 10 })],
			nowSeconds: NOW,
		});
		expect(fresh.actions).toEqual([]);
	});

	test("flags unhealthy containers as drift without restarting them", () => {
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [container({ health: "unhealthy" })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([]);
		expect(plan.drift).toHaveLength(1);
		expect(plan.observations[0]?.health).toBe("unhealthy");
	});
});

describe("selectSupersededContainers", () => {
	const seqLabels = (seq: number) => ({ ...container().labels, "com.nexbuild.release_seq": String(seq) });

	test("retires every older release container of the same project, keeps the new one", () => {
		const current = container({ id: "cid-r2", name: "nb-app-demo-r2", labels: seqLabels(2) });
		const stale = container({ id: "cid-r1", name: "nb-app-demo-r1", labels: seqLabels(1) });
		const survivors = selectSupersededContainers([current, stale], {
			projectId,
			releaseSeq: 2,
			keepContainerId: current.id,
		});
		expect(survivors.map((item) => item.name)).toEqual(["nb-app-demo-r1"]);
	});

	test("ignores other projects, helper containers and unlabelled containers", () => {
		const other = container({
			id: "cid-other",
			name: "nb-app-other-r1",
			labels: { ...seqLabels(1), [PROJECT_LABEL]: "01a0b999-0000-7000-8000-000000000000" },
		});
		const helper = container({
			id: "cid-helper",
			name: "nb-data-x",
			labels: { ...seqLabels(1), [ROLE_LABEL]: "data-helper" },
		});
		const foreign = container({ id: "cid-foreign", name: "someone-elses", labels: {} });
		const survivors = selectSupersededContainers([other, helper, foreign], {
			projectId,
			releaseSeq: 2,
			keepContainerId: null,
		});
		expect(survivors).toEqual([]);
	});

	test("also retires containers without a release_seq label (pre-v3 leftovers)", () => {
		const legacy = container({ id: "cid-legacy", name: "nb-app-demo-r0", labels: { ...container().labels } });
		const survivors = selectSupersededContainers([legacy], { projectId, releaseSeq: 1, keepContainerId: null });
		expect(survivors.map((item) => item.name)).toEqual(["nb-app-demo-r0"]);
	});
});

describe("planReleaseRouteConvergence", () => {
	const route = (overrides: Partial<PlanDeployment> = {}): PlanDeployment => ({ ...deployment(), ...overrides });

	test("adopts the project's release when the deployment row lags behind", () => {
		const actions = planReleaseRouteConvergence([
			route({ activeReleaseId: releaseOld, projectActiveReleaseId: releaseNew }),
		]);
		expect(actions).toHaveLength(1);
		expect(actions[0]).toMatchObject({
			kind: "converge-release",
			deploymentId: "dep-1",
			fromReleaseId: releaseOld,
			toReleaseId: releaseNew,
		});
	});

	test("converges to offline when the project has no active release", () => {
		const actions = planReleaseRouteConvergence([
			route({ activeReleaseId: releaseOld, projectActiveReleaseId: null, desiredState: "online" }),
		]);
		expect(actions[0]).toMatchObject({ kind: "converge-offline", toReleaseId: null });
	});

	test("is a no-op when both sides already agree", () => {
		expect(
			planReleaseRouteConvergence([route({ activeReleaseId: releaseNew, projectActiveReleaseId: releaseNew })]),
		).toEqual([]);
		// already offline with no project release: nothing to do
		expect(
			planReleaseRouteConvergence([
				route({ activeReleaseId: null, projectActiveReleaseId: null, desiredState: "offline" }),
			]),
		).toEqual([]);
	});

	test("never fights an in-flight deploy or a deletion", () => {
		expect(
			planReleaseRouteConvergence([
				route({ activeReleaseId: releaseOld, projectActiveReleaseId: releaseNew, busy: true }),
			]),
		).toEqual([]);
		expect(
			planReleaseRouteConvergence([
				route({ activeReleaseId: releaseOld, projectActiveReleaseId: releaseNew, desiredState: "deleted" }),
			]),
		).toEqual([]);
	});

	test("does not resurrect an intentionally offline app that still has an active release", () => {
		const actions = planReleaseRouteConvergence([
			route({ desiredState: "offline", activeReleaseId: releaseOld, projectActiveReleaseId: releaseNew }),
		]);
		expect(actions).toHaveLength(1);
		expect(actions[0]?.kind).toBe("converge-release"); // pointer converges, desired_state stays offline
	});
});

describe("storage migration drift", () => {
	test("recreates a container that still mounts a docker volume at /data", () => {
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [container({ dataMountType: "volume" })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([
			{
				kind: "deploy",
				deploymentId: "dep-1",
				projectId,
				slug: "demo",
				releaseId: releaseNew,
				reason: "storage-changed",
			},
		]);
		expect(plan.drift[0]?.detail).toContain("deploy/data/apps");
	});

	test("leaves a bind-mounted container alone", () => {
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [container({ dataMountType: "bind" })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([]);
		expect(plan.drift).toEqual([]);
	});

	test("an offline deployment is converged by the stop path, not by a storage redeploy", () => {
		const plan = planReconcile({
			deployments: [deployment({ desiredState: "offline" })],
			containers: [container({ dataMountType: "volume" })],
			nowSeconds: NOW,
		});
		expect(plan.actions.map((action) => action.kind)).toEqual(["stop"]);
	});
});

describe("storage drift by bind source path", () => {
	const expectedDir = "/host/deploy/data/apps/3f9c1d0ab7e24518";

	test("recreates a container whose /data binds a different host directory", () => {
		const plan = planReconcile({
			deployments: [deployment({ expectedAppDataDir: expectedDir })],
			containers: [container({ dataMountType: "bind", dataMountSource: "/host/deploy/data/apps/01a0a7ce" })],
			nowSeconds: NOW,
		});
		expect(plan.actions[0]).toMatchObject({ kind: "deploy", reason: "storage-changed" });
		expect(plan.drift[0]?.detail).toContain("01a0a7ce");
		expect(plan.drift[0]?.detail).toContain(expectedDir);
	});

	test("leaves a container bound to the expected directory alone", () => {
		const plan = planReconcile({
			deployments: [deployment({ expectedAppDataDir: expectedDir })],
			containers: [container({ dataMountType: "bind", dataMountSource: expectedDir })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([]);
	});

	test("describeStorageMismatch only fires for volume mounts and mismatching binds", () => {
		expect(describeStorageMismatch({ dataMountType: "volume", dataMountSource: null }, expectedDir)).toContain(
			"docker 卷",
		);
		expect(describeStorageMismatch({ dataMountType: "bind", dataMountSource: expectedDir }, expectedDir)).toBeNull();
		expect(describeStorageMismatch({ dataMountType: "bind", dataMountSource: "/old/dir" }, expectedDir)).toContain(
			"不一致",
		);
		// unknown expectations never trigger a redeploy loop
		expect(describeStorageMismatch({ dataMountType: "bind", dataMountSource: "/old/dir" }, null)).toBeNull();
		expect(describeStorageMismatch({ dataMountType: "bind", dataMountSource: null }, expectedDir)).toBeNull();
	});
});

describe("stopped-container drift reporting (§2.6 / §5.5)", () => {
	test("emits drift.detected alongside the start repair", () => {
		const plan = planReconcile({
			deployments: [deployment({ observedState: "stopped" })],
			containers: [container({ state: "exited", health: null })],
			nowSeconds: NOW,
		});
		expect(plan.actions).toEqual([
			{
				kind: "start",
				deploymentId: "dep-1",
				projectId,
				slug: "demo",
				containerId: "cid-1",
				reason: "container-stopped",
			},
		]);
		expect(plan.drift).toEqual([
			{
				deploymentId: "dep-1",
				desired: "online",
				observed: "stopped",
				detail: "容器未运行（exited），按期望状态自动启动",
			},
		]);
	});

	test("reports observed=created for a container that never started", () => {
		const plan = planReconcile({
			deployments: [deployment({ observedState: "stopped" })],
			containers: [container({ state: "created", health: null })],
			nowSeconds: NOW,
		});
		expect(plan.drift[0]).toMatchObject({ desired: "online", observed: "created" });
	});

	test("a running container produces no drift", () => {
		const plan = planReconcile({
			deployments: [deployment()],
			containers: [container()],
			nowSeconds: NOW,
		});
		expect(plan.drift).toEqual([]);
	});
});
