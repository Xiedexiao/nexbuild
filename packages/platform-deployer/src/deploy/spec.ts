// Container specs for managed app containers (20-deployment.md §2.3) and for the two short-lived
// helper containers the deployer needs (data browsing, volume backup). Pure functions: every input
// is explicit so the exact security posture is unit-tested without a Docker daemon.
//
// Security baseline enforced here (spec §7, architecture §10):
//   non-root user, read-only rootfs, tmpfs /tmp, cap_drop ALL, no-new-privileges, no host bind
//   mounts, no host port bindings, platform credentials never injected into the app environment.
import { APP_DATA_DIR_ENV, APP_RUNTIME_HEALTH_PATH } from "@nexbuild/platform-shared";
import type { EngineContainerCreateBody, EngineMountSpec } from "../docker/types.ts";
import type { AppLabelInput } from "./naming.ts";
import { appLabels, MANAGED_LABEL, PROJECT_LABEL, ROLE_DATA_HELPER, ROLE_LABEL, SLUG_LABEL } from "./naming.ts";

/** Keys that must never reach a generated app (platform secrets / engine plumbing). */
export const APP_ENV_DENYLIST: readonly string[] = [
	"DATABASE_URL",
	"REDIS_URL",
	"JWT_SECRET",
	"POSTGRES_PASSWORD",
	"BOOTSTRAP_ADMIN_PASSWORD",
	"DOCKER_HOST",
	"DOCKER_SOCKET",
	"PI_CLI_PATH",
	"PLATFORM_EXT_PATH",
	"NB_INTERNAL_TOKEN",
	"NB_DEPLOYER_DROP_PRIVS",
];

/** Strip platform credentials and NB_* plumbing from an app's environment. */
export function sanitizeAppEnv(env: Record<string, string> | undefined): Record<string, string> {
	const out: Record<string, string> = {};
	for (const [key, value] of Object.entries(env ?? {})) {
		if (APP_ENV_DENYLIST.includes(key) || key.startsWith("NB_")) continue;
		out[key] = value;
	}
	return out;
}

export interface AppContainerSpecInput extends AppLabelInput {
	image: string;
	containerName: string;
	/** HOST directory of this project's app data; bound to /data inside the container */
	appDataHostDir: string;
	networkName: string;
	/**
	 * DNS alias inside the runtime network: the api proxy resolves http://{alias}:{appPort}. Always
	 * the container name. The address is left to docker's own IPAM — a pinned per-project allocation
	 * capped the platform at ~250 concurrently published apps, and routing never used the IP anyway.
	 */
	networkAlias: string;
	/** container port the app runtime listens on (frozen APP_RUNTIME_PORT) */
	appPort: number;
	limits: { cpus: number; memoryMb: number; pidsLimit: number };
	/** app-owned configuration only; sanitized again here */
	env?: Record<string, string>;
	/** healthcheck budget; defaults follow §2.3 */
	health?: { intervalSeconds: number; timeoutSeconds: number; retries: number; startPeriodSeconds: number };
}

export interface AppContainerSpecResult {
	body: EngineContainerCreateBody;
	/** environment as it will appear in the container (for logs/tests) */
	env: Record<string, string>;
}

function healthcheckTest(appPort: number): string[] {
	const url = `http://127.0.0.1:${appPort}${APP_RUNTIME_HEALTH_PATH}`;
	return [
		"CMD",
		"node",
		"-e",
		`fetch(${JSON.stringify(url)}).then((r) => { if (!r.ok) process.exit(1); }).catch(() => process.exit(1));`,
	];
}

