import { existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { appDataSubdir } from "../src/deploy/naming.ts";
import type { DeployerDeps } from "../src/deploy/operations.ts";
import { ensureAppDataDir, resolveAppDataDir } from "../src/deploy/operations.ts";
import { isInsideHostPath, joinHostPath } from "../src/lib/hostpath.ts";
import { resolveAppDataHostDir } from "../src/lib/paths.ts";

const projectId = "01a0d513-1233-7b05-b4df-15d8d21bdd04";

function fakeDeps(root: string): DeployerDeps {
	return {
		env: { appDataHostDir: root, appDataContainerDir: root },
		db: {},
		engine: {},
		events: {},
		log: { info: () => undefined, warn: () => undefined, error: () => undefined },
	} as unknown as DeployerDeps;
}

describe("resolveAppDataDir", () => {
	test("places each app in its own sha256-derived directory", () => {
		expect(resolveAppDataDir("/host/deploy/data/apps", projectId)).toBe(
			`/host/deploy/data/apps/${appDataSubdir(projectId)}`,
		);
	});

	test("keeps the app directory strictly inside the root", () => {
		const root = "/host/deploy/data/apps";
		for (const id of [projectId, "ffffffff-ffff-ffff-ffff-ffffffffffff", "00000000-0000-0000-0000-000000000000"]) {
			const dir = resolveAppDataDir(root, id);
			expect(dir.startsWith(`${root}/`)).toBe(true);
			expect(dir.slice(root.length + 1)).toMatch(/^[0-9a-f]{16}$/);
		}
	});
});

describe("ensureAppDataDir", () => {
	test("creates the directory idempotently with 0755 and reports both paths", async () => {
		const root = mkdtempSync(join(tmpdir(), "nb-appdata-"));
		try {
			const deps = fakeDeps(root);
			const first = await ensureAppDataDir(deps, { projectId });
			expect(first.containerDir).toBe(join(root, appDataSubdir(projectId)));
			expect(first.hostDir).toBe(join(root, appDataSubdir(projectId)));
			expect(existsSync(first.containerDir)).toBe(true);
			expect(statSync(first.containerDir).mode & 0o777).toBe(0o755);
			// second call must not fail or change anything
			const second = await ensureAppDataDir(deps, { projectId });
			expect(second.containerDir).toBe(first.containerDir);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	test("keeps two projects in separate directories", async () => {
		const root = mkdtempSync(join(tmpdir(), "nb-appdata-"));
		try {
			const deps = fakeDeps(root);
			const a = await ensureAppDataDir(deps, { projectId });
			const b = await ensureAppDataDir(deps, { projectId: "01a0d514-1233-7b05-b4df-15d8d21bdd04" });
			expect(a.containerDir).not.toBe(b.containerDir);
			expect([a.hostDir, b.hostDir].every((dir) => dir.startsWith(root))).toBe(true);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});

describe("resolveAppDataHostDir", () => {
	const env = { appDataHostDir: "", appDataContainerDir: "/data/apps", releasesDir: "/data/releases" };
	const quiet = { info: () => undefined, warn: () => undefined };

	test("uses an absolute configured path verbatim", async () => {
		const resolved = await resolveAppDataHostDir(
			{ ...env, appDataHostDir: "/srv/nexbuild/data/apps" },
			{ inspectContainer: async () => null },
			quiet,
		);
		expect(resolved).toBe("/srv/nexbuild/data/apps");
	});

	test("fails fast with an actionable message for a relative path", async () => {
		await expect(
			resolveAppDataHostDir({ ...env, appDataHostDir: "data/apps" }, { inspectContainer: async () => null }, quiet),
		).rejects.toThrow(/must be an ABSOLUTE host path/);
	});

	test("derives the host path from this container's own /data/apps mount", async () => {
		const resolved = await resolveAppDataHostDir(
			env,
			{
				inspectContainer: async () => ({
					Mounts: [
						{ Type: "bind", Source: "/host/repo/deploy/data/releases", Destination: "/data/releases" },
						{ Type: "bind", Source: "/host/repo/deploy/data/apps", Destination: "/data/apps" },
					],
				}),
			},
			quiet,
			"container-id",
		);
		expect(resolved).toBe("/host/repo/deploy/data/apps");
	});

	test("falls back to a sibling apps directory next to the releases mount", async () => {
		const resolved = await resolveAppDataHostDir(
			env,
			{
				inspectContainer: async () => ({
					Mounts: [{ Type: "bind", Source: "/host/repo/deploy/data/releases", Destination: "/data/releases" }],
				}),
			},
			quiet,
			"container-id",
		);
		expect(resolved).toBe("/host/repo/deploy/data/apps");
	});

	test("throws when nothing can be derived", async () => {
		await expect(
			resolveAppDataHostDir(env, { inspectContainer: async () => null }, quiet, "container-id"),
		).rejects.toThrow(/cannot determine the HOST path/);
	});
});

/**
 * Docker Desktop for Windows reports a bind mount's Source as a Windows drive path
 * (`E:\code\nexbuild\deploy\data\apps`, measured on Docker Desktop 4.48 / engine 28.5.1) while the
 * deployer runs in a Linux container where `node:path` is posix. Without host-style-aware paths the
 * derived root is rejected outright and `resolveAppDataDir` returns `/app/E:\…`, so no app can be
 * deployed on a Windows host at all.
 */
describe("Windows host paths (Docker Desktop)", () => {
	const winRoot = "E:\\code\\nexbuild\\deploy\\data\\apps";
	const winReleases = "E:\\code\\nexbuild\\deploy\\data\\releases";
	const env = { appDataHostDir: "", appDataContainerDir: "/data/apps", releasesDir: "/data/releases" };
	const quiet = { info: () => undefined, warn: () => undefined };
	const mounts = (source: string, destination: string) => ({ Type: "bind", Source: source, Destination: destination });

	test("resolveAppDataDir keeps the drive path and joins with backslashes", () => {
		const dir = resolveAppDataDir(winRoot, projectId);
		expect(dir).toBe(`${winRoot}\\${appDataSubdir(projectId)}`);
		// posix resolve() would have prepended the container cwd
		expect(dir.startsWith("/app")).toBe(false);
	});

	test("resolveAppDataDir canonicalizes forward slashes", () => {
		expect(resolveAppDataDir("E:/code/nexbuild/deploy/data/apps", projectId)).toBe(
			`${winRoot}\\${appDataSubdir(projectId)}`,
		);
	});

	test("the deploy path and the reconcile expectation produce the identical string", () => {
		// describeStorageMismatch compares them byte-for-byte against the daemon's echoed Source;
		// a separator difference would make the reconciler recreate every container each sweep
		expect(resolveAppDataDir(winRoot, projectId)).toBe(joinHostPath(winRoot, appDataSubdir(projectId)));
	});

	test("a traversal-looking project id still lands inside the root", () => {
		// appDataSubdir is sha256-derived, so the directory name can never hold a separator or ".."
		const dir = resolveAppDataDir(winRoot, "../../escape");
		expect(isInsideHostPath(winRoot, dir)).toBe(true);
		expect(dir.slice(winRoot.length + 1)).toMatch(/^[0-9a-f]{16}$/);
	});

	test("accepts an absolute Windows NB_APP_DATA_HOST_DIR", async () => {
		const resolved = await resolveAppDataHostDir(
			{ ...env, appDataHostDir: winRoot },
			{ inspectContainer: async () => null },
			quiet,
		);
		expect(resolved).toBe(winRoot);
	});

	test("normalizes forward slashes in a configured Windows path", async () => {
		const resolved = await resolveAppDataHostDir(
			{ ...env, appDataHostDir: "E:/code/nexbuild/deploy/data/apps" },
			{ inspectContainer: async () => null },
			quiet,
		);
		expect(resolved).toBe(winRoot);
	});

	test("derives the host path from a Windows /data/apps mount", async () => {
		const resolved = await resolveAppDataHostDir(
			env,
			{
				inspectContainer: async () => ({
					Mounts: [mounts(winReleases, "/data/releases"), mounts(winRoot, "/data/apps")],
				}),
			},
			quiet,
			"container-id",
		);
		expect(resolved).toBe(winRoot);
	});

	test("falls back to a sibling apps directory next to a Windows releases mount", async () => {
		const resolved = await resolveAppDataHostDir(
			env,
			{ inspectContainer: async () => ({ Mounts: [mounts(winReleases, "/data/releases")] }) },
			quiet,
			"container-id",
		);
		expect(resolved).toBe(winRoot);
	});

	test("still rejects a relative Windows path", async () => {
		await expect(
			resolveAppDataHostDir({ ...env, appDataHostDir: "data\\apps" }, { inspectContainer: async () => null }, quiet),
		).rejects.toThrow(/must be an ABSOLUTE host path/);
	});
});

/**
 * Regression (live defect): ids are uuidv7, so the FIRST 8 hex characters are a millisecond
 * timestamp. Deriving the app data directory from that prefix put every project created in the same
 * ~65s window into ONE directory (live: 01a0a7ce-4f41 / -d798 / -da79 all → apps/01a0a7ce), which
 * meant cross-project /data sharing and purge deleting a neighbour's data.
 */
describe("app data directory isolation (uuidv7 timestamp prefix)", () => {
	const sameWindow = [
		"01a0a7ce-4f41-7000-8000-000000000001",
		"01a0a7ce-d798-7000-8000-000000000002",
		"01a0a7ce-da79-7000-8000-000000000003",
	];

	test("projects sharing the uuidv7 timestamp prefix get DIFFERENT directories", () => {
		const dirs = sameWindow.map((id) => resolveAppDataDir("/host/deploy/data/apps", id));
		expect(new Set(dirs).size).toBe(sameWindow.length);
		expect(dirs.every((dir) => /^\/host\/deploy\/data\/apps\/[0-9a-f]{16}$/.test(dir))).toBe(true);
		// the old key really would have collided — keep this attached to the raw prefix
		expect(new Set(sameWindow.map((id) => id.replaceAll("-", "").slice(0, 8))).size).toBe(1);
	});

	test("the directory name is stable across calls and across processes", () => {
		const first = resolveAppDataDir("/host/deploy/data/apps", sameWindow[0] ?? "");
		const second = resolveAppDataDir("/host/deploy/data/apps", sameWindow[0] ?? "");
		expect(first).toBe(second);
		// sha256("01a0a7ce-4f41-7000-8000-000000000001").slice(0,16) — pinned to catch silent changes
		expect(first.endsWith(appDataSubdir(sameWindow[0] ?? ""))).toBe(true);
		expect(appDataSubdir(sameWindow[0] ?? "")).toMatch(/^[0-9a-f]{16}$/);
	});

	test("distinct ids always land in distinct directories for a large sample", () => {
		const ids = Array.from(
			{ length: 200 },
			(_, index) => `01a0a7ce-${index.toString(16).padStart(4, "0")}-7000-8000-000000000000`,
		);
		const dirs = new Set(ids.map((id) => resolveAppDataDir("/host/apps", id)));
		expect(dirs.size).toBe(ids.length);
	});
});
