// Host-path helpers for the app data bind mount.
//
// The deployer runs in a Linux container, so `node:path` is POSIX — but the paths it handles here are
// HOST paths reported by the Docker Engine. On Docker Desktop for Windows a bind mount's Source is a
// Windows path (measured on Docker Desktop 4.48 / engine 28.5.1: `E:\code\nexbuild\deploy\data\apps`),
// and the daemon echoes that string back verbatim in a container's Mounts. Running it through the
// posix helpers mangles it: `posix.resolve("E:\\x")` prepends the cwd (`/app/E:\x`) and
// `posix.dirname` returns "." because the string holds no "/".
//
// These helpers dispatch on the style of the path they are given, so one code path serves a Linux
// host ("/srv/…"), a Docker Desktop host ("E:\…") and container-internal paths ("/data/apps").
// Windows results are canonicalized to backslashes: describeStorageMismatch (deploy/plan.ts)
// compares the computed directory against the container's echoed Source byte-for-byte, so a single
// canonical form is what stops the reconciler recreating containers forever.
import { dirname as posixDirName, join as posixJoin } from "node:path/posix";

const DRIVE_ROOT = /^[A-Za-z]:[\\/]/;
const DRIVE_ONLY = /^[A-Za-z]:$/;
// only backslash UNC is treated as Windows: a leading "//" is a legal (if odd) posix path
const UNC_ROOT = /^\\\\[^\\/]+[\\/]/;

/** true for `C:\x`, `C:/x` and UNC `\\server\share` — what Docker Desktop reports as a Source. */
export function isWindowsHostPath(path: string): boolean {
	return DRIVE_ROOT.test(path) || UNC_ROOT.test(path);
}

/** Absolute in EITHER host style. Bare `isAbsolute` is posix inside this container. */
export function isAbsoluteHostPath(path: string): boolean {
	return isWindowsHostPath(path) || path.startsWith("/");
}

/** Canonical form of a host path: Windows separators become backslashes, posix paths are untouched. */
export function normalizeHostPath(path: string): string {
	return isWindowsHostPath(path) ? path.replaceAll("/", "\\") : path;
}

/** Parent directory of a host path, keeping a drive/UNC root rooted instead of collapsing it. */
export function hostDirName(path: string): string {
	const normalized = normalizeHostPath(path);
	if (!isWindowsHostPath(normalized)) return posixDirName(normalized);
	const trimmed = normalized.replace(/\\+$/, "");
	const cut = trimmed.lastIndexOf("\\");
	if (cut < 0) return DRIVE_ONLY.test(trimmed) ? `${trimmed}\\` : trimmed;
	const head = trimmed.slice(0, cut);
	if (head === "") return "\\\\";
	return DRIVE_ONLY.test(head) ? `${head}\\` : head;
}

/** Join onto a host path, preserving `base`'s separator style. */
export function joinHostPath(base: string, ...parts: string[]): string {
	if (!isWindowsHostPath(base)) return posixJoin(base, ...parts);
	const root = normalizeHostPath(base).replace(/\\+$/, "");
	const tail = parts
		.map((part) => normalizeHostPath(part).replace(/^\\+|\\+$/g, ""))
		.filter((part) => part !== "")
		.join("\\");
	if (tail === "") return DRIVE_ONLY.test(root) ? `${root}\\` : root;
	return `${root}\\${tail}`;
}

/** true when `child` is strictly inside `parent` (separator-aware, either host style). */
export function isInsideHostPath(parent: string, child: string): boolean {
	const root = normalizeHostPath(parent).replace(/[\\/]+$/, "");
	const target = normalizeHostPath(child);
	const separator = isWindowsHostPath(parent) ? "\\" : "/";
	return target !== root && target.startsWith(`${root}${separator}`);
}
