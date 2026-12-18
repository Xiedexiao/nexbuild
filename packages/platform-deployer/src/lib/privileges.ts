// The deployer is the only platform service with the Docker socket mounted (20-deployment.md §7).
// On the host that socket is `root:docker 0660`, and the docker group id is host-specific, so the
// image starts as root, joins the socket's group, then drops to the unprivileged `node` identity
// before any platform work happens. Everything the process writes afterwards (releases volume,
// /tmp) is owned by the same uid the api/worker use, so shared volumes stay consistent.
import { accessSync, constants as fsConstants, statSync } from "node:fs";
import type { Logger } from "./log.ts";

/**
 * Readable description of why the Docker socket is unusable, or null when it is reachable.
 * The deployer must fail fast and loudly instead of queueing deployments it cannot execute.
 */
export function describeSocketAccess(socketPath: string): string | null {
	try {
		statSync(socketPath);
	} catch (error) {
		return `docker socket ${socketPath} is not mounted (${String(error)})`;
	}
	try {
		accessSync(socketPath, fsConstants.R_OK | fsConstants.W_OK);
		return null;
	} catch (error) {
		return (
			`docker socket ${socketPath} is present but not readable/writable by uid=${process.getuid?.() ?? "?"} ` +
			`(${String(error)}). The container must start as root so this process can stat the socket's ` +
			"group, join it and drop to uid 1000 (privileges.ts — compose's default; NB_DEPLOYER_DROP_PRIVS=0 " +
			"opts out). If you start it as a non-root user instead, grant the socket's host group via " +
			"compose group_add — the gid is host-specific (989/999/1001 native Linux, 0 in Docker Desktop)."
		);
	}
}

export interface PrivilegeDropOptions {
	socketPath: string;
	/** target identity, default 1000:1000 = the `node` user of the official images */
	uid?: number;
	gid?: number;
	env?: NodeJS.ProcessEnv;
	log?: Logger;
	/** injectable syscalls so the decision logic is unit-testable */
	getUid?: () => number;
	socketGid?: (path: string) => number;
	setGroups?: (groups: number[]) => void;
	setGid?: (gid: number) => void;
	setUid?: (uid: number) => void;
}

export interface PrivilegeDropResult {
	dropped: boolean;
	socketGid: number | null;
	reason: string;
}

/**
 * Ensure the process can talk to the Docker socket without running as root:
 *   root + socket gid G -> setgroups([G, gid]) -> setgid(gid) -> setuid(uid)
 * `NB_DEPLOYER_DROP_PRIVS=0` opts out (e.g. when compose already grants the group via group_add).
 * When the socket is missing the drop still happens: the container reports a clear engine error
 * instead of silently running as root.
 */
export function dropPrivilegesForDockerSocket(options: PrivilegeDropOptions): PrivilegeDropResult {
	const env = options.env ?? process.env;
	const log = options.log;
	const uid = options.uid ?? 1000;
	const gid = options.gid ?? 1000;
	const getUid = options.getUid ?? (() => process.getuid?.() ?? -1);
	const statGid =
		options.socketGid ??
		((path: string) => {
			const stats = statSync(path);
			return stats.gid;
		});

	if (env.NB_DEPLOYER_DROP_PRIVS === "0") {
		return { dropped: false, socketGid: null, reason: "disabled by NB_DEPLOYER_DROP_PRIVS=0" };
	}
	const currentUid = getUid();
	if (currentUid !== 0) {
		let socketGid: number | null = null;
		try {
			socketGid = statGid(options.socketPath);
		} catch {
			socketGid = null;
		}
		return {
			dropped: false,
			socketGid,
			reason: `already unprivileged (uid=${currentUid}); ensure the socket group is granted via group_add`,
		};
	}

	let socketGid: number | null = null;
	try {
		socketGid = statGid(options.socketPath);
	} catch (error) {
		log?.warn("docker socket not stat-able before privilege drop", {
			socketPath: options.socketPath,
			error: String(error),
		});
	}
	const groups = socketGid === null || socketGid === gid ? [gid] : [socketGid, gid];
	try {
		(options.setGroups ?? ((value: number[]) => process.setgroups?.(value)))(groups);
		(options.setGid ?? ((value: number) => process.setgid?.(value)))(gid);
		(options.setUid ?? ((value: number) => process.setuid?.(value)))(uid);
	} catch (error) {
		log?.error("privilege drop failed; continuing as root", { error: String(error) });
		return { dropped: false, socketGid, reason: `drop failed: ${String(error)}` };
	}
	if (getUid() !== uid) {
		// the syscalls exist but did not take effect (unusual container runtime): report loudly
		log?.error("privilege drop did not take effect", { uid: getUid(), expected: uid });
		return { dropped: false, socketGid, reason: `uid unchanged (${getUid()})` };
	}
	return {
		dropped: true,
		socketGid,
		reason: `uid=${uid} gid=${gid} groups=[${groups.join(",")}]`,
	};
}
