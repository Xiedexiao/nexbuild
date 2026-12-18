// Naming + labelling conventions for platform-managed Docker resources (20-deployment.md §2.3).
// Everything the deployer creates carries com.nexbuild.managed=true plus project/release labels, and
// the deployer refuses to touch any resource without that marker.
import { createHash } from "node:crypto";
import { join } from "node:path";

export const MANAGED_LABEL = "com.nexbuild.managed";
export const PROJECT_LABEL = "com.nexbuild.project";
export const RELEASE_LABEL = "com.nexbuild.release";
export const RELEASE_SEQ_LABEL = "com.nexbuild.release_seq";
export const SLUG_LABEL = "com.nexbuild.slug";
/** Distinguishes app containers from short-lived deployer helpers (data browse / backup). */
export const ROLE_LABEL = "com.nexbuild.role";
/** where app data lives inside the deployer container (bound from NB_APP_DATA_HOST_DIR) */
export const APP_DATA_CONTAINER_DIR = "/data/apps";
export const ROLE_APP = "app";
export const ROLE_DATA_HELPER = "data-helper";
export const ROLE_BACKUP = "backup";

/**
 * Docker repository/tag components are lowercase `[a-z0-9]` with `.`, `_`, `-` separators, while
 * project slugs may contain uppercase letters. Container names, image references and network aliases
 * all use this normalized form so they never drift apart.
 */
export function dockerSafeSlug(slug: string): string {
	// Every run of characters outside [a-z0-9] becomes ONE dash. Collapsing only "-" runs (the old
	// behaviour) left "_"/"-" adjacency like "e2e-_v-m5-3y", which Docker's repository grammar
	// `[a-z0-9]+((.|_|__|-+)[a-z0-9]+)*` rejects (a single "-" next to "_" is illegal), so the release
	// image reference failed every build/inspect with 400 "invalid reference format".
	// NOTE: slugs containing "_", "." or mixed separators map to a different tag than before.
	const trimmed = slug
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "");
	return trimmed === "" ? "app" : trimmed;
}

/**
 * Short stable key for helper container names. NOTE: never use this for storage directories — our
 * ids are uuidv7, so the first 8 hex characters are the millisecond timestamp and every project
 * created in the same ~65s window would collapse onto one key.
 */
export function projectKey8(projectId: string): string {
	const compact = projectId.replaceAll("-", "").toLowerCase();
	return compact.slice(0, 8);
}

/** sha256hex(projectId) — 64 bits of hash, safe for per-project host directories. */
export function projectHash16(projectId: string): string {
	return createHash("sha256").update(projectId).digest("hex").slice(0, 16);
}

/** Container name contract: nb-app-{slug}-r{seq}. */
export function appContainerName(slug: string, releaseSeq: number): string {
	return `nb-app-${dockerSafeSlug(slug)}-r${releaseSeq}`;
}

/**
 * Image reference for one release: `nexbuild-app/{slug}:r{seq}`.
 *
 * 20-deployment.md §2.2 writes this as `nexbuild-app:{slug}:r{seq}`, but that string is NOT a valid
 * Docker reference — `docker tag nexbuild-app:demo:r1` fails with "invalid reference format" (the
 * daemon reads the first colon as a registry separator and rejects the second one). The slash form
 * carries the same information in a reference the Engine accepts; the tag stays `r{seq}`.
 */
export function appImageRef(slug: string, releaseSeq: number): string {
	return `nexbuild-app/${dockerSafeSlug(slug)}:r${releaseSeq}`;
}

/**
 * Persistent app data lives in a host directory, not a Docker volume (user requirement: zero
 * docker-managed volumes, everything under deploy/data/). Layout:
 *   host      {NB_APP_DATA_HOST_DIR}/{projectHash16}      e.g. deploy/data/apps/3f9c1d0ab7e24518
 *   deployer  {APP_DATA_CONTAINER_DIR}/{projectHash16}    /data/apps/3f9c1d0ab7e24518 (same dir, bound)
 *   app       /data                                       bound from the host path above
 * The directory name is sha256hex(projectId).slice(0, 16) — the same convention as the workspace
 * directory (sha256hex(projectId).slice(0, 24)), and NOT a prefix of the uuid: uuidv7 starts with a
 * millisecond timestamp, so any prefix-based key maps every project created in the same time window
 * onto one directory (cross-project data sharing, and purge deleting a neighbour's data).
 */
export function appDataSubdir(projectId: string): string {
	return projectHash16(projectId);
}

/** Directory of one project's app data inside the deployer (and every helper container). */
export function appDataContainerDir(projectId: string, root: string): string {
	return join(root, appDataSubdir(projectId));
}

export interface AppLabelInput {
	projectId: string;
	releaseId: string;
	releaseSeq: number;
	slug: string;
}

/** Labels every managed app container/volume/image carries. */
export function appLabels(input: AppLabelInput): Record<string, string> {
	return {
		[MANAGED_LABEL]: "true",
		[PROJECT_LABEL]: input.projectId,
		[RELEASE_LABEL]: input.releaseId,
		[RELEASE_SEQ_LABEL]: String(input.releaseSeq),
		[SLUG_LABEL]: dockerSafeSlug(input.slug),
		[ROLE_LABEL]: ROLE_APP,
	};
}

export function volumeLabels(input: { projectId: string; slug: string }): Record<string, string> {
	return {
		[MANAGED_LABEL]: "true",
		[PROJECT_LABEL]: input.projectId,
		[SLUG_LABEL]: dockerSafeSlug(input.slug),
		[ROLE_LABEL]: "app-data",
	};
}

/** Short-lived helper container name; includes a nonce so concurrent reads never collide. */
export function helperContainerName(projectId: string, role: string, nonce: string): string {
	return `nb-${role}-${projectKey8(projectId)}-${nonce}`;
}

/** true when a container/summary belongs to the platform (never adopt foreign resources). */
export function isManaged(labels: Record<string, string> | null | undefined): boolean {
	return labels?.[MANAGED_LABEL] === "true";
}

export function labelValue(labels: Record<string, string> | null | undefined, key: string): string | null {
	const value = labels?.[key];
	return value === undefined || value === "" ? null : value;
}
