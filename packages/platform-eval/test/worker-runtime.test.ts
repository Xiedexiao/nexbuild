import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { describe, it } from "vitest";

const repositoryRoot = fileURLToPath(new URL("../../../", import.meta.url));
const workerRoot = join(repositoryRoot, "packages/platform-worker");

describe("compiled worker runtime", () => {
	it("loads the RSI processor and eval runner from the worker output tree", async () => {
		// Source loaders can resolve cross-package .ts imports that emitted Node modules cannot.
		// Keep this output isolated from dist so stale build artifacts cannot hide missing files.
		const output = await mkdtemp(join(workerRoot, ".eval-runtime-"));
		try {
			execFileSync(
				process.execPath,
				[
					join(repositoryRoot, "node_modules/@typescript/native-preview/bin/tsgo.js"),
					"-p",
					"tsconfig.build.json",
					"--outDir",
					output,
					"--noEmitOnError",
				],
				{ cwd: workerRoot, timeout: 60_000, encoding: "utf8", stdio: "pipe" },
			);
			const probe = join(output, "probe.mjs");
			await writeFile(
				probe,
				[
					'import assert from "node:assert/strict";',
					`import { handleRsiJob } from ${JSON.stringify(pathToFileURL(resolve(output, "rsi/processor.js")).href)};`,
					`import { runEvalCase } from ${JSON.stringify(pathToFileURL(resolve(output, "eval/runner.js")).href)};`,
					'assert.equal(typeof handleRsiJob, "function");',
					'assert.equal(typeof runEvalCase, "function");',
					"process.exit(0);",
				].join("\n"),
			);
			execFileSync(process.execPath, [probe], {
				cwd: repositoryRoot,
				env: { ...process.env, PI_OFFLINE: "1" },
				timeout: 60_000,
				encoding: "utf8",
				stdio: "pipe",
			});
		} finally {
			await rm(output, { recursive: true, force: true });
		}
	}, 180_000);
});
