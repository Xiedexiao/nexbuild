// Host-path resolution for the deployer's bind-mounted data.
//
// App data is a HOST bind (deploy/data/apps), so the Engine needs an absolute host path. It is either
// configured explicitly or derived from this container's own /data/apps mount — never guessed from
// the cwd, which differs between `cd deploy && docker compose …` and the documented root-level
// `docker compose -f deploy/docker-compose.yml …` form.
import { hostDirName, isAbsoluteHostPath, joinHostPath, normalizeHostPath } from "./hostpath.ts";

/** Minimal Engine surface this module needs (DockerEngine.inspectContainer satisfies it). */
export interface ContainerMountProbe {
	inspectContainer(id: string): Promise<{ Mounts: { Source: string; Destination: string }[] } | null>;
}

export interface AppDataPathEnv {
	appDataHostDir: string;
	appDataContainerDir: string;
	releasesDir: string;
}

export interface PathLogger {
	info(message: string, meta?: unknown): void;
	warn(message: string, meta?: unknown): void;
}

/**
 * Absolute host directory that holds every app's persistent data. Priority:
 *   1. NB_APP_DATA_HOST_DIR, which MUST be absolute (a relative value would make the Engine create a
 *      root-owned directory relative to the daemon's own cwd);
 *   2. the Source of this container's own mount at NB_APP_DATA_CONTAINER_DIR;
 *   3. a sibling "apps" directory next to the releases mount;
 * otherwise it fails with an actionable message instead of deploying an app nobody can write to.
 * "Absolute" covers both host styles: a Linux path ("/srv/…") and the Windows drive path Docker
 * Desktop reports for a bind mount ("E:\repo\deploy\data\apps"). The result is always canonicalized
 * (Windows -> backslashes) so it byte-matches the Source the daemon echoes back for drift detection.
 */
export async function resolveAppDataHostDir(
	env: AppDataPathEnv,
	engine: ContainerMountProbe,
	log: PathLogger,
	selfContainerId: string | undefined = process.env.HOSTNAME,
): Promise<string> {
	const configured = env.appDataHostDir;
	if (configured !== "") {
		if (!isAbsoluteHostPath(configured)) {
			throw new Error(
				`NB_APP_DATA_HOST_DIR must be an ABSOLUTE host path (got "${configured}"). It is the host ` +
					"directory bound to /data/apps; a relative value would make the Engine create a root-owned " +
					"directory relative to the daemon's cwd. Set e.g. NB_APP_DATA_HOST_DIR=/abs/path/deploy/data/apps " +
					"(Linux) or NB_APP_DATA_HOST_DIR=E:\\repo\\deploy\\data\\apps (Docker Desktop on Windows).",
			);
		}
		return normalizeHostPath(configured);
	}
	const selfId = selfContainerId ?? "";
	if (selfId !== "") {
		try {
			const self = await engine.inspectContainer(selfId);
			const mount = self?.Mounts.find((entry) => entry.Destination === env.appDataContainerDir);
			if (mount !== undefined && isAbsoluteHostPath(mount.Source)) return normalizeHostPath(mount.Source);
			const releases = self?.Mounts.find((entry) => entry.Destination === env.releasesDir);
			if (releases !== undefined && isAbsoluteHostPath(releases.Source)) {
				return joinHostPath(hostDirName(releases.Source), "apps");
			}
		} catch (error) {
			log.warn("could not derive the app data host directory from this container", { error: String(error) });
		}
	}
	throw new Error(
		`cannot determine the HOST path of ${env.appDataContainerDir}. Bind ./data/apps to it (compose does) ` +
			"or set NB_APP_DATA_HOST_DIR to an absolute host path.",
	);
}
