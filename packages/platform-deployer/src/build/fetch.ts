// Release artifact retrieval for clusters, leaving the single-host path untouched.
//
// Single host: the publishing worker and this deployer share RELEASES_DIR, so the artifact directory
// resolved from the release row is already readable and there is nothing to fetch.
// Cluster: the worker may be on another machine, so the artifact arrives as one tar from the
// S3-compatible store and is unpacked into a throwaway directory that presents exactly the layout
// inspectReleaseArtifact expects (static/, server/, manifest.json).
//
// Extraction shells out to GNU tar (present in node:24-bookworm-slim; 1.34 measured) rather than
// reusing tar/read.ts: that reader buffers captured payloads in memory and is capped for small data
// files, while an artifact can be ~128 MB (server/node_modules) and must stream straight to disk.
import { execFile } from "node:child_process";
import { createWriteStream } from "node:fs";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pipeline } from "node:stream/promises";
import { promisify } from "node:util";
import { type ObjectStore, type ObjectStoreConfig, releaseArtifactKey } from "@nexbuild/platform-shared/storage";

const execFileAsync = promisify(execFile);
const EXTRACT_TIMEOUT_MS = 300_000;

export interface FetchedArtifact {
	/** directory to hand to buildReleaseContext */
	dir: string;
	/** temp root that MUST be removed after the build; null when the local dir was used as-is */
	cleanupRoot: string | null;
}

/**
 * Resolve the directory buildReleaseContext should read. With object storage disabled this returns
 * the local path unchanged (the single-host behaviour, byte for byte); otherwise it downloads the
 * release's artifact tar and unpacks it into a temp directory.
 */
export async function fetchReleaseArtifact(input: {
	store: ObjectStore | null;
	config: ObjectStoreConfig | null;
	localDir: string;
	projectId: string;
	releaseSeq: number;
}): Promise<FetchedArtifact> {
	const { store, config } = input;
	if (store === null || config === null) return { dir: input.localDir, cleanupRoot: null };

	const key = releaseArtifactKey(config, input.projectId, input.releaseSeq);
	const root = await mkdtemp(join(tmpdir(), "nb-artifact-"));
	const archive = join(root, "artifact.tar");
	const dir = join(root, "artifact");
	try {
		// streamed to disk, never buffered: the deployer is capped at 1 GB and the build context that
		// follows is itself held in memory
		await pipeline(await store.get(key), createWriteStream(archive));
		await mkdir(dir, { recursive: true });
		// --no-same-owner: the tar may carry uid 0 from a worker that ran as root, and this process is
		// uid 1000. Member names are relative by construction (our own publish pipeline packs `.`).
		await execFileAsync("tar", ["-xf", archive, "-C", dir, "--no-same-owner"], {
			timeout: EXTRACT_TIMEOUT_MS,
			maxBuffer: 1024 * 1024,
		});
		return { dir, cleanupRoot: root };
	} catch (error) {
		await rm(root, { recursive: true, force: true });
		throw error;
	}
}

/** Remove a fetched artifact's temp tree. A no-op for the local (single-host) path. */
export async function releaseFetchedArtifact(fetched: FetchedArtifact): Promise<void> {
	if (fetched.cleanupRoot === null) return;
	await rm(fetched.cleanupRoot, { recursive: true, force: true });
}
