import { describe, expect, test } from "vitest";
import type { DeployerDeps } from "../src/deploy/operations.ts";
import { ensureReleaseImage } from "../src/deploy/operations.ts";
import type { ReleaseSnapshot } from "../src/deploy/state.ts";
import { type DockerEngine, dockerImagePath } from "../src/docker/engine.ts";
import {
	loadRegistryConfig,
	pullImageFromRegistry,
	pushImageToRegistry,
	type RegistryConfig,
	registryAuthHeader,
	registryImageRef,
	splitImageRef,
} from "../src/docker/registry.ts";
import type { Logger } from "../src/lib/log.ts";

const silentLog: Logger = { info: () => undefined, warn: () => undefined, error: () => undefined };

function collectingLog(): { log: Logger; warnings: string[] } {
	const warnings: string[] = [];
	return {
		warnings,
		log: {
			info: () => undefined,
			warn: (message: string) => warnings.push(message),
			error: () => undefined,
		},
	};
}

describe("loadRegistryConfig", () => {
	test("unset or empty URL disables the feature", () => {
		expect(loadRegistryConfig({})).toBeNull();
		expect(loadRegistryConfig({ NB_REGISTRY_URL: "" })).toBeNull();
		expect(loadRegistryConfig({ NB_REGISTRY_URL: "   " })).toBeNull();
		// a scheme-only value normalizes to "" and stays disabled
		expect(loadRegistryConfig({ NB_REGISTRY_URL: "https://" })).toBeNull();
	});

	test("normalizes a pasted login URL and keeps credentials", () => {
		const config = loadRegistryConfig({
			NB_REGISTRY_URL: "https://registry.example.com:5000/",
			NB_REGISTRY_USERNAME: " pusher ",
			NB_REGISTRY_PASSWORD: "s3cret",
		});
		expect(config).toEqual({
			url: "registry.example.com:5000",
			username: "pusher",
			password: "s3cret",
		});
	});

	test("credentials are optional", () => {
		const config = loadRegistryConfig({ NB_REGISTRY_URL: "registry.internal:5000" });
		expect(config).toEqual({ url: "registry.internal:5000", username: "", password: "" });
	});
});

describe("registryImageRef / splitImageRef", () => {
	const config: RegistryConfig = { url: "registry.example.com:5000", username: "", password: "" };

	test("prefixes the registry onto local refs", () => {
		expect(registryImageRef(config, "nexbuild-app/demo:r3")).toBe("registry.example.com:5000/nexbuild-app/demo:r3");
		expect(registryImageRef(config, "nexbuild-app-runtime:1")).toBe(
			"registry.example.com:5000/nexbuild-app-runtime:1",
		);
	});

	test("the colon only separates a tag after the last slash", () => {
		expect(splitImageRef("registry.example.com:5000/team/app:r1")).toEqual({
			name: "registry.example.com:5000/team/app",
			tag: "r1",
		});
		// no tag: the registry port colon must not be mistaken for one
		expect(splitImageRef("registry.example.com:5000/team/app")).toEqual({
			name: "registry.example.com:5000/team/app",
			tag: "latest",
		});
		expect(splitImageRef("nexbuild-app-runtime:1")).toEqual({ name: "nexbuild-app-runtime", tag: "1" });
	});
});

describe("registryAuthHeader", () => {
	test("omitted without a username (daemon credentials / anonymous)", () => {
		expect(registryAuthHeader({ url: "r.example.com", username: "", password: "ignored" })).toBeUndefined();
	});

	test("base64 of the docker auth JSON with a username", () => {
		const header = registryAuthHeader({ url: "r.example.com:5000", username: "u", password: "p" });
		expect(header).toBeDefined();
		expect(JSON.parse(Buffer.from(header ?? "", "base64").toString("utf8"))).toEqual({
			username: "u",
			password: "p",
			serveraddress: "r.example.com:5000",
		});
	});
});

describe("dockerImagePath with a registry domain", () => {
	test("accepts host[:port]/path references", () => {
		expect(dockerImagePath("registry.example.com:5000/nexbuild-app/demo:r1")).toBe(
			"registry.example.com:5000/nexbuild-app/demo:r1",
		);
		expect(dockerImagePath("registry.example.com/nexbuild-app/demo:r1")).toBe(
			"registry.example.com/nexbuild-app/demo:r1",
		);
		expect(dockerImagePath("localhost:5000/nexbuild-app-runtime:1")).toBe("localhost:5000/nexbuild-app-runtime:1");
		// no tag: the port colon stays part of the name
		expect(dockerImagePath("registry.example.com:5000/team/app")).toBe("registry.example.com:5000/team/app");
	});

	test("still rejects malformed references", () => {
		expect(() => dockerImagePath("nexbuild-app:demo:r1")).toThrow(/invalid image reference/);
		expect(() => dockerImagePath("REGISTRY.example.com:5000/team/app:r1")).toThrow(/invalid image reference/);
		expect(() => dockerImagePath("registry.example.com:port/team/app:r1")).toThrow(/invalid image reference/);
		expect(() => dockerImagePath("registry.example.com:5000/BAD/app:r1")).toThrow(/invalid image reference/);
		// a first component containing ":" is read as a domain (docker's own grammar), port included
		expect(() => dockerImagePath("a:1/b")).not.toThrow();
	});
});

interface FakeEngineCalls {
	calls: string[];
}

