// S3-compatible object storage for release artifacts (multi-node clusters).
//
// Why artifacts and not workspaces: a release artifact is immutable — written once by the publishing
// worker, read once by whichever node's deployer builds the image. That is exactly what object
// storage is for. A live workspace is the opposite: the engine runs `npm install`, vite and
// high-frequency read/write/rename inside it, which object stores do not support reliably (even
// FUSE-mounted ones lose random-write, rename-atomicity and locking semantics), so workspaces stay
// on the local disk of the node that generates them. App data (`deploy/data/apps`) stays local too:
// it is bind-mounted into a container on that node.
//
// Unconfigured (no endpoint or no bucket) means DISABLED: callers keep reading/writing the local
// RELEASES_DIR and the single-host code path is exactly what it was before clustering existed.
import type { Readable } from "node:stream";

export interface ObjectStoreConfig {
	/** S3-compatible endpoint, e.g. http://seaweedfs:8333 or https://s3.ru-north-1.rustfs.local */
	endpoint: string;
	bucket: string;
	region: string;
	/** empty is legal: SeaweedFS/RustFS/MinIO commonly run without auth, AWS then uses IRSA/env */
	accessKeyId: string;
	secretAccessKey: string;
	/** SeaweedFS/RustFS/MinIO require path-style addressing; virtual-host style only works on AWS */
	forcePathStyle: boolean;
	/** key prefix isolating this installation inside a shared bucket (no leading/trailing slash) */
	prefix: string;
}

export interface ObjectStat {
	size: number;
	lastModified: Date | null;
}

/** Minimal object surface the platform needs. One implementation covers every S3-compatible store. */
export interface ObjectStore {
	put(key: string, body: Readable | Uint8Array, contentType?: string): Promise<void>;
	/** Streamed, never buffered whole: an artifact tar can be ~100 MB (server/node_modules). */
	get(key: string): Promise<Readable>;
	head(key: string): Promise<ObjectStat | null>;
	delete(key: string): Promise<void>;
}

export class ObjectStoreError extends Error {
	readonly key: string;
	readonly operation: string;

	constructor(operation: string, key: string, message: string) {
		super(`object store ${operation} ${key}: ${message}`);
		this.name = "ObjectStoreError";
		this.operation = operation;
		this.key = key;
	}
}

function trimSlashes(value: string): string {
	return value.replace(/^\/+/, "").replace(/\/+$/, "");
}

/**
 * Read the store configuration from the environment, or null when object storage is disabled.
 * Endpoint AND bucket are both required; everything else has a working default.
 */
export function loadObjectStoreConfig(env: NodeJS.ProcessEnv = process.env): ObjectStoreConfig | null {
	const endpoint = (env.NB_OBJECT_STORE_ENDPOINT ?? "").trim();
	const bucket = (env.NB_OBJECT_STORE_BUCKET ?? "").trim();
	if (endpoint === "" || bucket === "") return null;
	const prefix = trimSlashes((env.NB_OBJECT_STORE_PREFIX ?? "nexbuild").trim());
	return {
		endpoint,
		bucket,
		region: (env.NB_OBJECT_STORE_REGION ?? "").trim() || "us-east-1",
		accessKeyId: env.NB_OBJECT_STORE_ACCESS_KEY ?? "",
		secretAccessKey: env.NB_OBJECT_STORE_SECRET_KEY ?? "",
		forcePathStyle: (env.NB_OBJECT_STORE_PATH_STYLE ?? "1").trim() !== "0",
		prefix: prefix === "" ? "nexbuild" : prefix,
	};
}

/** Object key of one release's packed artifact tree (`static/`, `server/`, `manifest.json`). */
export function releaseArtifactKey(config: ObjectStoreConfig, projectId: string, releaseSeq: number): string {
	return `${config.prefix}/releases/${projectId}/${releaseSeq}/artifact.tar`;
}

/**
 * Object key of a project's workspace relocation snapshot.
 *
 * One mutable slot per project, overwritten after every turn. This does NOT contradict the note at
 * the top of this file: the engine still runs against the local disk, and the store only carries an
 * inert tar between nodes so a turn rescheduled onto a worker that never saw the project can resume
 * instead of starting over. It is an optimization — losing the snapshot costs an npm install and a
 * cold pi session, never user data, which is why the key holds no version or sequence.
 */
export function workspaceSnapshotKey(config: ObjectStoreConfig, projectId: string): string {
	return `${config.prefix}/workspaces/${projectId}/workspace.tar`;
}

/**
 * Object key of one VERSIONED code snapshot (an nb_code_snapshots row), so a restore/preview/publish
 * job picked up by a node that never packed the tar can pull it. Unlike workspaceSnapshotKey this is
 * immutable and versioned: `storageKey` is the row's own `<projectHash>/<turnIndex>-<turnId>.tar`,
 * which already embeds the project hash, so one object per snapshot row, pruned when the row is.
 */
export function codeSnapshotKey(config: ObjectStoreConfig, storageKey: string): string {
	return `${config.prefix}/snapshots/${storageKey}`;
}
