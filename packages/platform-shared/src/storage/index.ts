// Object-storage entry point (`@nexbuild/platform-shared/storage`).
//
// Deliberately NOT re-exported from the package root: platform-web imports the root entry, and the
// S3 client pulls in a Node-only dependency tree that must never enter the browser bundle. Import
// this subpath from server-side packages only (platform-worker, platform-deployer).
import { S3ObjectStore } from "./s3.ts";
import type { ObjectStore, ObjectStoreConfig } from "./types.ts";

export { MemoryObjectStore } from "./memory.ts";
export { S3ObjectStore } from "./s3.ts";
export {
	codeSnapshotKey,
	loadObjectStoreConfig,
	type ObjectStat,
	type ObjectStore,
	type ObjectStoreConfig,
	ObjectStoreError,
	releaseArtifactKey,
	workspaceSnapshotKey,
} from "./types.ts";

/**
 * Build the store for a resolved config. `null` means object storage is disabled and the caller must
 * keep using the local RELEASES_DIR — that is the single-host path and it is unchanged by clustering.
 */
export function createObjectStore(config: ObjectStoreConfig): ObjectStore {
	return new S3ObjectStore(config);
}
