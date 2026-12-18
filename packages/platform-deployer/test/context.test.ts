import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { artifactDirFromRow, buildReleaseContext, releaseDockerfile } from "../src/build/context.ts";
import { scanTarStream } from "../src/tar/read.ts";

function makeArtifactDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "nb-context-test-"));
	mkdirSync(join(dir, "static", "assets"), { recursive: true });
	mkdirSync(join(dir, "server"), { recursive: true });
	writeFileSync(join(dir, "static", "index.html"), "<html>hi</html>");
	writeFileSync(join(dir, "static", "assets", "app.js"), "console.log(1)");
	writeFileSync(join(dir, "server", "server.js"), "require('http')");
	writeFileSync(join(dir, "manifest.json"), JSON.stringify({ kind: "node", entry: "server/server.js" }));
	writeFileSync(join(dir, "source.tar.gz"), "frozen source that must not be packed");
	return dir;
}

describe("releaseDockerfile", () => {
	test("builds COPY layers on the platform base image only", () => {
		const dockerfile = releaseDockerfile({ baseImage: "nexbuild-app-runtime:1", hasStatic: true, hasServer: true });
		expect(dockerfile).toContain("FROM nexbuild-app-runtime:1");
		expect(dockerfile).toContain("COPY static/ /app/static/");
		expect(dockerfile).toContain("COPY server/ /app/server/");
		expect(dockerfile.trim().endsWith("USER node")).toBe(true);
	});

	test("omits the server layer for static-only releases", () => {
		const dockerfile = releaseDockerfile({ baseImage: "nexbuild-app-runtime:1", hasStatic: true, hasServer: false });
		expect(dockerfile).not.toContain("COPY server/");
	});
});

describe("buildReleaseContext", () => {
	test("packs Dockerfile + manifest + artifacts and excludes source.tar.gz", async () => {
		const dir = makeArtifactDir();
		try {
			const result = await buildReleaseContext({ artifactDir: dir, baseImage: "nexbuild-app-runtime:1" });
			expect(result.hadServer).toBe(true);
			expect(result.hadStatic).toBe(true);
			expect(result.files).toBe(3); // index.html + assets/app.js + server/server.js
			const names = (
				await scanTarStream(Readable.from([result.context]), {
					onEntry: (entry) => (entry.type === "file" ? "capture" : "skip"),
				})
			).captured;
			expect([...names.keys()].sort()).toEqual([
				"Dockerfile",
				"manifest.json",
				"server/server.js",
				"static/assets/app.js",
				"static/index.html",
			]);
			expect(names.get("Dockerfile")?.toString("utf8")).toContain("FROM nexbuild-app-runtime:1");
			expect(names.get("manifest.json")?.toString("utf8")).toContain('"kind": "node"');
			expect([...names.keys()].some((name) => name.includes("source.tar.gz"))).toBe(false);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("refuses contexts larger than the configured cap", async () => {
		const dir = mkdtempSync(join(tmpdir(), "nb-context-big-"));
		try {
			mkdirSync(join(dir, "static"), { recursive: true });
			writeFileSync(join(dir, "static", "big.bin"), Buffer.alloc(4096, 1));
			await expect(
				buildReleaseContext({ artifactDir: dir, baseImage: "nexbuild-app-runtime:1", maxBytes: 1024 }),
			).rejects.toThrow(/exceeds 0MB|exceeds/);
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("artifactDirFromRow", () => {
	test("keeps container paths and rewrites foreign roots", () => {
		expect(
			artifactDirFromRow({
				artifactPath: "/data/releases/p1/2",
				releasesDir: "/data/releases",
				projectId: "p1",
				releaseSeq: 2,
			}),
		).toBe("/data/releases/p1/2");
		expect(
			artifactDirFromRow({
				artifactPath: "/home/dev/.data/releases/p1/2",
				releasesDir: "/data/releases",
				projectId: "p1",
				releaseSeq: 2,
			}),
		).toBe("/data/releases/p1/2");
		expect(
			artifactDirFromRow({ artifactPath: null, releasesDir: "/data/releases", projectId: "p1", releaseSeq: 3 }),
		).toBe("/data/releases/p1/3");
	});
});
