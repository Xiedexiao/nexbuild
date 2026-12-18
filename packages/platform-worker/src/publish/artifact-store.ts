// Release artifact mirroring to object storage (multi-node clusters).
//
// A release artifact is immutable: the publishing worker writes it once, and whichever node's
// deployer builds the image reads it once. On a single host both sides see the same RELEASES_DIR, so
// nothing has to move. In a cluster they are different machines, so the artifact must live somewhere
// every node can reach — that is what this module uploads.
//
// With NB_OBJECT_STORE_* unset this is a NO-OP and the publish pipeline behaves exactly as it did
// before clustering existed (the deployer then reads the artifact from its local RELEASES_DIR).
import { readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { type ObjectStore, type ObjectStoreConfig, releaseArtifactKey } from "@nexbuild/platform-shared/storage";
import { runCommand, toTarPath } from "../lib/proc.ts";

/**
 * source.tar.gz is the frozen SOURCE snapshot (export/audit), not a build input: the deployer's
 * release build context deliberately excludes it, so it must not ride along in artifact.tar.
 */
const EXCLUDE_FROM_ARTIFACT = "./source.tar.gz";

const PACK_TIMEOUT_MS = 300_000;

export interface ArtifactUploadResult {
	uploaded: boolean;
	key: string | null;
	bytes: number;
}

/**
 * Pack {static/, server/, manifest.json} into one tar and upload it under the release's object key.
 * Packing shells out to the system tar — the same tool createSourceTarGz uses — so symlinks, modes
 * and pax headers survive exactly as GNU tar wrote them, and the deployer can unpack with `tar -xf`
 * into the directory layout inspectReleaseArtifact already expects.
 */
export async function uploadReleaseArtifact(input: {
	store: ObjectStore | null;
	config: ObjectStoreConfig | null;
	artifactDir: string;
	projectId: string;
	releaseSeq: number;
}): Promise<ArtifactUploadResult> {
	const { store, config } = input;
	if (store === null || config === null) return { uploaded: false, key: null, bytes: 0 };
	const key = releaseArtifactKey(config, input.projectId, input.releaseSeq);
	const tmp = join(tmpdir(), `nb-artifact-${process.pid}-${Date.now()}.tar`);
	try {
		const packed = await runCommand(
			"tar",
			["-cf", toTarPath(tmp), "-C", toTarPath(input.artifactDir), `--exclude=${EXCLUDE_FROM_ARTIFACT}`, "."],
			{ cwd: input.artifactDir, timeoutMs: PACK_TIMEOUT_MS },
		);
		if (packed.code !== 0) {
			throw new Error(`artifact tar failed (code=${packed.code}): ${packed.stderr.slice(0, 400)}`);
		}
		// Uploaded as a buffer, not a stream: a known Content-Length avoids aws-chunked transfer
		// encoding, which not every S3-compatible store implements. NB_BUILD_CONTEXT_MAX_BYTES on the
		// deployer side already bounds how large this can legitimately be.
		const bytes = await readFile(tmp);
		await store.put(key, bytes, "application/x-tar");
		return { uploaded: true, key, bytes: bytes.byteLength };
	} finally {
		await rm(tmp, { force: true });
	}
}
