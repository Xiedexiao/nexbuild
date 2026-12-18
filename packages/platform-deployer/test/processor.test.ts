import { existsSync } from "node:fs";
import { describe, expect, test } from "vitest";
import type { ActionOutcome, DeployerDeps } from "../src/deploy/operations.ts";
import { removeDeployment, resolveContainerName, stopDeployment } from "../src/deploy/operations.ts";
import { buildObservedPatch, desiredStateForAction } from "../src/deploy/processor.ts";
import type { DeploymentSnapshot, ReleaseSnapshot } from "../src/deploy/state.ts";

const projectId = "01a0b513-1233-7b05-b4df-15d8d21bdd04";
const releaseId = "01a0b513-4574-722b-8494-df047e8a574d";
/** the deployer node running the action; stamped onto nb_deployments.node_id */
const NODE = "node-a";

/** Row as it looks during a project's FIRST deploy: nothing has been observed yet. */
function firstDeploySnapshot(overrides: Partial<DeploymentSnapshot> = {}): DeploymentSnapshot {
	return {
		id: "dep-1",
		projectId,
		slug: "e2e-smoke",
		projectName: "E2E",
		desiredState: "online",
		observedState: "missing",
		activeReleaseId: releaseId,
		projectActiveReleaseId: releaseId,
		observedReleaseId: null,
		containerId: null,
		containerName: null,
		imageRef: null,
		imageDigest: null,
		networkName: "nexbuild_runtime",
		networkAlias: null,
		nodeId: null,
		volumeName: null,
		health: "none",
		lastError: null,
		restartCount: 0,
		rowVersion: 1,
		...overrides,
	};
}

const release: ReleaseSnapshot = {
	releaseId,
	projectId,
	releaseSeq: 1,
	version: "v1",
	state: "active",
	artifactPath: `/data/releases/${projectId}/1`,
	artifactKind: "static",
};

function outcome(overrides: Partial<ActionOutcome> = {}): ActionOutcome {
	return {
		result: {},
		observedState: "running",
		health: "healthy",
		containerId: "cid-new",
		containerName: "nb-app-e2e-smoke-r1",
		imageRef: "nexbuild-app/e2e-smoke:r1",
		imageDigest: "sha256:abc",
		// nb_deployments.network_alias holds the runtime-network DNS alias (= container name); the
		// address is docker-assigned and no longer recorded here
		networkAlias: "nb-app-e2e-smoke-r1",
		volumeName: "nb-app-01a0b513-data",
		restartCount: 0,
		...overrides,
	};
}

describe("buildObservedPatch", () => {
	// Regression: the first deploy used to write `containerName: snapshot.containerName` (null),
	// leaving nb_deployments.container_name NULL for every row — /apps/{slug} then answered 503
	// APP_OFFLINE and the admin log view had no container to read.
	test("persists the created container name on a first deploy", () => {
		const patch = buildObservedPatch({
			outcome: outcome(),
			snapshot: firstDeploySnapshot(),
			release,
			nodeId: NODE,
		});
		expect(patch.containerName).toBe("nb-app-e2e-smoke-r1");
		// the node that ran the action owns the container it just created
		expect(patch.nodeId).toBe(NODE);
		expect(patch.containerId).toBe("cid-new");
		expect(patch.observedState).toBe("running");
		expect(patch.health).toBe("healthy");
		expect(patch.observedReleaseId).toBe(releaseId);
		expect(patch.networkAlias).toBe("nb-app-e2e-smoke-r1");
		expect(patch.volumeName).toBe("nb-app-01a0b513-data");
	});

	test("keeps the outcome name for restart/redeploy of an existing row", () => {
		const snapshot = firstDeploySnapshot({
			containerName: "nb-app-e2e-smoke-r1",
			containerId: "cid-old",
			observedState: "running",
			health: "healthy",
			restartCount: 1,
		});
		const patch = buildObservedPatch({
			outcome: outcome({ containerId: "cid-recreated", containerName: "nb-app-e2e-smoke-r1", restartCount: 1 }),
			snapshot,
			release,
			nodeId: NODE,
		});
		expect(patch.containerName).toBe("nb-app-e2e-smoke-r1");
		expect(patch.containerId).toBe("cid-recreated");
		expect(patch.restartCount).toBe(1);
	});

	test("falls back to the row name when an outcome has none (stop on a missing container)", () => {
		const snapshot = firstDeploySnapshot({
			containerName: "nb-app-e2e-smoke-r1",
			containerId: "cid-1",
			nodeId: "node-prev",
		});
		const patch = buildObservedPatch({
			outcome: outcome({ containerId: null, containerName: null, observedState: "missing", health: "none" }),
			snapshot,
			release,
			nodeId: NODE,
		});
		// the container is gone but its app data may still sit on the previous node's disk: keep that
		// owner recorded, or a scheduler could place the project on a node holding no data
		expect(patch.nodeId).toBe("node-prev");
		expect(patch.containerName).toBe("nb-app-e2e-smoke-r1");
		expect(patch.observedReleaseId).toBeNull();
		expect(patch.lastError).toBeNull();
	});

	test("a FAILED first deploy still records the container it was about", () => {
		const patch = buildObservedPatch({
			outcome: outcome(),
			snapshot: firstDeploySnapshot(),
			release,
			nodeId: NODE,
		});
		expect(patch.containerName).toBe("nb-app-e2e-smoke-r1");
	});

	test("keeps the platform restart counter monotonic", () => {
		const snapshot = firstDeploySnapshot({ restartCount: 3 });
		const patch = buildObservedPatch({
			outcome: outcome({ restartCount: 0 }),
			snapshot,
			release,
			nodeId: NODE,
		});
		expect(patch.restartCount).toBe(3);
	});
});

