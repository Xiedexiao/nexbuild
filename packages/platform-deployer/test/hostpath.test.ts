import { describe, expect, test } from "vitest";
import {
	hostDirName,
	isAbsoluteHostPath,
	isInsideHostPath,
	isWindowsHostPath,
	joinHostPath,
	normalizeHostPath,
} from "../src/lib/hostpath.ts";

/**
 * The deployer runs in a Linux container but handles HOST paths. On Docker Desktop for Windows the
 * Engine reports a bind mount's Source as a Windows drive path (measured on Docker Desktop 4.48 /
 * engine 28.5.1: `E:\code\nexbuild\deploy\data\apps`), which the posix helpers mangle.
 */
describe("isWindowsHostPath / isAbsoluteHostPath", () => {
	test("recognizes drive-letter paths with either separator", () => {
		expect(isWindowsHostPath("E:\\code\\nexbuild")).toBe(true);
		expect(isWindowsHostPath("E:/code/nexbuild")).toBe(true);
		expect(isWindowsHostPath("c:\\x")).toBe(true);
	});

	test("recognizes UNC paths but not a posix double slash", () => {
		expect(isWindowsHostPath("\\\\nas\\share\\x")).toBe(true);
		expect(isWindowsHostPath("//nas/share/x")).toBe(false);
	});

	test("rejects posix and relative paths", () => {
		for (const path of ["/srv/nexbuild", "/data/apps", "data/apps", "E:code", ".", ""]) {
			expect(isWindowsHostPath(path)).toBe(false);
		}
	});

	test("absolute covers both host styles, relative covers neither", () => {
		expect(isAbsoluteHostPath("/srv/nexbuild")).toBe(true);
		expect(isAbsoluteHostPath("E:\\code\\nexbuild")).toBe(true);
		expect(isAbsoluteHostPath("E:/code/nexbuild")).toBe(true);
		expect(isAbsoluteHostPath("data/apps")).toBe(false);
		expect(isAbsoluteHostPath("E:code")).toBe(false);
	});
});

describe("normalizeHostPath", () => {
	test("canonicalizes a Windows path to backslashes", () => {
		expect(normalizeHostPath("E:/code/nexbuild/deploy/data/apps")).toBe("E:\\code\\nexbuild\\deploy\\data\\apps");
		expect(normalizeHostPath("E:\\code\\mix/ed")).toBe("E:\\code\\mix\\ed");
	});

	test("leaves posix paths untouched", () => {
		expect(normalizeHostPath("/srv/nexbuild/data/apps")).toBe("/srv/nexbuild/data/apps");
	});
});

describe("hostDirName", () => {
	test("posix behaves like dirname", () => {
		expect(hostDirName("/host/repo/deploy/data/releases")).toBe("/host/repo/deploy/data");
		expect(hostDirName("/host")).toBe("/");
	});

	test("Windows keeps the drive root instead of collapsing to '.'", () => {
		expect(hostDirName("E:\\code\\nexbuild\\deploy\\data\\releases")).toBe("E:\\code\\nexbuild\\deploy\\data");
		expect(hostDirName("E:\\code")).toBe("E:\\");
		expect(hostDirName("E:\\")).toBe("E:\\");
	});

	test("Windows accepts forward slashes too", () => {
		expect(hostDirName("E:/code/nexbuild")).toBe("E:\\code");
	});

	test("UNC keeps the share root", () => {
		expect(hostDirName("\\\\nas\\share\\dir")).toBe("\\\\nas\\share");
	});
});

describe("joinHostPath", () => {
	test("posix roots join with forward slashes", () => {
		expect(joinHostPath("/host/deploy/data/apps", "3f9c1d0ab7e24518")).toBe(
			"/host/deploy/data/apps/3f9c1d0ab7e24518",
		);
		expect(joinHostPath("/data/apps/", "abc")).toBe("/data/apps/abc");
	});

	test("Windows roots join with backslashes and canonicalize mixed input", () => {
		expect(joinHostPath("E:\\code\\deploy\\data\\apps", "3f9c1d0ab7e24518")).toBe(
			"E:\\code\\deploy\\data\\apps\\3f9c1d0ab7e24518",
		);
		expect(joinHostPath("E:/code/deploy/data/apps", "3f9c1d0ab7e24518")).toBe(
			"E:\\code\\deploy\\data\\apps\\3f9c1d0ab7e24518",
		);
		expect(joinHostPath("E:\\code\\apps\\", "abc")).toBe("E:\\code\\apps\\abc");
	});

	test("a bare drive root stays rooted", () => {
		expect(joinHostPath("E:\\", "abc")).toBe("E:\\abc");
		expect(joinHostPath("E:\\")).toBe("E:\\");
	});

	test("no parts returns the canonicalized base", () => {
		expect(joinHostPath("E:/code/apps")).toBe("E:\\code\\apps");
		expect(joinHostPath("/code/apps")).toBe("/code/apps");
	});
});

describe("isInsideHostPath", () => {
	test("posix containment", () => {
		expect(isInsideHostPath("/data/apps", "/data/apps/abc")).toBe(true);
		expect(isInsideHostPath("/data/apps/", "/data/apps/abc")).toBe(true);
		expect(isInsideHostPath("/data/apps", "/data/apps")).toBe(false);
		expect(isInsideHostPath("/data/apps", "/data/apps-evil/abc")).toBe(false);
		expect(isInsideHostPath("/data/apps", "/elsewhere/abc")).toBe(false);
	});

	test("Windows containment is separator-aware", () => {
		expect(isInsideHostPath("E:\\code\\apps", "E:\\code\\apps\\abc")).toBe(true);
		expect(isInsideHostPath("E:\\code\\apps\\", "E:\\code\\apps\\abc")).toBe(true);
		expect(isInsideHostPath("E:/code/apps", "E:\\code\\apps\\abc")).toBe(true);
		expect(isInsideHostPath("E:\\code\\apps", "E:\\code\\apps")).toBe(false);
		expect(isInsideHostPath("E:\\code\\apps", "E:\\code\\apps-evil\\abc")).toBe(false);
	});
});
