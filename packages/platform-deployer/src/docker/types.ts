// Minimal typed surface of the Docker Engine API used by the deployer. Only the fields the
// deployer reads/writes are modelled; the wire shapes follow the Engine API v1.4x documentation.
// Everything is plain JSON so it can be logged and unit-tested.

export interface EngineVersion {
	Version: string;
	ApiVersion: string;
	Os: string;
	Arch: string;
}

export interface EngineImageInspect {
	Id: string;
	RepoTags: string[] | null;
	RepoDigests: string[] | null;
	Size: number;
	Created: string;
}

export interface EngineHealth {
	Status: "none" | "starting" | "healthy" | "unhealthy";
	FailingStreak: number;
	Log: { Start: string; End: string; ExitCode: number; Output: string }[];
}

export interface EngineContainerState {
	Status: "created" | "running" | "paused" | "restarting" | "removing" | "exited" | "dead";
	Running: boolean;
	Paused: boolean;
	Restarting: boolean;
	ExitCode: number;
	Error: string;
	StartedAt: string;
	FinishedAt: string;
	Health?: EngineHealth;
}

export interface EngineContainerInspect {
	Id: string;
	Name: string;
	Created: string;
	Path: string;
	Args: string[];
	State: EngineContainerState;
	Image: string;
	RestartCount: number;
	Platform: string;
	Config: {
		Hostname: string;
		User: string;
		Env: string[] | null;
		Cmd: string[] | null;
		Entrypoint: string[] | null;
		Image: string;
		WorkingDir: string;
		Labels: Record<string, string> | null;
	};
	HostConfig: {
		ReadonlyRootfs?: boolean;
		NetworkMode?: string;
		CapDrop?: string[] | null;
		SecurityOpt?: string[] | null;
		PidsLimit?: number | null;
		NanoCpus?: number;
		Memory?: number;
		MemorySwap?: number;
		RestartPolicy?: { Name: string; MaximumRetryCount: number };
		Tmpfs?: Record<string, string> | null;
	};
	Mounts: { Type: string; Name?: string; Source: string; Destination: string; Mode: string; RW: boolean }[];
	NetworkSettings: {
		Ports: Record<string, { HostIp: string; HostPort: string }[] | null> | null;
		Networks: Record<
			string,
			{ NetworkID: string; IPAddress: string; Gateway: string; Aliases: string[] | null; MacAddress?: string }
		> | null;
	};
}

export interface EngineContainerSummary {
	Id: string;
	Names: string[];
	Image: string;
	ImageID: string;
	State: string;
	Status: string;
	Created: number;
	Labels: Record<string, string>;
}

export interface EngineNetworkInspect {
	Id: string;
	Name: string;
	Driver: string;
	Internal: boolean;
	IPAM: { Config: { Subnet: string; Gateway: string }[] | null };
	Containers: Record<string, { Name: string; IPv4Address: string; MacAddress?: string }> | null;
}

export interface EngineVolumeInspect {
	Name: string;
	Driver: string;
	Mountpoint: string;
	Labels: Record<string, string> | null;
	CreatedAt?: string;
}

export interface EngineMountSpec {
	Type: "volume" | "bind" | "tmpfs";
	Source?: string;
	Target: string;
	ReadOnly?: boolean;
}

export interface EngineHealthcheckSpec {
	Test: string[];
	Interval: number;
	Timeout: number;
	Retries: number;
	StartPeriod: number;
}

export interface EngineHostConfig {
	RestartPolicy?: { Name: string; MaximumRetryCount?: number };
	/** canonical mount list: POST /containers/create silently ignores a top-level "Mounts" field */
	Mounts?: EngineMountSpec[];
	/** "hostPath:/containerPath[:ro]" entries; used for app data so no docker volume is created */
	Binds?: string[];
	ReadonlyRootfs?: boolean;
	Tmpfs?: Record<string, string>;
	CapDrop?: string[];
	SecurityOpt?: string[];
	PidsLimit?: number;
	NanoCpus?: number;
	Memory?: number;
	MemorySwap?: number;
	NetworkMode?: string;
	PortBindings?: Record<string, unknown>;
	AutoRemove?: boolean;
	LogConfig?: { Type: string; Config?: Record<string, string> };
}

export interface EngineContainerCreateBody {
	Image: string;
	Hostname?: string;
	User?: string;
	Env?: string[];
	Cmd?: string[];
	Entrypoint?: string[];
	WorkingDir?: string;
	Labels?: Record<string, string>;
	ExposedPorts?: Record<string, Record<string, never>>;
	Healthcheck?: EngineHealthcheckSpec;
	HostConfig?: EngineHostConfig;
	NetworkingConfig?: {
		EndpointsConfig: Record<string, { Aliases?: string[]; IPAMConfig?: { IPv4Address: string } }>;
	};
}

export interface EngineContainerCreated {
	Id: string;
	Warnings: string[] | null;
}

export interface EngineBuildResult {
	imageId: string;
	stream: string[];
}

export interface EngineArchiveStat {
	name: string;
	size: number;
	mode: number;
	mtime: string;
}
