import { APP_DATA_DIR_ENV } from "@nexbuild/platform-shared";
import { describe, expect, test } from "vitest";
import {
	appContainerName,
	appDataSubdir,
	appImageRef,
	dockerSafeSlug,
	MANAGED_LABEL,
	RELEASE_LABEL,
	ROLE_LABEL,
} from "../src/deploy/naming.ts";
import { APP_ENV_DENYLIST, buildAppContainerSpec, buildDataHelperSpec, sanitizeAppEnv } from "../src/deploy/spec.ts";
import { dockerImagePath } from "../src/docker/engine.ts";

const baseInput = {
	projectId: "01a0a513-1233-7b05-b4df-15d8d21bdd04",
	releaseId: "01a0a513-4574-722b-8494-df047e8a574d",
	releaseSeq: 2,
	slug: "E2E-FullStack",
	image: "nexbuild-app/e2e-fullstack:r2",
	containerName: appContainerName("E2E-FullStack", 2),
	appDataHostDir: "/host/deploy/data/apps/01a0a513",
	networkName: "nexbuild_runtime",
	networkAlias: appContainerName("E2E-FullStack", 2),
	appPort: 3000,
	limits: { cpus: 0.5, memoryMb: 512, pidsLimit: 256 },
};

describe("naming", () => {
	test("lowercases and sanitizes slugs for docker names/tags", () => {
		expect(appContainerName("E2E-FullStack", 2)).toBe("nb-app-e2e-fullstack-r2");
		expect(appImageRef("E2E-FullStack", 2)).toBe("nexbuild-app/e2e-fullstack:r2");
		expect(appDataSubdir("01a0a513-1233-7b05-b4df-15d8d21bdd04")).toHaveLength(16);
	});
});

describe("sanitizeAppEnv", () => {
	test("drops platform credentials and NB_* plumbing, keeps app config", () => {
		const env = sanitizeAppEnv({
			DATABASE_URL: "postgres://secret",
			REDIS_URL: "redis://secret",
			JWT_SECRET: "secret",
			NB_INTERNAL_TOKEN: "secret",
			APP_THEME: "dark",
		});
		expect(env).toEqual({ APP_THEME: "dark" });
		expect(APP_ENV_DENYLIST).toContain("JWT_SECRET");
	});
});

describe("buildAppContainerSpec", () => {
	test("enforces the §2.3 security posture and resource limits", () => {
		const { body, env } = buildAppContainerSpec({
			...baseInput,
			env: {
				APP_THEME: "dark",
				DATABASE_URL: "postgres://leak",
				REDIS_URL: "redis://leak",
				JWT_SECRET: "leak",
				NB_INTERNAL_TOKEN: "leak",
				// an app-supplied DATA_DIR must never relocate the persistent dir (pinned /data)
				DATA_DIR: "/tmp/elsewhere",
			},
		});
		expect(body.User).toBe("node");
		expect(body.HostConfig?.ReadonlyRootfs).toBe(true);
		expect(body.HostConfig?.CapDrop).toEqual(["ALL"]);
		expect(body.HostConfig?.SecurityOpt).toEqual(["no-new-privileges:true"]);
		expect(body.HostConfig?.RestartPolicy).toEqual({ Name: "unless-stopped" });
		expect(body.HostConfig?.Tmpfs?.["/tmp"]).toContain("size=64m");
		expect(body.HostConfig?.PortBindings).toEqual({});
		expect(body.HostConfig?.NanoCpus).toBe(500_000_000);
		expect(body.HostConfig?.Memory).toBe(512 * 1024 * 1024);
		expect(body.HostConfig?.PidsLimit).toBe(256);
		// POST /containers/create ignores a top-level Mounts field: mounts must live in HostConfig
		// host bind, not a docker volume: zero docker-managed volumes in the stack
		expect(body.HostConfig?.Mounts).toBeUndefined();
		expect(body.HostConfig?.Binds).toEqual(["/host/deploy/data/apps/01a0a513:/data"]);
		expect(env.APP_THEME).toBe("dark");
		expect(env.DATABASE_URL).toBeUndefined();
		expect(env.REDIS_URL).toBeUndefined();
		expect(env.JWT_SECRET).toBeUndefined();
		expect(env.NODE_ENV).toBe("production");
		expect(env.PORT).toBe("3000");
		expect(env.HOME).toBe("/tmp");
		// v4 §3-G3: published apps persist to the /data bind mount via DATA_DIR (APP_DATA_DIR_ENV)
		expect(env[APP_DATA_DIR_ENV]).toBe("/data");
		expect(body.Env).toContain(`${APP_DATA_DIR_ENV}=/data`);
		expect(body.Env?.filter((entry) => /^(DATABASE_URL|REDIS_URL|JWT_SECRET)=/.test(entry))).toEqual([]);
	});

	test("attaches only the runtime network by alias and leaves the address to docker", () => {
		const { body } = buildAppContainerSpec(baseInput);
		const endpoints = body.NetworkingConfig?.EndpointsConfig ?? {};
		expect(Object.keys(endpoints)).toEqual(["nexbuild_runtime"]);
		expect(endpoints.nexbuild_runtime?.Aliases).toEqual([baseInput.containerName]);
		// no IPAMConfig on purpose: pinning one address per project capped the platform at a single
		// /24 (~250 concurrently published apps) while the api proxy only ever used the container name
		expect(endpoints.nexbuild_runtime?.IPAMConfig).toBeUndefined();
	});

	test("labels every managed container with project/release identity", () => {
		const { body } = buildAppContainerSpec(baseInput);
		expect(body.Labels?.[MANAGED_LABEL]).toBe("true");
		expect(body.Labels?.[RELEASE_LABEL]).toBe(baseInput.releaseId);
		expect(body.Labels?.["com.nexbuild.project"]).toBe(baseInput.projectId);
		expect(body.Labels?.["com.nexbuild.release_seq"]).toBe("2");
		expect(body.Labels?.[ROLE_LABEL]).toBe("app");
	});

	test("healthchecks /health/live on the app port", () => {
		const { body } = buildAppContainerSpec(baseInput);
		expect(body.Healthcheck?.Test.slice(0, 2)).toEqual(["CMD", "node"]);
		expect(body.Healthcheck?.Test[3]).toContain("http://127.0.0.1:3000/health/live");
		expect(body.ExposedPorts).toEqual({ "3000/tcp": {} });
	});
});