export function buildAppContainerSpec(input: AppContainerSpecInput): AppContainerSpecResult {
	const env: Record<string, string> = {
		...sanitizeAppEnv(input.env),
		NODE_ENV: "production",
		PORT: String(input.appPort),
		// /app and /home/node are read-only; every scratch path must land on the /tmp tmpfs
		HOME: "/tmp",
		// Persistent data dir of the published app (host bind mounted at /data, v4 §3-G3). App
		// config, not a platform secret: injected AFTER sanitization and pinned to /data so an
		// app-supplied DATA_DIR can never relocate it elsewhere.
		[APP_DATA_DIR_ENV]: "/data",
	};
	const health = input.health ?? {
		intervalSeconds: 15,
		timeoutSeconds: 5,
		retries: 3,
		startPeriodSeconds: 20,
	};
	const body: EngineContainerCreateBody = {
		Image: input.image,
		Hostname: input.containerName,
		User: "node",
		WorkingDir: "/app",
		Env: Object.entries(env).map(([key, value]) => `${key}=${value}`),
		Labels: appLabels(input),
		ExposedPorts: { [`${input.appPort}/tcp`]: {} },
		Healthcheck: {
			Test: healthcheckTest(input.appPort),
			Interval: health.intervalSeconds * 1_000_000_000,
			Timeout: health.timeoutSeconds * 1_000_000_000,
			Retries: health.retries,
			StartPeriod: health.startPeriodSeconds * 1_000_000_000,
		},
		HostConfig: {
			RestartPolicy: { Name: "unless-stopped" },
			// host bind, not a named volume: all persistent data stays under deploy/data/
			Binds: [`${input.appDataHostDir}:/data`],
			ReadonlyRootfs: true,
			Tmpfs: { "/tmp": "rw,noexec,nosuid,size=64m" },
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges:true"],
			PidsLimit: input.limits.pidsLimit,
			NanoCpus: Math.round(input.limits.cpus * 1_000_000_000),
			Memory: input.limits.memoryMb * 1024 * 1024,
			// no swap beyond the memory limit: keeps the cgroup limit meaningful
			MemorySwap: input.limits.memoryMb * 1024 * 1024,
			// explicitly no host port bindings; reachable only through the api reverse proxy
			PortBindings: {},
		},
		NetworkingConfig: {
			EndpointsConfig: {
				// deliberately no IPAMConfig: docker assigns the address from the runtime network's own
				// subnet, so how many apps can be published is bounded by that subnet (NB_RUNTIME_SUBNET)
				// instead of a hardcoded /24 window
				[input.networkName]: { Aliases: [input.networkAlias] },
			},
		},
	};
	return { body, env };
}

export interface DataHelperSpecInput {
	image: string;
	containerName: string;
	/** HOST directory of this project's app data */
	appDataHostDir: string;
	projectId: string;
	slug: string;
	/** nonce so concurrent helpers get unique names */
	nonce: string;
}

/**
 * Read-only helper: mounts the app volume and idles so `GET /containers/{id}/archive` can stream
 * files out. ReadOnly mount, no network, no caps, read-only rootfs — it can never write to the app's
 * data even if the app is compromised.
 */
export function buildDataHelperSpec(input: DataHelperSpecInput): EngineContainerCreateBody {
	const mounts: EngineMountSpec[] = [{ Type: "bind", Source: input.appDataHostDir, Target: "/data", ReadOnly: true }];
	return {
		Image: input.image,
		User: "node",
		Entrypoint: ["node", "-e", "setTimeout(() => {}, 600000)"],
		Labels: {
			[MANAGED_LABEL]: "true",
			[PROJECT_LABEL]: input.projectId,
			[SLUG_LABEL]: input.slug,
			[ROLE_LABEL]: ROLE_DATA_HELPER,
		},
		HostConfig: {
			NetworkMode: "none",
			Binds: [`${input.appDataHostDir}:/data:ro`],
			Mounts: mounts,
			ReadonlyRootfs: true,
			Tmpfs: { "/tmp": "rw,noexec,nosuid,size=16m" },
			CapDrop: ["ALL"],
			SecurityOpt: ["no-new-privileges:true"],
			AutoRemove: false,
			RestartPolicy: { Name: "no" },
		},
	};
}
