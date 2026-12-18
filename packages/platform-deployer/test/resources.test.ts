import { describe, expect, test } from "vitest";
import { buildLogsDto, buildResourcesDto, maskEnvValue, parseEnvList } from "../src/data/resources.ts";
import type { EngineContainerInspect } from "../src/docker/types.ts";

function inspectWith(mounts: EngineContainerInspect["Mounts"]): EngineContainerInspect {
	return {
		Id: "cid-1",
		Name: "/nb-app-demo-r2",
		Created: "2026-01-01T00:00:00Z",
		Path: "node",
		Args: [],
		State: {
			Status: "running",
			Running: true,
			Paused: false,
			Restarting: false,
			ExitCode: 0,
			Error: "",
			StartedAt: "",
			FinishedAt: "",
		},
		Image: "sha256:abc",
		RestartCount: 0,
		Platform: "linux",
		Config: {
			Hostname: "nb-app-demo-r2",
			User: "node",
			Env: ["NODE_ENV=production", "APP_TOKEN=super-secret"],
			Cmd: null,
			Entrypoint: null,
			Image: "nexbuild-app/demo:r2",
			WorkingDir: "/app",
			Labels: { "com.nexbuild.managed": "true" },
		},
		HostConfig: { NanoCpus: 500_000_000, Memory: 512 * 1024 * 1024, PidsLimit: 256 },
		Mounts: mounts,
		NetworkSettings: {
			Ports: { "3000/tcp": null },
			Networks: {
				nexbuild_runtime: {
					NetworkID: "n1",
					IPAddress: "172.31.241.106",
					Gateway: "",
					Aliases: ["nb-app-demo-r2"],
				},
			},
		},
	};
}

describe("buildResourcesDto", () => {
	test("reports a bind-mounted app data directory as the storage identity", () => {
		const dto = buildResourcesDto(
			inspectWith([
				{
					Type: "bind",
					Name: "",
					Source: "/host/repo/deploy/data/apps/01a0d111",
					Destination: "/data",
					Mode: "",
					RW: true,
				},
			]),
			new Map([["nexbuild_runtime", "172.31.241.0/24"]]),
		);
		expect(dto.volumes).toEqual([{ name: "/host/repo/deploy/data/apps/01a0d111", destination: "/data", mode: "rw" }]);
		expect(dto.networks[0]).toMatchObject({
			name: "nexbuild_runtime",
			ipAddress: "172.31.241.106",
			subnet: "172.31.241.0/24",
		});
		expect(dto.limits).toEqual({ cpus: 0.5, memoryMb: 512, pidsLimit: 256 });
		expect(dto.ports).toEqual([{ containerPort: 3000, protocol: "tcp" }]);
		expect(dto.env).toEqual([
			{ key: "NODE_ENV", value: "production" },
			{ key: "APP_TOKEN", value: "***" },
		]);
	});

	test("keeps reporting legacy named volumes", () => {
		const dto = buildResourcesDto(
			inspectWith([
				{
					Type: "volume",
					Name: "nb-app-01a0d111-data",
					Source: "/var/lib/docker/volumes/x/_data",
					Destination: "/data",
					Mode: "z",
					RW: true,
				},
			]),
		);
		expect(dto.volumes[0]?.name).toBe("nb-app-01a0d111-data");
	});

	test("returns an empty shape when the container does not exist", () => {
		const dto = buildResourcesDto(null);
		expect(dto.containerId).toBeNull();
		expect(dto.volumes).toEqual([]);
	});
});

describe("env masking + logs", () => {
	test("masks secret-looking keys only", () => {
		expect(maskEnvValue("APP_SECRET", "x")).toBe("***");
		expect(maskEnvValue("APP_NAME", "demo")).toBe("demo");
		expect(parseEnvList(["A=1", "NOEQUALS"])).toEqual([
			{ key: "A", value: "1" },
			{ key: "NOEQUALS", value: "" },
		]);
	});

	test("caps log lines to the requested tail", () => {
		const text = Array.from({ length: 10 }, (_, index) => `line-${index}`).join("\n");
		expect(buildLogsDto("nb-app-demo-r2", text, 3)).toEqual({
			containerName: "nb-app-demo-r2",
			lines: ["line-7", "line-8", "line-9"],
			truncated: true,
		});
	});
});
