// Read-through client for platform-deployer's internal HTTP surface (lane D1 contract):
//   GET /internal/deployments/:id/resources  -> DeploymentResourcesDto (live Docker inventory)
//   GET /internal/deployments/:id/logs?tail= -> DeploymentLogsDto
//   GET /internal/deployments/:id/data/files -> DataFilesDto (published app data volume)
//   GET /internal/deployments/:id/data/file?path=             -> DataFileContentDto
//   GET /internal/deployments/:id/data/sqlite?path=           -> SqliteTablesDto
//   GET /internal/deployments/:id/data/sqlite/rows?path=&table=&limit=&offset= -> SqliteRowsDto
// The last three are the volume-backed counterparts of the workspace readers; they are the agreed
// shape with lane D1 (same request/response DTOs as the api endpoints) and are flagged in the D2
// report as "confirm with D1" because only .../data/files is spelled out in the taskbook.
// The api has NO Docker access by design (§7 security baseline), so live container facts are always
// fetched from the deployer and passed through verbatim. Any transport failure or malformed payload
// surfaces as 502 UPSTREAM (or 503 for a data-volume read) with a readable message instead of a
// stack trace. Timeouts come from DEPLOYER_TIMEOUT_MS.
import type {
	DataFileContentDto,
	DataFilesDto,
	DeploymentLogsDto,
	DeploymentResourcesDto,
	SqliteRowsDto,
	SqliteTablesDto,
} from "@nexbuild/platform-shared";
import { ApiError } from "./errors.ts";

export interface DeployerClient {
	resources(deploymentId: string): Promise<DeploymentResourcesDto>;
	logs(deploymentId: string, tail: number): Promise<DeploymentLogsDto>;
	/** Published app data volume listing (source="volume"); the deployer reads the named volume. */
	dataFiles(deploymentId: string): Promise<DataFilesDto>;
	/** One file out of the published app data volume (text kinds inline, binary metadata-only). */
	dataFile(deploymentId: string, path: string): Promise<DataFileContentDto>;
	/** SQLite schema of a file inside the published app data volume. */
	dataSqlite(deploymentId: string, path: string): Promise<SqliteTablesDto>;
	/** SQLite rows of one table inside the published app data volume. */
	dataSqliteRows(
		deploymentId: string,
		path: string,
		table: string,
		limit: number,
		offset: number,
	): Promise<SqliteRowsDto>;
	/**
	 * The same client pointed at ANOTHER node's deployer. A deployer's internal API only knows the
	 * deployments on its own daemon and answers 404 for everything else, so in a cluster the caller
	 * must first resolve nb_deployments.node_id -> nb_deploy_nodes.deployer_url and ask that node.
	 */
	forNode(baseUrl: string): DeployerClient;
}

export interface DeployerClientOptions {
	baseUrl: string;
	timeoutMs: number;
	/** Shared secret required on /internal/*; empty omits the header (network isolation only). */
	internalToken?: string;
}

function joinUrl(baseUrl: string, suffix: string): string {
	const trimmedBase = baseUrl.replace(/\/+$/, "");
	return `${trimmedBase}${suffix.startsWith("/") ? suffix : `/${suffix}`}`;
}

function describeFailure(error: unknown): string {
	if (error instanceof Error) {
		const code = (error as { cause?: { code?: string } }).cause?.code;
		if (typeof code === "string" && code.length > 0) return `${error.message} (${code})`;
		return error.message;
	}
	return String(error);
}

/**
 * Fetch one deployer endpoint and return its JSON verbatim. `unreachableStatus` lets a caller pick
 * 503 (published app data is a user-facing dependency) over the 502 used for admin diagnostics.
 */
async function fetchJson<T>(
	options: DeployerClientOptions,
	path: string,
	label: string,
	unreachableStatus: 502 | 503 = 502,
): Promise<T> {
	const url = joinUrl(options.baseUrl, path);
	const token = options.internalToken ?? "";
	let response: Response;
	try {
		response = await fetch(url, {
			method: "GET",
			headers:
				token.length > 0
					? { accept: "application/json", "x-nb-internal-token": token }
					: { accept: "application/json" },
			signal: AbortSignal.timeout(options.timeoutMs),
		});
	} catch (error) {
		const message = `deployer is unreachable (${label}): ${describeFailure(error)}`;
		if (unreachableStatus === 503) {
			throw new ApiError(503, "UPSTREAM", message, { url }, true);
		}
		throw ApiError.upstream(message, { url });
	}
	if (!response.ok) {
		const body = await response.text().catch(() => "");
		const detail = body.slice(0, 200);
		throw ApiError.upstream(
			`deployer responded HTTP ${response.status} for ${label}${detail.length > 0 ? `: ${detail}` : ""}`,
			{ url, status: response.status },
		);
	}
	try {
		return (await response.json()) as T;
	} catch (error) {
		throw ApiError.upstream(`deployer returned malformed JSON for ${label}: ${describeFailure(error)}`, { url });
	}
}

