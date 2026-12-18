// Container lifecycle operations against the Docker Engine (20-deployment.md §2.2–2.5).
// Every function here is idempotent and safe to re-run: the reconciler and the queue processor call
// the same code, so a repaired drift follows exactly the same path as an operator-triggered action.
import { createWriteStream, existsSync } from "node:fs";
import { mkdir, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { createGzip } from "node:zlib";
import { APP_RUNTIME_PORT, type DeploymentAction } from "@nexbuild/platform-shared";
import { artifactDirFromRow, buildReleaseContext } from "../build/context.ts";
import { fetchReleaseArtifact, releaseFetchedArtifact } from "../build/fetch.ts";
import { APP_DATA_MOUNT } from "../data/kinds.ts";
import { DockerApiError, type DockerEngine } from "../docker/engine.ts";
import { pullImageFromRegistry, pushImageToRegistry } from "../docker/registry.ts";
import type { EngineContainerInspect, EngineImageInspect } from "../docker/types.ts";
import type { Db } from "../lib/db.ts";
import type { DeployerEnv } from "../lib/env.ts";
import { type EventSink, emitDeploymentEvent } from "../lib/events.ts";
import { isInsideHostPath, joinHostPath } from "../lib/hostpath.ts";
import type { Logger } from "../lib/log.ts";
import { createTar } from "../tar/write.ts";
import type { Semaphore } from "./locks.ts";
import {
	appContainerName,
	appDataSubdir,
	appImageRef,
	dockerSafeSlug,
	helperContainerName,
	MANAGED_LABEL,
	PROJECT_LABEL,
	RELEASE_LABEL,
	RELEASE_SEQ_LABEL,
	ROLE_LABEL,
} from "./naming.ts";
import { selectSupersededContainers } from "./plan.ts";
import { buildAppContainerSpec, buildDataHelperSpec } from "./spec.ts";
import type { DeploymentSnapshot, ReleaseSnapshot } from "./state.ts";

export interface DeployerDeps {
	env: DeployerEnv;
	db: Db;
	engine: DockerEngine;
	events: EventSink;
	log: Logger;
	/**
	 * Permit gate around the memory-heavy image build (see Semaphore). Sized from
	 * NB_BUILD_CONCURRENCY, deliberately smaller than NB_DEPLOY_CONCURRENCY so lifecycle commands stay
	 * parallel while builds are throttled to what the container's memory limit can hold.
	 */
	buildGate: Semaphore;
}

export interface ActionOutcome {
	/** JSON-serializable result stored in nb_deployment_operations.result */
	result: Record<string, unknown>;
	observedState: "running" | "stopped" | "missing" | "failed" | "unknown";
	health: "healthy" | "unhealthy" | "starting" | "none";
	containerId: string | null;
	/** container the action ended up owning; null only when no container exists at all */
	containerName: string | null;
	imageRef: string | null;
	imageDigest: string | null;
	networkAlias: string | null;
	volumeName: string | null;
	restartCount: number;
}

const HEALTH_POLL_INTERVAL_MS = 2_000;

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

function labelsOf(inspect: EngineContainerInspect | null): Record<string, string> {
	return inspect?.Config.Labels ?? {};
}

/** Container name given to a release of this project. */
export function containerNameFor(snapshot: { slug: string }, release: ReleaseSnapshot): string {
	return appContainerName(dockerSafeSlug(snapshot.slug), release.releaseSeq);
}

/**
 * Container a deployment owns: the recorded name, else the name DERIVED from the release the row
 * targets. Rows can carry a null container_name (written before this column was persisted, or by a
 * first deploy that failed), and reading only the column turned stop/remove into silent no-ops —
 * live symptom: offline reported observedState="missing" while the container kept running.
 */
export function resolveContainerName(
	snapshot: { slug: string; containerName: string | null },
	release: ReleaseSnapshot | null,
): string | null {
	if (snapshot.containerName !== null && snapshot.containerName !== "") return snapshot.containerName;
	if (release === null) return null;
	return containerNameFor(snapshot, release);
}

export function imageRefFor(snapshot: { slug: string }, release: ReleaseSnapshot): string {
	return appImageRef(dockerSafeSlug(snapshot.slug), release.releaseSeq);
}

export function artifactDirFor(env: DeployerEnv, snapshot: { projectId: string }, release: ReleaseSnapshot): string {
	return artifactDirFromRow({
		artifactPath: release.artifactPath,
		releasesDir: env.releasesDir,
		projectId: snapshot.projectId,
		releaseSeq: release.releaseSeq,
	});
}

/**
 * In-flight base image builds, keyed by image tag.
 *
 * Why: with NB_DEPLOY_CONCURRENCY > 1 the first deploys of several projects can reach ensureBaseImage
 * at the same moment on a daemon that has no base image yet. Without this map each of them would run
 * its own `POST /build` for the SAME tag — minutes of duplicated work, one dangling image per loser,
 * and a tag that moves while the release builds are reading it. Sharing one promise keeps the base
 * image the single serialized build it is, which is what KeyedLock does per deployment for the rest.
 */
const baseImageBuilds = new Map<string, Promise<string>>();

/**
 * Ensure the platform base runtime image exists. Compose can pre-build it
 * (`docker compose build app-runtime`), but the deployer must be self-sufficient: it ships the same
 * Dockerfile + serve.mjs under APP_RUNTIME_SRC_DIR and builds them into `nexbuild-app-runtime:1` on
 * first use, so a plain `docker compose up -d` is enough.
 *
 * Concurrent callers for the same tag share one build (see baseImageBuilds).
 */
export function ensureBaseImage(deps: DeployerDeps): Promise<string> {
	const tag = deps.env.appRuntimeImage;
	const inFlight = baseImageBuilds.get(tag);
	if (inFlight !== undefined) return inFlight;
	const build = buildBaseImage(deps, tag);
	baseImageBuilds.set(tag, build);
	return build;
}

async function buildBaseImage(deps: DeployerDeps, tag: string): Promise<string> {
	try {
		const existing = await deps.engine.inspectImage(tag);
		if (existing !== null) return existing.Id;
		// With a registry configured a fresh node pulls the shared base image (one layer transfer)
		// instead of rebuilding it from the bundled sources; a pull failure falls through to the build.
		if (deps.env.registry !== null) {
			const pulled = await pullImageFromRegistry(deps.engine, deps.env.registry, tag, deps.log);
			if (pulled) {
				const restored = await deps.engine.inspectImage(tag);
				if (restored !== null) return restored.Id;
			}
		}
		// Image layout: APP_RUNTIME_SRC_DIR/{Dockerfile, app-runtime/serve.mjs} (bundled into the deployer
		// image). Host dev runs point the variable at the repo's deploy/ directory instead, where the
		// file keeps its repository name.
		const candidates = [
			join(deps.env.appRuntimeSrcDir, "Dockerfile"),
			join(deps.env.appRuntimeSrcDir, "app-runtime.Dockerfile"),
		];
		const dockerfilePath = candidates.find((candidate) => existsSync(candidate));
		const servePath = join(deps.env.appRuntimeSrcDir, "app-runtime", "serve.mjs");
		if (dockerfilePath === undefined || !existsSync(servePath)) {
			throw new Error(
				`base runtime image ${tag} is missing and its sources were not found under ` +
					`${deps.env.appRuntimeSrcDir} (expected Dockerfile/app-runtime.Dockerfile + app-runtime/serve.mjs). ` +
					"Build it with `docker compose -f deploy/docker-compose.yml build app-runtime`.",
			);
		}
		deps.log.info("base runtime image missing; building it from the bundled sources", {
			image: tag,
			srcDir: deps.env.appRuntimeSrcDir,
		});
		const [dockerfile, serve] = await Promise.all([readFile(dockerfilePath), readFile(servePath)]);
		const context = createTar([
			{ name: "Dockerfile", data: dockerfile, mode: 0o644 },
			{ name: "app-runtime", type: "dir" },
			{ name: "app-runtime/serve.mjs", data: serve, mode: 0o644 },
		]);
		const built = await deps.engine.buildImage({
			tag,
			context,
			dockerfile: "Dockerfile",
			labels: { [MANAGED_LABEL]: "true", [ROLE_LABEL]: "app-runtime" },
		});
		// Best effort: the first node that builds the base image seeds the registry for all others.
		if (deps.env.registry !== null) {
			await pushImageToRegistry(deps.engine, deps.env.registry, tag, deps.log);
		}
		return built.imageId;
	} finally {
		// drop the shared promise on success AND on failure, so a failed build never poisons the next one
		baseImageBuilds.delete(tag);
	}
}

export interface ReleaseImageResult {
	imageRef: string;
	digest: string;
	built: boolean;
	/** restored from the configured registry instead of being built (only set with a registry) */
	pulledFromRegistry?: boolean;
	/** pushed to the configured registry after a build (only set with a registry) */
	pushedToRegistry?: boolean;
	image: EngineImageInspect | null;
}

/** Build (or reuse) the per-release image `nexbuild-app/{slug}:r{seq}` and return its digest. */
export async function ensureReleaseImage(
	deps: DeployerDeps,
	input: { projectId: string; slug: string; release: ReleaseSnapshot; force?: boolean },
): Promise<ReleaseImageResult> {
	const imageRef = imageRefFor(input, input.release);
	const existing = input.force === true ? null : await deps.engine.inspectImage(imageRef);
	if (existing !== null) {
		return { imageRef, digest: existing.Id, built: false, image: existing };
	}
	// Cluster recovery: a replacement node (or a daemon that lost its images) restores the release
	// from the registry instead of re-fetching the artifact and rebuilding. A pull failure (image
	// never pushed, registry down) falls through to the build path — the registry is an accelerator,
	// never a new hard dependency.
	if (deps.env.registry !== null) {
		const pulled = await pullImageFromRegistry(deps.engine, deps.env.registry, imageRef, deps.log);
		if (pulled) {
			const restored = await deps.engine.inspectImage(imageRef);
			if (restored !== null) {
				return { imageRef, digest: restored.Id, built: false, pulledFromRegistry: true, image: restored };
			}
		}
	}
	await ensureBaseImage(deps);
	const localArtifactDir = artifactDirFromRow({
		artifactPath: input.release.artifactPath,
		releasesDir: deps.env.releasesDir,
		projectId: input.projectId,
		releaseSeq: input.release.releaseSeq,
	});
	// Cluster: the publishing worker may be on another node, so the artifact can arrive from object
	// storage instead of the local RELEASES_DIR. Unconfigured -> the local directory, unchanged.
	const fetched = await fetchReleaseArtifact({
		store: deps.env.objectStore,
		config: deps.env.objectStoreConfig,
		localDir: localArtifactDir,
		projectId: input.projectId,
		releaseSeq: input.release.releaseSeq,
	});
	try {
		// Everything from packing the context to the end of POST /build holds the context Buffer, so
		// the whole span takes one build permit — not just the packing. The registry push runs AFTER
		// the permit is returned: it streams from the daemon's storage, not from this process.
		const result: ReleaseImageResult = await deps.buildGate.run(async () => {
			const context = await buildReleaseContext({
				artifactDir: fetched.dir,
				baseImage: deps.env.appRuntimeImage,
				maxBytes: deps.env.buildContextMaxBytes,
			});
			deps.log.info("building release image", {
				imageRef,
				artifactDir: fetched.dir,
				fromObjectStore: fetched.cleanupRoot !== null,
				files: context.files,
				bytes: context.bytes,
				hadServer: context.hadServer,
			});
			const built = await deps.engine.buildImage({
				tag: imageRef,
				context: context.context,
				dockerfile: "Dockerfile",
				labels: {
					[MANAGED_LABEL]: "true",
					"com.nexbuild.project": input.projectId,
					[RELEASE_LABEL]: input.release.releaseId,
					[RELEASE_SEQ_LABEL]: String(input.release.releaseSeq),
				},
			});
			const image = await deps.engine.inspectImage(imageRef);
			return { imageRef, digest: image?.Id ?? built.imageId, built: true, image };
		});
		if (deps.env.registry !== null) {
			result.pushedToRegistry = await pushImageToRegistry(deps.engine, deps.env.registry, imageRef, deps.log);
		}
		return result;
	} finally {
		await releaseFetchedArtifact(fetched);
	}
}

/**
 * Absolute path of one app's data directory, path-contained inside the configured root. Rejects
 * anything that would escape (traversal, absolute project ids, nested paths). `root` is either a
 * container path (/data/apps) or a HOST path in either style: on Docker Desktop for Windows the host
 * root is `E:\repo\deploy\data\apps`, which posix resolve() would mangle into `/app/E:\repo\…`.
 */
export function resolveAppDataDir(root: string, projectId: string): string {
	const subdir = appDataSubdir(projectId);
	if (subdir === "" || subdir.includes("/") || subdir.includes("\\") || subdir.includes("..")) {
		throw new Error(`unsafe app data directory name for project ${projectId}`);
	}
	const candidate = joinHostPath(root, subdir);
	if (!isInsideHostPath(root, candidate)) {
		throw new Error(`app data directory ${candidate} escapes ${root}`);
	}
	return candidate;
}

/**
 * Make sure {appDataRoot inside the deployer}/{projectId8} exists. The deployer's own bind makes that
 * the same directory the app container (uid 1000, same as the deployer) mounts at /data, so the app
 * can write there immediately and purge is a plain rm -rf.
 */
export async function ensureAppDataDir(
	deps: DeployerDeps,
	input: { projectId: string },
): Promise<{ containerDir: string; hostDir: string }> {
	const containerDir = resolveAppDataDir(deps.env.appDataContainerDir, input.projectId);
	const hostDir = resolveAppDataDir(deps.env.appDataHostDir, input.projectId);
	await mkdir(containerDir, { recursive: true, mode: 0o755 });
	return { containerDir, hostDir };
}

/**
 * Fail early with an actionable message when the runtime network is missing. Address assignment is
 * docker's job: app containers are created without IPAMConfig, so how many apps can be published at
 * once is bounded by this network's subnet (NB_RUNTIME_SUBNET) instead of a hardcoded /24 window.
 */
export async function ensureRuntimeNetwork(deps: DeployerDeps): Promise<void> {
	const network = await deps.engine.inspectNetwork(deps.env.runtimeNetwork);
	if (network === null) {
		throw new Error(
			`runtime network ${deps.env.runtimeNetwork} not found: recreate the platform stack so compose creates it`,
		);
	}
}

/** Poll the container healthcheck until it settles or the budget is spent. */
export async function waitForHealth(
	deps: DeployerDeps,
	containerId: string,
	timeoutMs: number,
): Promise<{
	health: "healthy" | "unhealthy" | "starting" | "none";
	state: string;
	inspect: EngineContainerInspect | null;
	/** how long the gate waited (0 when the healthcheck settled immediately) */
	elapsedMs: number;
}> {
	const deadline = Date.now() + timeoutMs;
	const startedAt = Date.now();
	let inspect = await deps.engine.inspectContainer(containerId);
	for (;;) {
		const elapsedMs = Date.now() - startedAt;
		if (inspect === null) return { health: "none", state: "missing", inspect: null, elapsedMs };
		const status = inspect.State.Health?.Status;
		if (status === "healthy" || status === "unhealthy") {
			return { health: status, state: inspect.State.Status, inspect, elapsedMs };
		}
		if (!inspect.State.Running && inspect.State.Status !== "created") {
			return { health: "none", state: inspect.State.Status, inspect, elapsedMs };
		}
		if (inspect.State.Health === undefined) {
			// no healthcheck reported (image without HEALTHCHECK and no spec override): running is enough
			return { health: "none", state: inspect.State.Status, inspect, elapsedMs };
		}
		if (Date.now() >= deadline) {
			return { health: "starting", state: inspect.State.Status, inspect, elapsedMs };
		}
		await sleep(HEALTH_POLL_INTERVAL_MS);
		inspect = await deps.engine.inspectContainer(containerId);
	}
}

/** Tail of a container's own logs, used to explain a failed start or a failed health gate. */
async function containerLogTail(deps: DeployerDeps, containerId: string, chars = 600): Promise<string> {
	try {
		const text = await deps.engine.containerLogs(containerId, { tail: 20 });
		const trimmed = text.trim();
		return trimmed === "" ? "" : `；容器日志：${trimmed.slice(-chars)}`;
	} catch {
		return "";
	}
}

export interface DeployInput {
	snapshot: DeploymentSnapshot;
	release: ReleaseSnapshot;
	/** force container recreation even when it already serves the target release */
	recreate: boolean;
}

/** Deploy/redeploy: build the release image, (re)create the container, start it, gate on health. */
export async function deployRelease(deps: DeployerDeps, input: DeployInput): Promise<ActionOutcome> {
	const { snapshot, release } = input;
	const containerName = containerNameFor(snapshot, release);
	const image = await ensureReleaseImage(deps, {
		projectId: snapshot.projectId,
		slug: snapshot.slug,
		release,
	});
	await ensureBaseImage(deps);

	const existing = await deps.engine.inspectContainer(containerName);
	const existingRelease = existing === null ? null : (labelsOf(existing)[RELEASE_LABEL] ?? null);
	const reusable =
		existing !== null &&
		!input.recreate &&
		existingRelease === release.releaseId &&
		existing.State.Status === "running";

	if (existing !== null && !reusable) {
		deps.log.info("removing previous container before deploy", {
			containerName,
			containerId: existing.Id.slice(0, 12),
		});
		if (existing.State.Running) {
			await deps.engine.stopContainer(existing.Id, deps.env.containerStopGraceSeconds).catch(() => undefined);
		}
		await deps.engine.removeContainer(existing.Id, { force: true });
	}

	if (reusable && existing !== null) {
		const health = await waitForHealth(deps, existing.Id, deps.env.healthTimeoutMs);
		return {
			result: {
				reused: true,
				containerId: existing.Id,
				containerName,
				imageRef: image.imageRef,
				imageDigest: image.digest,
				health: health.health,
			},
			observedState: "running",
			health: health.health,
			containerId: existing.Id,
			containerName,
			imageRef: image.imageRef,
			imageDigest: image.digest,
			networkAlias: snapshot.networkAlias,
			volumeName: snapshot.volumeName,
			restartCount: existing.RestartCount,
		};
	}

	const appData = await ensureAppDataDir(deps, { projectId: snapshot.projectId });
	await ensureRuntimeNetwork(deps);
	const spec = buildAppContainerSpec({
		projectId: snapshot.projectId,
		releaseId: release.releaseId,
		releaseSeq: release.releaseSeq,
		slug: snapshot.slug,
		image: image.imageRef,
		containerName,
		appDataHostDir: appData.hostDir,
		networkName: deps.env.runtimeNetwork,
		networkAlias: containerName,
		appPort: APP_RUNTIME_PORT,
		limits: { cpus: deps.env.appCpus, memoryMb: deps.env.appMemoryMb, pidsLimit: deps.env.appPidsLimit },
	});
	const created = await deps.engine.createContainer(spec.body, containerName);
	await deps.engine.startContainer(created.Id);
	const health = await waitForHealth(deps, created.Id, deps.env.healthTimeoutMs);
	const inspect = health.inspect ?? (await deps.engine.inspectContainer(created.Id));
	const running = inspect?.State.Running ?? false;
	if (!running) {
		const logs = await containerLogTail(deps, created.Id);
		throw new Error(
			`container ${containerName} is not running after start (status=${inspect?.State.Status ?? "unknown"} ` +
				`exitCode=${inspect?.State.ExitCode ?? "-"} error=${inspect?.State.Error ?? "-"})${logs}`,
		);
	}
	if (health.health === "unhealthy") {
		const logs = await containerLogTail(deps, created.Id);
		throw new Error(
			`container ${containerName} reported unhealthy after ${health.elapsedMs}ms (state=${health.state})${logs}`,
		);
	}
	// one container per project (§2.2): the new release is healthy now, so every older container of
	// this project is retired immediately instead of waiting for the 30s sweep
	const retired = await retireSupersededContainers(deps, {
		projectId: snapshot.projectId,
		releaseSeq: release.releaseSeq,
		keepContainerId: created.Id,
		keepContainerName: containerName,
	});
	return {
		result: {
			reused: false,
			containerId: created.Id,
			containerName,
			imageRef: image.imageRef,
			imageDigest: image.digest,
			imageBuilt: image.built,
			// Only present with NB_REGISTRY_URL set: whether this deploy restored/published the image
			// (a false pushedToRegistry means no DR copy exists — see the registry push warn log).
			...(image.pulledFromRegistry !== undefined ? { registryPulled: image.pulledFromRegistry } : {}),
			...(image.pushedToRegistry !== undefined ? { registryPushed: image.pushedToRegistry } : {}),
			// docker assigned this (no IPAMConfig in the spec); recorded for audits only — the api
			// proxy reaches the app by container name over the runtime network's DNS
			ipv4Address: inspect?.NetworkSettings.Networks?.[deps.env.runtimeNetwork]?.IPAddress ?? null,
			volumeName: appData.hostDir,
			appDataContainerDir: appData.containerDir,
			health: health.health,
			retiredContainerIds: retired.retired,
			retiredContainerNames: retired.names,
		},
		observedState: "running",
		health: health.health,
		containerId: created.Id,
		containerName,
		imageRef: image.imageRef,
		imageDigest: image.digest,
		networkAlias: containerName,
		volumeName: appData.hostDir,
		// platform counter: a fresh container must not reset the restart history
		restartCount: Math.max(snapshot.restartCount, inspect?.RestartCount ?? 0),
	};
}

/** start: bring an existing (stopped) container back up, deploying first when it is missing. */
export async function startDeployment(
	deps: DeployerDeps,
	input: { snapshot: DeploymentSnapshot; release: ReleaseSnapshot | null },
): Promise<ActionOutcome> {
	const { snapshot, release } = input;
	const containerName = snapshot.containerName ?? (release === null ? null : containerNameFor(snapshot, release));
	if (containerName === null || release === null) {
		throw new Error("cannot start: no container name or release recorded for this deployment");
	}
	const existing = await deps.engine.inspectContainer(containerName);
	if (existing === null) {
		return deployRelease(deps, { snapshot, release, recreate: true });
	}
	if (existing.State.Running) {
		const health = await waitForHealth(deps, existing.Id, deps.env.healthTimeoutMs);
		return {
			result: { containerId: existing.Id, containerName, alreadyRunning: true, health: health.health },
			observedState: "running",
			health: health.health,
			containerId: existing.Id,
			containerName,
			imageRef: snapshot.imageRef,
			imageDigest: snapshot.imageDigest,
			networkAlias: snapshot.networkAlias,
			volumeName: snapshot.volumeName,
			restartCount: existing.RestartCount,
		};
	}
	await deps.engine.startContainer(existing.Id);
	const health = await waitForHealth(deps, existing.Id, deps.env.healthTimeoutMs);
	return {
		result: { containerId: existing.Id, containerName, health: health.health },
		observedState: "running",
		health: health.health,
		containerId: existing.Id,
		containerName,
		imageRef: snapshot.imageRef,
		imageDigest: snapshot.imageDigest,
		networkAlias: snapshot.networkAlias,
		volumeName: snapshot.volumeName,
		restartCount: health.inspect?.RestartCount ?? existing.RestartCount,
	};
}

export async function restartDeployment(
	deps: DeployerDeps,
	input: { snapshot: DeploymentSnapshot; release: ReleaseSnapshot | null },
): Promise<ActionOutcome> {
	const { snapshot } = input;
	const containerName =
		snapshot.containerName ?? (input.release === null ? null : containerNameFor(snapshot, input.release));
	if (containerName === null) throw new Error("cannot restart: no container name recorded for this deployment");
	const existing = await deps.engine.inspectContainer(containerName);
	if (existing === null) {
		if (input.release === null) throw new Error("cannot restart: container is gone and no release is recorded");
		return deployRelease(deps, { snapshot, release: input.release, recreate: true });
	}
	// A restart recreates the container from the same image (same volume, address and labels).
	// Docker's own RestartCount only counts restart-policy restarts — a plain `POST /restart` leaves
	// both the container id and RestartCount unchanged — so recreating is what makes a restart
	// observable (e2e §5.4: "容器 ID 变化或 RestartCount+1"); nb_deployments.restart_count is
	// incremented as well.
	if (input.release === null) throw new Error("cannot restart: no release recorded for the current container");
	deps.log.info("restarting container by recreation", {
		containerName,
		previousContainerId: existing.Id.slice(0, 12),
	});
	const outcome = await deployRelease(deps, { snapshot, release: input.release, recreate: true });
	return {
		...outcome,
		restartCount: snapshot.restartCount + 1,
		result: { ...outcome.result, restarted: true, previousContainerId: existing.Id },
	};
}

export async function stopDeployment(
	deps: DeployerDeps,
	input: { snapshot: DeploymentSnapshot; release: ReleaseSnapshot | null },
): Promise<ActionOutcome> {
	const containerName = resolveContainerName(input.snapshot, input.release);
	if (containerName === null) {
		return {
			result: { stopped: false, reason: "no container recorded" },
			observedState: "missing",
			health: "none",
			containerId: null,
			containerName: null,
			imageRef: input.snapshot.imageRef,
			imageDigest: input.snapshot.imageDigest,
			networkAlias: input.snapshot.networkAlias,
			volumeName: input.snapshot.volumeName,
			restartCount: 0,
		};
	}
	const existing = await deps.engine.inspectContainer(containerName);
	if (existing === null) {
		return {
			result: { stopped: false, reason: "container missing" },
			observedState: "missing",
			health: "none",
			containerId: null,
			containerName,
			imageRef: input.snapshot.imageRef,
			imageDigest: input.snapshot.imageDigest,
			networkAlias: input.snapshot.networkAlias,
			volumeName: input.snapshot.volumeName,
			restartCount: 0,
		};
	}
	if (existing.State.Running) {
		await deps.engine.stopContainer(existing.Id, deps.env.containerStopGraceSeconds);
	}
	return {
		result: { stopped: true, containerId: existing.Id, containerName },
		observedState: "stopped",
		health: "none",
		containerId: existing.Id,
		containerName,
		imageRef: input.snapshot.imageRef,
		imageDigest: input.snapshot.imageDigest,
		networkAlias: input.snapshot.networkAlias,
		volumeName: input.snapshot.volumeName,
		restartCount: existing.RestartCount,
	};
}

export async function removeDeployment(
	deps: DeployerDeps,
	input: { snapshot: DeploymentSnapshot; release: ReleaseSnapshot | null; purgeVolume: boolean },
): Promise<ActionOutcome> {
	const containerName = resolveContainerName(input.snapshot, input.release);
	const appDataContainerDir =
		input.snapshot.volumeName ?? resolveAppDataDir(deps.env.appDataContainerDir, input.snapshot.projectId);
	let containerId: string | null = null;
	if (containerName !== null) {
		const existing = await deps.engine.inspectContainer(containerName);
		if (existing !== null) {
			containerId = existing.Id;
			if (existing.State.Running) {
				await deps.engine.stopContainer(existing.Id, deps.env.containerStopGraceSeconds).catch(() => undefined);
			}
			await deps.engine.removeContainer(existing.Id, { force: true });
		}
	}
	let volumeRemoved = false;
	if (input.purgeVolume) {
		// path-contained delete: resolveAppDataDir already rejected anything outside the root
		const target = resolveAppDataDir(deps.env.appDataContainerDir, input.snapshot.projectId);
		await rm(target, { recursive: true, force: true });
		volumeRemoved = true;
		deps.log.warn("purged app data directory", { directory: target, projectId: input.snapshot.projectId });
	}
	return {
		result: {
			containerId,
			containerName,
			appDataDir: appDataContainerDir,
			volumeRemoved,
			purgeVolume: input.purgeVolume,
		},
		observedState: "missing",
		health: "none",
		containerId: null,
		containerName,
		imageRef: input.snapshot.imageRef,
		imageDigest: input.snapshot.imageDigest,
		networkAlias: null,
		volumeName: volumeRemoved ? null : appDataContainerDir,
		restartCount: 0,
	};
}

/**
 * backup: stream the app data volume through the Engine archive endpoint and store it as
 * gzip-compressed tar under {RELEASES_DIR}/.backups/{projectId8}/{timestamp}.tar.gz.
 *
 * This never mounts the releases directory into a helper container (the compose stack may bind-mount
 * it from the host, which no container can address by name), never writes to the app volume, and
 * works for running as well as stopped apps. The app is not quiesced: SQLite WAL/JSON writes that
 * happen during the stream may not be included, which the result records as `hot: true`.
 */
export async function backupDeployment(
	deps: DeployerDeps,
	input: { snapshot: DeploymentSnapshot },
): Promise<ActionOutcome> {
	const appDataDir = resolveAppDataDir(deps.env.appDataContainerDir, input.snapshot.projectId);
	if (!existsSync(appDataDir)) throw new Error(`app data directory ${appDataDir} does not exist`);
	const containerId = await resolveVolumeContainer(deps, input.snapshot);
	const stamp = new Date().toISOString().replace(/[:.]/g, "-");
	const fileName = `${stamp}.tar.gz`;
	const directory = join(deps.env.backupsDir, appDataSubdir(input.snapshot.projectId));
	await mkdir(directory, { recursive: true });
	const archivePath = join(directory, fileName);

	const stream = await deps.engine.archive(containerId.containerId, APP_DATA_MOUNT);
	const sink = createWriteStream(archivePath);
	const gzip = createGzip({ level: 6 });
	let bytes = 0;
	await new Promise<void>((resolve, reject) => {
		stream.on("data", (chunk: Buffer) => {
			bytes += chunk.length;
		});
		stream.on("error", reject);
		gzip.on("error", reject);
		sink.on("error", reject);
		sink.on("finish", () => resolve());
		stream.pipe(gzip).pipe(sink);
	});
	deps.log.info("app data backup written", { appDataDir, archivePath, bytes });
	return {
		result: {
			volumeName: appDataDir,
			archivePath,
			fileName,
			bytes,
			hot: true,
			sourceContainerId: containerId.containerId,
			helper: containerId.helper,
		},
		observedState: input.snapshot.observedState === "running" ? "running" : "stopped",
		health:
			input.snapshot.health === "none" ? "none" : (input.snapshot.health as "healthy" | "unhealthy" | "starting"),
		containerId: input.snapshot.containerId,
		containerName: input.snapshot.containerName,
		imageRef: input.snapshot.imageRef,
		imageDigest: input.snapshot.imageDigest,
		networkAlias: input.snapshot.networkAlias,
		volumeName: appDataDir,
		restartCount: input.snapshot.restartCount,
	};
}

/**
 * Stop and remove every managed container of this project that is not the release being deployed.
 * Runs after the new container passed its health gate, so the project never loses its only serving
 * container. Foreign (unlabelled) containers are never touched.
 */
export async function retireSupersededContainers(
	deps: DeployerDeps,
	input: { projectId: string; releaseSeq: number; keepContainerId: string | null; keepContainerName: string },
): Promise<{ retired: string[]; names: string[] }> {
	const summaries = await deps.engine.listContainers({ label: [`${PROJECT_LABEL}=${input.projectId}`], all: true });
	const candidates = selectSupersededContainers(
		summaries.map((summary) => ({
			id: summary.Id,
			name: (summary.Names[0] ?? summary.Id.slice(0, 12)).replace(/^\//, ""),
			state: summary.State,
			health: null,
			restartCount: 0,
			labels: summary.Labels ?? {},
			createdAt: summary.Created,
		})),
		{
			projectId: input.projectId,
			releaseSeq: input.releaseSeq,
			keepContainerId: input.keepContainerId,
		},
	);
	const retired: string[] = [];
	const names: string[] = [];
	for (const container of candidates) {
		if (container.name === input.keepContainerName) continue;
		try {
			if (container.state === "running" || container.state === "restarting") {
				await deps.engine.stopContainer(container.id, deps.env.containerStopGraceSeconds).catch(() => undefined);
			}
			await deps.engine.removeContainer(container.id, { force: true });
			retired.push(container.id);
			names.push(container.name);
			deps.log.info("retired superseded release container", {
				containerName: container.name,
				containerId: container.id.slice(0, 12),
				releaseSeq: container.labels[RELEASE_SEQ_LABEL] ?? "unlabelled",
				currentReleaseSeq: input.releaseSeq,
			});
		} catch (error) {
			// retirement is best effort: the 30s sweep retries, and the new release is already serving
			deps.log.warn("retiring superseded container failed", {
				containerName: container.name,
				error: String(error),
			});
		}
	}
	return { retired, names };
}

/**
 * Container whose filesystem exposes /data for this deployment: the app container when it exists
 * (running or stopped), otherwise a short-lived read-only helper. Callers must clean up when
 * `helper` is true.
 */
export async function resolveVolumeContainer(
	deps: DeployerDeps,
	snapshot: {
		projectId: string;
		slug: string;
		containerId: string | null;
		containerName: string | null;
		imageRef: string | null;
		volumeName: string | null;
	},
): Promise<{ containerId: string; helper: boolean; containerName: string | null }> {
	for (const candidate of [snapshot.containerId, snapshot.containerName]) {
		if (candidate === null || candidate === "") continue;
		const inspect = await deps.engine.inspectContainer(candidate);
		if (inspect !== null)
			return { containerId: inspect.Id, helper: false, containerName: inspect.Name.replace(/^\//, "") };
	}
	const created = await createDataHelper(deps, {
		snapshot: {
			projectId: snapshot.projectId,
			slug: snapshot.slug,
			volumeName: snapshot.volumeName,
			imageRef: snapshot.imageRef,
		} as DeploymentSnapshot,
	});
	if (created === null) {
		throw new Error("应用尚未部署或数据卷/镜像不存在，无法读取数据卷（先执行一次部署）");
	}
	return { containerId: created.containerId, helper: true, containerName: created.containerName };
}

/** Dispatch one action to its implementation. */
export async function runAction(
	deps: DeployerDeps,
	input: {
		action: DeploymentAction;
		snapshot: DeploymentSnapshot;
		release: ReleaseSnapshot | null;
		purgeVolume: boolean;
	},
): Promise<ActionOutcome> {
	switch (input.action) {
		case "deploy":
			if (input.release === null) throw new Error("deploy requires an active release");
			return deployRelease(deps, { snapshot: input.snapshot, release: input.release, recreate: false });
		case "redeploy":
			if (input.release === null) throw new Error("redeploy requires an active release");
			return deployRelease(deps, { snapshot: input.snapshot, release: input.release, recreate: true });
		case "start":
			return startDeployment(deps, { snapshot: input.snapshot, release: input.release });
		case "restart":
			return restartDeployment(deps, { snapshot: input.snapshot, release: input.release });
		case "stop":
			return stopDeployment(deps, { snapshot: input.snapshot, release: input.release });
		case "remove":
			return removeDeployment(deps, {
				snapshot: input.snapshot,
				release: input.release,
				purgeVolume: input.purgeVolume,
			});
		case "backup":
			return backupDeployment(deps, { snapshot: input.snapshot });
		default:
			throw new Error(`unsupported deployment action: ${String(input.action)}`);
	}
}

/** Creates the read-only helper container used to stream volume files to the internal API. */
export async function createDataHelper(
	deps: DeployerDeps,
	input: { snapshot: DeploymentSnapshot },
): Promise<{ containerId: string; containerName: string } | null> {
	const appData = await ensureAppDataDir(deps, { projectId: input.snapshot.projectId });
	const imageRef = input.snapshot.imageRef;
	if (imageRef === null) return null;
	let existing = await deps.engine.inspectImage(imageRef);
	if (existing === null && deps.env.registry !== null) {
		// The image was pruned on this daemon but the app row still points at it: try the registry
		// before giving up, so the data tabs keep working after an image loss.
		const pulled = await pullImageFromRegistry(deps.engine, deps.env.registry, imageRef, deps.log);
		if (pulled) existing = await deps.engine.inspectImage(imageRef);
	}
	if (existing === null) return null;
	const nonce = `${Date.now().toString(36)}${Math.floor(Math.random() * 1e4).toString(36)}`;
	const containerName = helperContainerName(input.snapshot.projectId, "data", nonce);
	const spec = buildDataHelperSpec({
		image: imageRef,
		containerName,
		appDataHostDir: appData.hostDir,
		projectId: input.snapshot.projectId,
		slug: input.snapshot.slug,
		nonce,
	});
	const created = await deps.engine.createContainer(spec, containerName);
	await deps.engine.startContainer(created.Id);
	return { containerId: created.Id, containerName };
}

export { DockerApiError };
export { emitDeploymentEvent };
