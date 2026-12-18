// Orphan reclaim after an ungraceful worker death. Runtime children are spawned detached (own
// process group) so they survive `kill -9` of the worker while staying recorded in
// nb_releases.runtime_pid. Before starting a replacement we terminate that leftover — but only
// after /proc confirms the pid really is our app (cmdline mentions the artifact dir, or its cwd is
// inside it): pids are recycled quickly in a container and killing an unrelated child (pi engine,
// preview, npm) would be far worse than leaking one process.
import { readFile, readlink } from "node:fs/promises";
import type { Logger } from "../lib/log.ts";
import { isProcessAlive, killProcessTree } from "../lib/proc.ts";

export interface ProcessIdentity {
	cmdline: string | null;
	cwd: string | null;
}

const RECLAIM_GRACE_MS = 1_000;

/** Pure identity check (unit-tested): does this process belong to the given release artifact? */
export function isOwnRuntimeProcess(identity: ProcessIdentity, artifactDir: string): boolean {
	if (artifactDir === "") return false;
	const matches = (value: string | null): boolean => value?.includes(artifactDir) ?? false;
	return matches(identity.cmdline) || matches(identity.cwd);
}

async function readIdentity(pid: number): Promise<ProcessIdentity> {
	const [cmdline, cwd] = await Promise.all([
		readFile(`/proc/${pid}/cmdline`, "utf8").catch(() => null),
		readlink(`/proc/${pid}/cwd`).catch(() => null),
	]);
	return {
		cmdline: cmdline === null ? null : cmdline.split("\u0000").join(" ").trim(),
		cwd,
	};
}

/**
 * Terminate a leftover runtime process recorded in the DB. Returns true when a process was killed;
 * never throws (a failed reclaim only means a leaked process, so the caller still starts fresh).
 */
export async function reclaimRuntimeProcess(pid: number | null, artifactDir: string, log: Logger): Promise<boolean> {
	if (pid === null || pid === process.pid || !isProcessAlive(pid)) return false;
	try {
		const identity = await readIdentity(pid);
		if (!isOwnRuntimeProcess(identity, artifactDir)) {
			log.warn("stale runtime pid left alone (identity mismatch)", { pid, artifactDir });
			return false;
		}
		log.warn("reclaiming orphaned runtime process", { pid, artifactDir });
		killProcessTree(pid, "SIGTERM");
		await new Promise((resolve) => setTimeout(resolve, RECLAIM_GRACE_MS));
		if (isProcessAlive(pid)) killProcessTree(pid, "SIGKILL");
		return true;
	} catch (error) {
		log.warn("runtime pid reclaim failed", { pid, error: String(error) });
		return false;
	}
}