function assertStringArray(value: unknown, label: string): string[] {
	if (!Array.isArray(value) || !value.every((item) => typeof item === "string")) {
		throw ApiError.upstream(`deployer returned an invalid ${label} payload`);
	}
	return value as string[];
}

export function createDeployerClient(options: DeployerClientOptions): DeployerClient {
	return {
		async resources(deploymentId) {
			const payload = await fetchJson<DeploymentResourcesDto>(
				options,
				`/internal/deployments/${encodeURIComponent(deploymentId)}/resources`,
				"deployment resources",
			);
			if (typeof payload !== "object" || payload === null) {
				throw ApiError.upstream("deployer returned an invalid resources payload");
			}
			// Minimal shape check so a broken deployer cannot poison the admin console.
			if (!Array.isArray(payload.networks) || !Array.isArray(payload.volumes) || !Array.isArray(payload.ports)) {
				throw ApiError.upstream("deployer returned an invalid resources payload (networks/volumes/ports)");
			}
			return payload;
		},
		async logs(deploymentId, tail) {
			const payload = await fetchJson<DeploymentLogsDto>(
				options,
				`/internal/deployments/${encodeURIComponent(deploymentId)}/logs?tail=${tail}`,
				"deployment logs",
			);
			if (typeof payload !== "object" || payload === null) {
				throw ApiError.upstream("deployer returned an invalid logs payload");
			}
			return {
				containerName: payload.containerName ?? null,
				lines: assertStringArray(payload.lines, "logs"),
				truncated: payload.truncated === true,
			};
		},
		async dataFile(deploymentId, path) {
			const payload = await fetchJson<DataFileContentDto>(
				options,
				`/internal/deployments/${encodeURIComponent(deploymentId)}/data/file?path=${encodeURIComponent(path)}`,
				"deployment data file",
				503,
			);
			if (typeof payload !== "object" || payload === null) {
				throw ApiError.upstream("deployer returned an invalid data file payload");
			}
			return payload;
		},
		async dataSqlite(deploymentId, path) {
			const payload = await fetchJson<SqliteTablesDto>(
				options,
				`/internal/deployments/${encodeURIComponent(deploymentId)}/data/sqlite?path=${encodeURIComponent(path)}`,
				"deployment sqlite schema",
				503,
			);
			if (typeof payload !== "object" || payload === null || !Array.isArray(payload.tables)) {
				throw ApiError.upstream("deployer returned an invalid sqlite schema payload");
			}
			return payload;
		},
		async dataSqliteRows(deploymentId, path, table, limit, offset) {
			const query = `path=${encodeURIComponent(path)}&table=${encodeURIComponent(table)}&limit=${limit}&offset=${offset}`;
			const payload = await fetchJson<SqliteRowsDto>(
				options,
				`/internal/deployments/${encodeURIComponent(deploymentId)}/data/sqlite/rows?${query}`,
				"deployment sqlite rows",
				503,
			);
			if (typeof payload !== "object" || payload === null || !Array.isArray(payload.rows)) {
				throw ApiError.upstream("deployer returned an invalid sqlite rows payload");
			}
			return payload;
		},
		async dataFiles(deploymentId) {
			const payload = await fetchJson<DataFilesDto>(
				options,
				`/internal/deployments/${encodeURIComponent(deploymentId)}/data/files`,
				"deployment data files",
				503,
			);
			if (typeof payload !== "object" || payload === null || !Array.isArray(payload.files)) {
				throw ApiError.upstream("deployer returned an invalid data files payload");
			}
			return payload;
		},
		forNode(baseUrl) {
			return createDeployerClient({ ...options, baseUrl: baseUrl.replace(/\/+$/, "") });
		},
	};
}
