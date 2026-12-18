import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { scanTarStream, TAR_BLOCK, TarParser } from "../src/tar/read.ts";
import { createTar, TAR_BLOCK_SIZE } from "../src/tar/write.ts";

function streamOf(buffer: Buffer): Readable {
	return Readable.from([buffer]);
}

/** Independent checksum verification (the parser trusts the header; a real tar reader does not). */
function verifyChecksum(header: Buffer): boolean {
	const stored = Number.parseInt(header.subarray(148, 154).toString("utf8"), 8);
	let sum = 0;
	for (let i = 0; i < TAR_BLOCK_SIZE; i++) {
		sum += i >= 148 && i < 156 ? 0x20 : header[i];
	}
	return stored === sum;
}

describe("tar writer", () => {
	test("round-trips files and directories with a valid ustar checksum", async () => {
		const payload = Buffer.from("hello nexbuild\n", "utf8");
		const context = createTar([
			{ name: "Dockerfile", data: Buffer.from("FROM nexbuild-app-runtime:1\n", "utf8") },
			{ name: "static", type: "dir" },
			{ name: "static/index.html", data: payload, mtimeSeconds: 1_700_000_000 },
		]);
		expect(verifyChecksum(context.subarray(0, TAR_BLOCK_SIZE))).toBe(true);
		expect(context.length % TAR_BLOCK_SIZE).toBe(0);

		const result = await scanTarStream(streamOf(context), {
			onEntry: (entry) => (entry.type === "file" ? "capture" : "skip"),
		});
		expect(result.complete).toBe(true);
		expect(result.truncated).toBe(false);
		const names = result.entries.map((entry) => `${entry.type}:${entry.name}`);
		expect(names).toEqual(["file:Dockerfile", "dir:static/", "file:static/index.html"]);
		expect(result.captured.get("Dockerfile")?.toString("utf8")).toBe("FROM nexbuild-app-runtime:1\n");
		expect(result.captured.get("static/index.html")).toEqual(payload);
		const index = result.entries.find((entry) => entry.name === "static/index.html");
		expect(index?.mtimeMs).toBe(1_700_000_000_000);
		expect(index?.mode).toBe(0o644);
	});

	test("emits a PAX header for paths longer than 100 bytes", async () => {
		const longName = `server/${"deep/".repeat(30)}bundle.js`;
		expect(longName.length).toBeGreaterThan(100);
		const context = createTar([{ name: longName, data: Buffer.from("x", "utf8") }]);
		const result = await scanTarStream(streamOf(context));
		expect(result.entries).toHaveLength(1);
		expect(result.entries[0]?.name).toBe(longName);
		expect(result.entries[0]?.size).toBe(1);
	});

	test("handles an empty directory list and large-ish payload padding", async () => {
		const data = Buffer.alloc(TAR_BLOCK_SIZE + 7, 0x41);
		const context = createTar([{ name: "data/blob.bin", data }]);
		const result = await scanTarStream(streamOf(context), { onEntry: () => "capture" });
		expect(result.captured.get("data/blob.bin")?.length).toBe(data.length);
		expect(result.entries[0]?.size).toBe(data.length);
	});

	test("produces an archive GNU tar can read", () => {
		const context = createTar([
			{ name: "Dockerfile", data: Buffer.from("FROM scratch\n", "utf8") },
			{ name: "static", type: "dir" },
			{ name: "static/app.js", data: Buffer.from("console.log(1)\n", "utf8") },
		]);
		const dir = mkdtempSync(join(tmpdir(), "nb-tar-test-"));
		const file = join(dir, "context.tar");
		try {
			writeFileSync(file, context);
			const listing = execFileSync("tar", ["-tf", file], { encoding: "utf8" });
			expect(listing.split("\n").filter((line) => line !== "")).toEqual(["Dockerfile", "static/", "static/app.js"]);
			const content = execFileSync("tar", ["-xOf", file, "static/app.js"], { encoding: "utf8" });
			expect(content).toBe("console.log(1)\n");
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});
});

describe("tar reader", () => {
	test("stops at the byte budget and reports truncated", async () => {
		const entries = Array.from({ length: 40 }, (_, index) => ({
			name: `data/file-${index}.json`,
			data: Buffer.alloc(4096, 0x42),
		}));
		const context = createTar(entries);
		const result = await scanTarStream(streamOf(context), { maxTotalBytes: 8 * 1024 });
		expect(result.truncated).toBe(true);
		expect(result.complete).toBe(false);
		expect(result.bytes).toBeLessThanOrEqual(8 * 1024 + TAR_BLOCK);
		expect(result.entries.length).toBeLessThan(40);
	});

	test("caps a single captured file and flags truncation", async () => {
		const context = createTar([{ name: "data/big.txt", data: Buffer.alloc(5000, 0x43) }]);
		const result = await scanTarStream(streamOf(context), { maxCaptureBytes: 1024, onEntry: () => "capture" });
		expect(result.captured.get("data/big.txt")?.length).toBe(1024);
		expect(result.truncated).toBe(true);
		expect(result.entries[0]?.size).toBe(5000);
	});

	test("parses chunk boundaries in the middle of a header", async () => {
		const context = createTar([{ name: "a.txt", data: Buffer.from("abcdef", "utf8") }]);
		const parser = new TarParser({ onEntry: () => "capture" });
		for (let offset = 0; offset < context.length; offset += 7) {
			parser.push(context.subarray(offset, Math.min(offset + 7, context.length)));
		}
		parser.end();
		expect(parser.result.entries.map((entry) => entry.name)).toEqual(["a.txt"]);
		expect(parser.result.captured.get("a.txt")?.toString("utf8")).toBe("abcdef");
	});

	test("treats a truncated stream as incomplete", async () => {
		const context = createTar([{ name: "a.txt", data: Buffer.from("abcdef", "utf8") }]);
		const parser = new TarParser();
		parser.push(context.subarray(0, 600));
		parser.end();
		expect(parser.result.complete).toBe(false);
		expect(parser.result.truncated).toBe(true);
	});
});
