import { describe, expect, test } from "vitest";
import {
	classifyDataFile,
	dataRelativeDepth,
	hasSkippedSegment,
	isInlineTextKind,
	normalizeDataRelativePath,
} from "../src/data/kinds.ts";

describe("classifyDataFile", () => {
	test("maps extensions onto the frozen DATA_FILE_KINDS vocabulary", () => {
		expect(classifyDataFile("app.db")).toBe("sqlite");
		expect(classifyDataFile("nested/state.sqlite3")).toBe("sqlite");
		expect(classifyDataFile("seed.json")).toBe("json");
		expect(classifyDataFile("export.csv")).toBe("csv");
		expect(classifyDataFile("notes.md")).toBe("text");
		expect(classifyDataFile("uploads/logo.png")).toBe("other");
		expect(classifyDataFile("README")).toBe("other");
	});
});

describe("normalizeDataRelativePath", () => {
	test("accepts plain relative paths and normalizes redundant separators", () => {
		expect(normalizeDataRelativePath("app.db")).toBe("app.db");
		expect(normalizeDataRelativePath("./logs/app.log")).toBe("logs/app.log");
		expect(normalizeDataRelativePath("logs//app.log")).toBe("logs/app.log");
	});

	test("rejects traversal, absolute paths and NUL bytes", () => {
		expect(normalizeDataRelativePath("../etc/passwd")).toBeNull();
		expect(normalizeDataRelativePath("logs/../../secret")).toBeNull();
		expect(normalizeDataRelativePath("/etc/passwd")).toBe("etc/passwd"); // leading slash is stripped
		expect(normalizeDataRelativePath("a/../../b")).toBeNull();
		expect(normalizeDataRelativePath("bad\0name")).toBeNull();
		expect(normalizeDataRelativePath("..\\windows")).toBeNull();
		expect(normalizeDataRelativePath("")).toBeNull();
	});
});

describe("depth + skip rules", () => {
	test("depth is relative to the /data archive root", () => {
		expect(dataRelativeDepth("data/app.db", "data")).toBe(0);
		expect(dataRelativeDepth("data/cache/app.db", "data")).toBe(1);
		expect(dataRelativeDepth("data/a/b/app.db", "data")).toBe(2);
		expect(dataRelativeDepth("data", "data")).toBe(-1);
	});

	test("dependency/build directories are never listed", () => {
		expect(hasSkippedSegment("node_modules/express/index.js")).toBe(true);
		expect(hasSkippedSegment(".git/config")).toBe(true);
		expect(hasSkippedSegment("data/app.db")).toBe(false);
	});
});

describe("inline kinds", () => {
	test("only json/csv/text are returned inline", () => {
		expect(isInlineTextKind("json")).toBe(true);
		expect(isInlineTextKind("csv")).toBe(true);
		expect(isInlineTextKind("text")).toBe(true);
		expect(isInlineTextKind("sqlite")).toBe(false);
		expect(isInlineTextKind("other")).toBe(false);
	});
});
