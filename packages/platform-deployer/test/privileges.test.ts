import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, test } from "vitest";
import { describeSocketAccess, dropPrivilegesForDockerSocket } from "../src/lib/privileges.ts";

describe("dropPrivilegesForDockerSocket", () => {
	test("joins the socket group then drops to the platform uid when started as root", () => {
		const calls: string[] = [];
		let uid = 0;
		const result = dropPrivilegesForDockerSocket({
			socketPath: "/var/run/docker.sock",
			env: {},
			getUid: () => uid,
			socketGid: () => 989,
			setGroups: (groups) => calls.push(`groups:${groups.join(",")}`),
			setGid: (gid) => calls.push(`gid:${gid}`),
			setUid: (next) => {
				calls.push(`uid:${next}`);
				uid = next;
			},
		});
		expect(calls).toEqual(["groups:989,1000", "gid:1000", "uid:1000"]);
		expect(result.dropped).toBe(true);
		expect(result.socketGid).toBe(989);
	});

	test("is a no-op for an already unprivileged process", () => {
		const calls: string[] = [];
		const result = dropPrivilegesForDockerSocket({
			socketPath: "/var/run/docker.sock",
			env: {},
			getUid: () => 1000,
			socketGid: () => 989,
			setGroups: () => calls.push("groups"),
		});
		expect(calls).toEqual([]);
		expect(result.dropped).toBe(false);
		expect(result.reason).toContain("already unprivileged");
		expect(result.socketGid).toBe(989);
	});

	test("honours the NB_DEPLOYER_DROP_PRIVS=0 opt-out", () => {
		const calls: string[] = [];
		const result = dropPrivilegesForDockerSocket({
			socketPath: "/var/run/docker.sock",
			env: { NB_DEPLOYER_DROP_PRIVS: "0" },
			getUid: () => 0,
			socketGid: () => 989,
			setGroups: () => calls.push("groups"),
		});
		expect(calls).toEqual([]);
		expect(result.reason).toContain("disabled");
	});

	test("reports a failed drop instead of pretending to be unprivileged", () => {
		const result = dropPrivilegesForDockerSocket({
			socketPath: "/var/run/docker.sock",
			env: {},
			getUid: () => 0,
			socketGid: () => 989,
			setGroups: () => {
				throw new Error("EPERM");
			},
		});
		expect(result.dropped).toBe(false);
		expect(result.reason).toContain("EPERM");
	});

	test("uses the node gid when the socket is already owned by the target group", () => {
		const calls: string[] = [];
		dropPrivilegesForDockerSocket({
			socketPath: "/var/run/docker.sock",
			env: {},
			getUid: () => 0,
			socketGid: () => 1000,
			setGroups: (groups) => calls.push(groups.join(",")),
			setGid: () => undefined,
			setUid: () => undefined,
		});
		expect(calls).toEqual(["1000"]);
	});
});

describe("describeSocketAccess", () => {
	test("returns null for an existing, accessible socket", () => {
		const dir = mkdtempSync(join(tmpdir(), "nb-sock-"));
		const file = join(dir, "docker.sock");
		try {
			writeFileSync(file, "");
			expect(describeSocketAccess(file)).toBeNull();
		} finally {
			rmSync(dir, { recursive: true, force: true });
		}
	});

	test("explains a missing socket", () => {
		const message = describeSocketAccess("/var/run/definitely-not-here.sock");
		expect(message).toContain("is not mounted");
	});
});