describe("helper container specs", () => {
	test("data helper mounts the volume read-only with no network and no caps", () => {
		const body = buildDataHelperSpec({
			image: baseInput.image,
			containerName: "nb-data-01a0a513-abc",
			appDataHostDir: "/host/deploy/data/apps/01a0a513",
			projectId: baseInput.projectId,
			slug: baseInput.slug,
			nonce: "abc",
		});
		expect(body.HostConfig?.Binds).toEqual(["/host/deploy/data/apps/01a0a513:/data:ro"]);
		expect(body.HostConfig?.Mounts).toEqual([
			{ Type: "bind", Source: "/host/deploy/data/apps/01a0a513", Target: "/data", ReadOnly: true },
		]);
		expect(body.HostConfig?.NetworkMode).toBe("none");
		expect(body.HostConfig?.ReadonlyRootfs).toBe(true);
		expect(body.HostConfig?.CapDrop).toEqual(["ALL"]);
		expect(body.Labels?.[ROLE_LABEL]).toBe("data-helper");
	});
});

describe("dockerImagePath", () => {
	test("keeps the repository:tag colon intact and rejects invalid references", () => {
		expect(dockerImagePath("nexbuild-app/d1-smoke-app:r1")).toBe("nexbuild-app/d1-smoke-app:r1");
		expect(dockerImagePath("nexbuild-app-runtime:1")).toBe("nexbuild-app-runtime:1");
		expect(dockerImagePath("sha256deadbeef")).toBe("sha256deadbeef");
		expect(() => dockerImagePath("nexbuild-app:../../etc")).toThrow(/invalid image reference/);
		expect(() => dockerImagePath("nexbuild-app:tag with space")).toThrow(/invalid image reference/);
		// the spec's two-colon form is not a parseable reference; make sure we never send it
		expect(() => dockerImagePath("nexbuild-app:demo:r1")).toThrow(/invalid image reference/);
	});

	test("enforces docker's repository grammar (single '-' next to '_' is illegal)", () => {
		// the live defect's exact value: the daemon answered 400 invalid reference format
		expect(() => dockerImagePath("nexbuild-app/e2e-_v-m5-3y:r1")).toThrow(/invalid image reference/);
		expect(() => dockerImagePath("nexbuild-app/a_-b:r1")).toThrow(/invalid image reference/);
		expect(() => dockerImagePath("nexbuild-app/-a:r1")).toThrow(/invalid image reference/);
		expect(() => dockerImagePath("nexbuild-app/a-:r1")).toThrow(/invalid image reference/);
		expect(() => dockerImagePath("nexbuild-app/a--:r1")).toThrow(/invalid image reference/);
		// legal separators keep working
		expect(dockerImagePath("nexbuild-app/e2e-v-m5-3y:r1")).toBe("nexbuild-app/e2e-v-m5-3y:r1");
		expect(dockerImagePath("nexbuild-app/a_b:r1")).toBe("nexbuild-app/a_b:r1");
		expect(dockerImagePath("nexbuild-app/a.b:r1")).toBe("nexbuild-app/a.b:r1");
		expect(dockerImagePath("nexbuild-app/a__b:r1")).toBe("nexbuild-app/a__b:r1");
		expect(dockerImagePath("nexbuild-app/a--b:r1")).toBe("nexbuild-app/a--b:r1");
		expect(dockerImagePath("nexbuild-app-runtime:1")).toBe("nexbuild-app-runtime:1");
	});
});

describe("dockerSafeSlug (live defect: '_' next to '-' is an invalid docker reference)", () => {
	test("collapses every invalid run to a single dash", () => {
		expect(dockerSafeSlug("a-_b")).toBe("a-b");
		expect(dockerSafeSlug("a_-b")).toBe("a-b");
		expect(dockerSafeSlug("a-_")).toBe("a");
		expect(dockerSafeSlug("-a")).toBe("a");
		expect(dockerSafeSlug("__")).toBe("app");
		expect(dockerSafeSlug("E2E-_V-M5-3Y")).toBe("e2e-v-m5-3y");
		expect(dockerSafeSlug("e2e-_V-M5-3Y")).toBe("e2e-v-m5-3y");
	});

	test("is stable and never empty", () => {
		for (const slug of ["a-_b", "Mixed_Slug.Name", "___", "..-..", "Ünïcode Slug"]) {
			const first = dockerSafeSlug(slug);
			expect(dockerSafeSlug(slug)).toBe(first);
			expect(first).not.toBe("");
			expect(first).toMatch(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);
		}
	});

	test("every produced image reference passes the Engine's reference validation", () => {
		const slugs = ["a-_b", "a_-b", "a-_", "-a", "__", "E2E-_V-M5-3Y", "UPPER_case-Mix.ed", "x"];
		for (const slug of slugs) {
			const ref = appImageRef(slug, 3);
			expect(() => dockerImagePath(ref)).not.toThrow();
			// the exact shape Docker rejected before: a single dash adjacent to an underscore
			expect(/-_|_-/.test(ref)).toBe(false);
		}
	});
});
