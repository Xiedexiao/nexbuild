import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
	MemoryObjectStore,
	type ObjectStoreConfig,
	ObjectStoreError,
	releaseArtifactKey,
} from "@nexbuild/platform-shared/storage";
import { describe, expect, test } from "vitest";
import { fetchReleaseArtifact, releaseFetchedArtifact } from "../src/build/fetch.ts";

const config: ObjectStoreConfig = {
	endpoint: "http://unused",
	bucket: "nexbuild",
	region: "us-east-1",
	accessKeyId: "",
	secretAccessKey: "",
	forcePathStyle: true,
	prefix: "nexbuild",
};
const projectId = "01a0d513-1233-7b05-b4df-15d8d21bdd04";
const releaseSeq = 3;

/** Lay out an artifact tree the way the publish pipeline does, then pack it as the worker packs it. */
function makeArtifactTar(root: string, options: { withServer: boolean }): string {
	const artifactDir = join(root, "artifact");
	mkdirSync(join(artifactDir, "static"), { recursive: true });
	writeFileSync(join(artifactDir, "static", "index.html"), "<html>hi</html>");
	writeFileSync(join(artifactDir, "manifest.json"), JSON.stringify({ kind: "static" }));
	// the frozen SOURCE snapshot must never ride along: the release build context excludes it
	writeFileSync(join(artifactDir, "source.tar.gz"), "source-snapshot-not-an-artifact");
	if (options.withServer) {
		mkdirSync(join(artifactDir, "server"), { recursive: true });
		writeFileSync(join(artifactDir, "server", "server.js"), "console.log(1)");
	}
	const tarPath = join(root, "artifact.tar");
	execFileSync("tar", ["-cf", tarPath, "-C", artifactDir, "--exclude=./source.tar.gz", "."]);
	return tarPath;
}

describe("fetchReleaseArtifact", () => {
	test("is a pass-through to the local dir when object storage is disabled", async () => {
		const root = mkdtempSync(join(tmpdir(), "nb-fetch-local-"));
		try {
			const fetched = await fetchReleaseArtifact({
				store: null,
				config: null,
				localDir: root,
				projectId,
				releaseSeq,
			});
			expect(fetched).toEqual({ dir: root, cleanupRoot: null });
			// and releasing it must NOT delete the caller's real artifact directory
			await releaseFetchedArtifact(fetched);
			expect(existsSync(root)).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("downloads and unpacks the artifact into the layout inspectReleaseArtifact expects", async () => {
		const root = mkdtempSync(join(tmpdir(), "nb-fetch-"));
		try {
			const store = new MemoryObjectStore();
			const tarPath = makeArtifactTar(root, { withServer: true });
			const key = releaseArtifactKey(config, projectId, releaseSeq);
			await store.put(key, readFileSync(tarPath), "application/x-tar");

			const fetched = await fetchReleaseArtifact({
				store,
				config,
				localDir: join(root, "does-not-exist"),
				projectId,
				releaseSeq,
			});
			try {
				expect(fetched.cleanupRoot).not.toBeNull();
				expect(existsSync(join(fetched.dir, "static", "index.html"))).toBe(true);
				expect(existsSync(join(fetched.dir, "server", "server.js"))).toBe(true);
				expect(readFileSync(join(fetched.dir, "manifest.json"), "utf8")).toContain('"kind"');
				// the source snapshot is deliberately excluded from the build input
				expect(existsSync(join(fetched.dir, "source.tar.gz"))).toBe(false);
			} finally {
				await releaseFetchedArtifact(fetched);
			}
			// the temp tree is gone, and the local dir was never touched
			if (fetched.cleanupRoot !== null) expect(existsSync(fetched.cleanupRoot)).toBe(false);
			expect(existsSync(join(root, "does-not-exist"))).toBe(false);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a static-only artifact unpacks without a server/ directory", async () => {
		const root = mkdtempSync(join(tmpdir(), "nb-fetch-static-"));
		try {
			const store = new MemoryObjectStore();
			await store.put(
				releaseArtifactKey(config, projectId, releaseSeq),
				readFileSync(makeArtifactTar(root, { withServer: false })),
			);
			const fetched = await fetchReleaseArtifact({
				store,
				config,
				localDir: root,
				projectId,
				releaseSeq,
			});
			try {
				expect(existsSync(join(fetched.dir, "static", "index.html"))).toBe(true);
				expect(existsSync(join(fetched.dir, "server"))).toBe(false);
			} finally {
				await releaseFetchedArtifact(fetched);
			}
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("a missing object surfaces as ObjectStoreError, not as an empty build context", async () => {
		const store = new MemoryObjectStore();
		await expect(
			fetchReleaseArtifact({
				store,
				config,
				localDir: "/nonexistent",
				projectId,
				releaseSeq,
			}),
		).rejects.toBeInstanceOf(ObjectStoreError);
	});
});
