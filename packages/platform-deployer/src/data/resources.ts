// Live Docker inventory -> DeploymentResourcesDto (specs/zhida/00-architecture.md §3/§4 admin
// "部署详情·资源清单"). Values that look like secrets are masked: the DTO is served through
// platform-server to admins, but app env may contain user-provided credentials.
import type { DeploymentLogsDto, DeploymentResourcesDto } from "@nexbuild/platform-shared";
import { splitLogLines } from "../docker/engine.ts";
import type { EngineContainerInspect } from "../docker/types.ts";

const SECRET_KEY_PATTERN = /(secret|token|password|passwd|credential|api[_-]?key|private[_-]?key)/i;
export const ENV_VALUE_MASK = "***";

export function maskEnvValue(key: string, value: string): string {
	return SECRET_KEY_PATTERN.test(key) ? ENV_VALUE_MASK : value;
}

export function parseEnvList(env: string[] | null | undefined): { key: string; value: string }[] {
	return (env ?? []).map((entry) => {
		const index = entry.indexOf("=");
		const key = index === -1 ? entry : entry.slice(0, index);
		const value = index === -1 ? "" : entry.slice(index + 1);
		return { key, value: maskEnvValue(key, value) };
	});
}

export function buildResourcesDto(
	inspect: EngineContainerInspect | null,
	networkSubnets: Map<string, string> = new Map(),
): DeploymentResourcesDto {
	if (inspect === null) {
		return {
			containerId: null,
			containerName: null,
			image: null,
			imageDigest: null,
			state: null,
			status: null,
			health: null,
			startedAt: null,
			finishedAt: null,
			restartCount: 0,
			platform: null,
			networks: [],
			volumes: [],
			labels: {},
			env: [],
			limits: { cpus: null, memoryMb: null, pidsLimit: null },
			ports: [],
		};
	}
	const networks = Object.entries(inspect.NetworkSettings.Networks ?? {}).map(([name, endpoint]) => ({
		name,
		ipAddress: endpoint.IPAddress === "" ? null : endpoint.IPAddress,
		aliases: endpoint.Aliases ?? [],
		subnet: networkSubnets.get(name) ?? null,
	}));
	const nanoCpus = inspect.HostConfig.NanoCpus ?? 0;
	const memory = inspect.HostConfig.Memory ?? 0;
	return {
		containerId: inspect.Id,
		containerName: inspect.Name.replace(/^\//, ""),
		image: inspect.Config.Image,
		imageDigest: inspect.Image,
		state: inspect.State.Status,
		status:
			inspect.State.Health === undefined
				? inspect.State.Status
				: `${inspect.State.Status} (${inspect.State.Health.Status})`,
		health: inspect.State.Health?.Status ?? null,
		startedAt: inspect.State.StartedAt === "" ? null : inspect.State.StartedAt,
		finishedAt: inspect.State.FinishedAt === "" ? null : inspect.State.FinishedAt,
		restartCount: inspect.RestartCount,
		platform: inspect.Platform,
		networks,
		// bind mounts (app data) and named volumes both show up here; for binds Docker reports an empty
		// Name, so the host Source path is what identifies the storage
		volumes: inspect.Mounts.filter((mount) => mount.Type === "volume" || mount.Type === "bind").map((mount) => ({
			name: mount.Name !== undefined && mount.Name !== "" ? mount.Name : mount.Source,
			destination: mount.Destination,
			mode: mount.RW ? "rw" : "ro",
		})),
		labels: inspect.Config.Labels ?? {},
		env: parseEnvList(inspect.Config.Env),
		limits: {
			cpus: nanoCpus > 0 ? nanoCpus / 1_000_000_000 : null,
			memoryMb: memory > 0 ? Math.round(memory / (1024 * 1024)) : null,
			pidsLimit: inspect.HostConfig.PidsLimit ?? null,
		},
		ports: Object.keys(inspect.NetworkSettings.Ports ?? {}).map((key) => {
			const [port, protocol] = key.split("/");
			return { containerPort: Number.parseInt(port, 10), protocol: protocol ?? "tcp" };
		}),
	};
}

/** Docker log text -> DeploymentLogsDto with the tail cap applied. */
export function buildLogsDto(containerName: string | null, text: string, tail: number): DeploymentLogsDto {
	const lines = splitLogLines(text);
	const capped = lines.slice(-tail);
	return { containerName, lines: capped, truncated: lines.length > capped.length };
}
