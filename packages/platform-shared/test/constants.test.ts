// generation_model_source contract: the admin-only source excludes desktop:* catalogs, the current
// source keeps them, and unknown stored values degrade to "current".
import { describe, expect, it } from "vitest";
import {
	asGenerationModelSource,
	DEFAULT_SETTINGS,
	isDesktopProviderName,
	modelSourceAllowsProvider,
} from "../src/constants.ts";

describe("asGenerationModelSource", () => {
	it("accepts the frozen union and falls back to current", () => {
		expect(asGenerationModelSource("admin")).toBe("admin");
		expect(asGenerationModelSource("current")).toBe("current");
		expect(asGenerationModelSource("Admin")).toBe("current");
		expect(asGenerationModelSource(undefined)).toBe("current");
		expect(asGenerationModelSource(null)).toBe("current");
		expect(asGenerationModelSource(1)).toBe("current");
	});

	it("defaults to the current mode", () => {
		expect(DEFAULT_SETTINGS.generation_model_source).toBe("current");
	});
});

describe("modelSourceAllowsProvider", () => {
	it("admin mode excludes only desktop catalogs", () => {
		expect(modelSourceAllowsProvider("admin", "desktop:alice")).toBe(false);
		expect(modelSourceAllowsProvider("admin", "shared-gateway")).toBe(true);
		expect(modelSourceAllowsProvider("admin", "newapi-auto")).toBe(true);
	});

	it("current mode keeps every provider", () => {
		expect(modelSourceAllowsProvider("current", "desktop:alice")).toBe(true);
		expect(modelSourceAllowsProvider("current", "shared-gateway")).toBe(true);
	});

	it("isDesktopProviderName matches the desktop: prefix only", () => {
		expect(isDesktopProviderName("desktop:alice")).toBe(true);
		expect(isDesktopProviderName("desktop")).toBe(false);
		expect(isDesktopProviderName("my-desktop:alice")).toBe(false);
	});
});