function fakeEngine(behavior: {
	pull?: (ref: string) => Promise<void> | void;
	push?: (name: string, tag: string) => Promise<void> | void;
	inspect?: (ref: string) => Promise<{ Id: string } | null> | { Id: string } | null;
	build?: () => Promise<never>;
}): { engine: DockerEngine; state: FakeEngineCalls } {
	const state: FakeEngineCalls = { calls: [] };
	const engine = {
		async pullImage(ref: string) {
			state.calls.push(`pull:${ref}`);
			await behavior.pull?.(ref);
		},
		async pushImage(name: string, tag: string) {
			state.calls.push(`push:${name}:${tag}`);
			await behavior.push?.(name, tag);
		},
		async tagImage(source: string, repo: string, tag: string) {
			state.calls.push(`tag:${source}->${repo}:${tag}`);
		},
		async inspectImage(ref: string) {
			state.calls.push(`inspect:${ref}`);
			return (await behavior.inspect?.(ref)) ?? null;
		},
		async buildImage() {
			state.calls.push("build");
			if (behavior.build !== undefined) return behavior.build();
			throw new Error("buildImage was not expected to be called");
		},
	} as unknown as DockerEngine;
	return { engine, state };
}

const config: RegistryConfig = { url: "registry.test:5000", username: "", password: "" };

describe("pullImageFromRegistry", () => {
	test("pulls the remote ref and re-tags it onto the local ref", async () => {
		const { engine, state } = fakeEngine({});
		const ok = await pullImageFromRegistry(engine, config, "nexbuild-app/demo:r2", silentLog);
		expect(ok).toBe(true);
		expect(state.calls).toEqual([
			"pull:registry.test:5000/nexbuild-app/demo:r2",
			"tag:registry.test:5000/nexbuild-app/demo:r2->nexbuild-app/demo:r2",
		]);
	});

	test("a pull failure is a warning, never an exception", async () => {
		const { engine } = fakeEngine({
			pull: () => {
				throw new Error("manifest unknown");
			},
		});
		const { log, warnings } = collectingLog();
		const ok = await pullImageFromRegistry(engine, config, "nexbuild-app/demo:r2", log);
		expect(ok).toBe(false);
		expect(warnings).toEqual(["registry pull failed; falling back to the local build path"]);
	});
});

describe("pushImageToRegistry", () => {
	test("tags the local image to the remote ref and pushes it", async () => {
		const { engine, state } = fakeEngine({});
		const ok = await pushImageToRegistry(engine, config, "nexbuild-app/demo:r2", silentLog);
		expect(ok).toBe(true);
		expect(state.calls).toEqual([
			"tag:nexbuild-app/demo:r2->registry.test:5000/nexbuild-app/demo:r2",
			"push:registry.test:5000/nexbuild-app/demo:r2",
		]);
	});

	test("a push failure is best effort: warn, return false, do not throw", async () => {
		const { engine } = fakeEngine({
			push: () => {
				throw new Error("denied: requested access to the resource is denied");
			},
		});
		const { log, warnings } = collectingLog();
		const ok = await pushImageToRegistry(engine, config, "nexbuild-app/demo:r2", log);
		expect(ok).toBe(false);
		expect(warnings).toEqual(["registry push failed; the image only exists on this daemon"]);
	});
});

describe("ensureReleaseImage registry integration", () => {
	const projectId = "01a0b513-1233-7b05-b4df-15d8d21bdd04";
	const release: ReleaseSnapshot = {
		releaseId: "01a0b513-4574-722b-8494-df047e8a574d",
		projectId,
		releaseSeq: 7,
		version: "v7",
		state: "active",
		artifactPath: `/data/releases/${projectId}/7`,
		artifactKind: "static",
	};

	function deps(engine: DockerEngine): DeployerDeps {
		return {
			env: {
				registry: config,
				releasesDir: "/data/releases",
				appRuntimeImage: "nexbuild-app-runtime:1",
				appRuntimeSrcDir: "/nonexistent-app-runtime-src",
			},
			engine,
			log: silentLog,
		} as unknown as DeployerDeps;
	}

	test("a registry hit restores the image without touching artifacts or the build gate", async () => {
		const pulled = new Set<string>();
		const { engine, state } = fakeEngine({
			pull: (ref) => {
				pulled.add(ref);
			},
			inspect: (ref) => (pulled.has(`registry.test:5000/${ref}`) ? { Id: "sha256:restored" } : null),
			build: async () => {
				throw new Error("must not build when the registry has the image");
			},
		});
		const result = await ensureReleaseImage(deps(engine), { projectId, slug: "demo", release });
		expect(result.built).toBe(false);
		expect(result.pulledFromRegistry).toBe(true);
		expect(result.digest).toBe("sha256:restored");
		expect(state.calls).toContain("pull:registry.test:5000/nexbuild-app/demo:r7");
		expect(state.calls).toContain("tag:registry.test:5000/nexbuild-app/demo:r7->nexbuild-app/demo:r7");
		expect(state.calls).not.toContain("build");
	});

	test("a registry miss falls through to the build path (here: the base image sources check)", async () => {
		const { engine } = fakeEngine({
			pull: () => {
				throw new Error("manifest unknown");
			},
		});
		// The fall-through reaches ensureBaseImage, whose own registry pull also fails and whose
		// bundled sources do not exist under the fake appRuntimeSrcDir — proving the build path ran.
		await expect(ensureReleaseImage(deps(engine), { projectId, slug: "demo", release })).rejects.toThrow(
			/base runtime image nexbuild-app-runtime:1 is missing/,
		);
	});
});