describe("desiredStateForAction", () => {
	test("maps actions onto the frozen desired_state vocabulary", () => {
		expect(desiredStateForAction("deploy")).toBe("online");
		expect(desiredStateForAction("restart")).toBe("online");
		expect(desiredStateForAction("start")).toBe("online");
		expect(desiredStateForAction("backup")).toBe("online");
		expect(desiredStateForAction("stop")).toBe("offline");
		expect(desiredStateForAction("remove")).toBe("deleted");
	});
});

describe("resolveContainerName", () => {
	const snapshotWithoutName = { slug: "e2e-smoke", containerName: null };

	test("derives nb-app-{slug}-r{seq} when container_name is NULL", () => {
		expect(resolveContainerName(snapshotWithoutName, release)).toBe("nb-app-e2e-smoke-r1");
	});

	test("prefers the recorded name and tolerates a missing release", () => {
		expect(resolveContainerName({ slug: "e2e-smoke", containerName: "nb-app-e2e-smoke-r7" }, release)).toBe(
			"nb-app-e2e-smoke-r7",
		);
		expect(resolveContainerName(snapshotWithoutName, null)).toBeNull();
		expect(resolveContainerName({ slug: "e2e-smoke", containerName: "" }, null)).toBeNull();
	});
});

/**
 * Regression (D5 defect b): stop/remove read `snapshot.containerName` with no fallback, so a row
 * written before container_name was persisted (or by a failed first deploy) turned offline into a
 * silent no-op — observedState="missing" while the container kept running.
 */
describe("stop/remove resolve the container by derived name", () => {
	const snapshot: DeploymentSnapshot = {
		...snapshotWithoutNameForStop(),
	};

	function snapshotWithoutNameForStop(): DeploymentSnapshot {
		return {
			id: "dep-9",
			projectId,
			slug: "e2e-smoke",
			projectName: "E2E",
			desiredState: "offline",
			observedState: "running",
			activeReleaseId: releaseId,
			projectActiveReleaseId: releaseId,
			observedReleaseId: releaseId,
			containerId: null,
			containerName: null,
			imageRef: "nexbuild-app/e2e-smoke:r1",
			imageDigest: null,
			networkName: "nexbuild_runtime",
			networkAlias: null,
			nodeId: "node-a",
			volumeName: "nb-app-01a0b513-data",
			health: "healthy",
			lastError: null,
			restartCount: 0,
			rowVersion: 1,
		};
	}

	function fakeDeps(containerName: string, running = true): { deps: DeployerDeps; calls: string[] } {
		const calls: string[] = [];
		const inspect = {
			Id: "cid-derived",
			Name: `/${containerName}`,
			RestartCount: 0,
			Config: { Labels: {} },
			State: { Status: running ? "running" : "exited", Running: running },
		};
		const engine = {
			inspectContainer: async (name: string) => {
				calls.push(`inspect:${name}`);
				return name === containerName ? inspect : null;
			},
			stopContainer: async (id: string, grace: number) => {
				calls.push(`stop:${id}:${grace}`);
			},
			removeContainer: async (id: string, options: { force?: boolean }) => {
				calls.push(`rm:${id}:${options.force === true ? "force" : "soft"}`);
			},
			inspectVolume: async () => null,
			removeVolume: async (name: string) => {
				calls.push(`rmvolume:${name}`);
			},
		};
		const deps = {
			env: {
				containerStopGraceSeconds: 15,
				appDataHostDir: "/host/deploy/data/apps",
				appDataContainerDir: "/data/apps",
			},
			db: {},
			engine,
			events: { appendEvent: async () => undefined },
			log: { info: () => undefined, warn: () => undefined, error: () => undefined },
		} as unknown as DeployerDeps;
		return { deps, calls };
	}

	test("stop finds nb-app-{slug}-r{seq} by derived name and stops it", async () => {
		const { deps, calls } = fakeDeps("nb-app-e2e-smoke-r1");
		const outcome = await stopDeployment(deps, { snapshot, release });
		expect(calls).toContain("inspect:nb-app-e2e-smoke-r1");
		expect(calls).toContain("stop:cid-derived:15");
		expect(outcome.observedState).toBe("stopped");
		expect(outcome.containerId).toBe("cid-derived");
		expect(outcome.containerName).toBe("nb-app-e2e-smoke-r1");
	});

	test("stop still reports missing when neither the row nor the release yields a container", async () => {
		const { deps, calls } = fakeDeps("nb-app-e2e-smoke-r1");
		const outcome = await stopDeployment(deps, { snapshot: { ...snapshot, containerName: null }, release: null });
		expect(calls).toEqual([]);
		expect(outcome.observedState).toBe("missing");
	});

	test("remove finds and deletes the derived container, and purges the app data directory on request", async () => {
		const { deps, calls } = fakeDeps("nb-app-e2e-smoke-r1");
		const outcome = await removeDeployment(deps, { snapshot, release, purgeVolume: true });
		expect(calls).toContain("inspect:nb-app-e2e-smoke-r1");
		expect(calls).toContain("stop:cid-derived:15");
		expect(calls).toContain("rm:cid-derived:force");
		expect(outcome.observedState).toBe("missing");
		expect(outcome.containerName).toBe("nb-app-e2e-smoke-r1");
		// the app data directory (/data/apps/{projectId8}) is gone; no docker volume was ever involved
		expect(existsSync("/data/apps/01a0b513")).toBe(false);
		expect(outcome.volumeName).toBeNull();
	});
});
