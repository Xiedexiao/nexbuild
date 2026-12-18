// Internal read-only HTTP API of the deployer. This is the ONLY way platform-server can show live
// Docker inventory, container logs and published-app data: the api container has no docker socket
// (20-deployment.md §7). The listener is bound to the compose internal network and is never
// published to the host; an optional shared token (NB_INTERNAL_TOKEN) can be required on top.
//
//   GET /health/live
//   GET /internal/deployments/{idOrProjectId}/resources
//   GET /internal/deployments/{idOrProjectId}/logs?tail=200
//   GET /internal/deployments/{idOrProjectId}/data/files
//   GET /internal/deployments/{idOrProjectId}/data/file?path=…
//   GET /internal/deployments/{idOrProjectId}/data/sqlite?path=…
//   GET /internal/deployments/{idOrProjectId}/data/sqlite/rows?path=…&table=…&limit=&offset=
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { DataFileContentDto, DataFilesDto, SqliteRowsDto, SqliteTablesDto } from "@nexbuild/platform-shared";
import {
	classifyDataFile,
	DATA_ROWS_DEFAULT_LIMIT,
	DATA_ROWS_MAX_LIMIT,
	DATA_SQLITE_MAX_BYTES,
	DATA_TEXT_MAX_BYTES,
	isInlineTextKind,
	normalizeDataRelativePath,
} from "../data/kinds.ts";
import { buildLogsDto, buildResourcesDto } from "../data/resources.ts";
import { inspectSqlite, readSqliteRows, withSqliteCopy } from "../data/sqlite.ts";
import { VolumeBrowser } from "../data/volume.ts";
import type { KeyedLock } from "../deploy/locks.ts";
import type { DeployerDeps } from "../deploy/operations.ts";
import { createDataHelper, resolveContainerName } from "../deploy/operations.ts";
import { type DeploymentSnapshot, loadDeploymentSnapshot, loadRelease } from "../deploy/state.ts";
import { DockerApiError } from "../docker/engine.ts";
import type { EngineNetworkInspect } from "../docker/types.ts";

export interface InternalApiDeps extends DeployerDeps {
	locks: KeyedLock;
}

export interface InternalApi {
	server: Server;
	start(): Promise<void>;
	stop(): Promise<void>;
}

export const LOGS_DEFAULT_TAIL = 200;
export const LOGS_MAX_TAIL = 1000;

class HttpError extends Error {
	readonly status: number;
	readonly code: string;
	readonly retryable: boolean;

	constructor(status: number, code: string, message: string, retryable = false) {
		super(message);
		this.status = status;
		this.code = code;
		this.retryable = retryable;
	}
}

function sendJson(res: ServerResponse, status: number, body: unknown): void {
	const payload = Buffer.from(`${JSON.stringify(body)}\n`, "utf8");
	res.writeHead(status, {
		"content-type": "application/json; charset=utf-8",
		"content-length": String(payload.length),
		"cache-control": "no-store",
	});
	res.end(payload);
}

function sendError(res: ServerResponse, error: unknown): void {
	if (error instanceof HttpError) {
		sendJson(res, error.status, {
			error: { code: error.code, message: error.message, retryable: error.retryable },
		});
		return;
	}
	if (error instanceof DockerApiError) {
		const status = error.notFound ? 404 : 502;
		sendJson(res, status, {
			error: {
				code: error.notFound ? "NOT_FOUND" : "UPSTREAM",
				message: error.message.slice(0, 500),
				retryable: !error.notFound,
			},
		});
		return;
	}
	const message = error instanceof Error ? error.message : String(error);
	sendJson(res, 500, { error: { code: "INTERNAL", message: message.slice(0, 500), retryable: false } });
}

function intParam(value: string | null, fallback: number, min: number, max: number): number {
	if (value === null || value === "") return fallback;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isFinite(parsed)) return fallback;
	return Math.min(max, Math.max(min, parsed));
}

export function createInternalApi(deps: InternalApiDeps): InternalApi {
	const browser = new VolumeBrowser({ engine: deps.engine, log: deps.log });
	const log = deps.log;

	async function requireDeployment(idOrProjectId: string): Promise<DeploymentSnapshot> {
		const snapshot = await loadDeploymentSnapshot(deps.db, idOrProjectId);
		if (snapshot === null) throw new HttpError(404, "NOT_FOUND", `部署不存在：${idOrProjectId}`);
		return snapshot;
	}

	/**
	 * Live container of a deployment: the recorded name, else the name derived from the release the
	 * row targets (pre-fix rows have container_name NULL) — so /resources and /logs work before the
	 * next deploy rewrites the column.
	 */
	async function inspectDeploymentContainer(snapshot: DeploymentSnapshot) {
		const releaseId = snapshot.activeReleaseId ?? snapshot.observedReleaseId;
		const release = releaseId === null ? null : await loadRelease(deps.db, releaseId);
		const name = resolveContainerName(snapshot, release);
		if (name === null) return { inspect: null, name: null };
		const inspect = await deps.engine.inspectContainer(name);
		return { inspect, name };
	}

	/**
	 * Run `fn` with a container id whose filesystem exposes the app's data volume. Prefers the app
	 * container itself (works while running and while stopped); falls back to a throwaway read-only
	 * helper container when the app has never been created.
	 */
	async function withVolumeContainer<T>(
		snapshot: DeploymentSnapshot,
		fn: (containerId: string) => Promise<T>,
	): Promise<T> {
		if (snapshot.containerId !== null) {
			const inspect = await deps.engine.inspectContainer(snapshot.containerId);
			if (inspect !== null) return fn(inspect.Id);
		}
		const releaseId = snapshot.activeReleaseId ?? snapshot.observedReleaseId;
		const release = releaseId === null ? null : await loadRelease(deps.db, releaseId);
		const derived = resolveContainerName(snapshot, release);
		if (derived !== null) {
			const inspect = await deps.engine.inspectContainer(derived);
			if (inspect !== null) return fn(inspect.Id);
		}
		const helper = await createDataHelper(deps, { snapshot });
		if (helper === null) {
			throw new HttpError(409, "CONFLICT", "应用尚未部署或数据卷不存在，无法浏览数据（先执行一次部署）", false);
		}
		try {
			return await fn(helper.containerId);
		} finally {
			await deps.engine.removeContainer(helper.containerId, { force: true }).catch((error: unknown) => {
				log.warn("data helper cleanup failed", { containerId: helper.containerId, error: String(error) });
			});
		}
	}

	async function networkSubnets(): Promise<Map<string, string>> {
		const map = new Map<string, string>();
		try {
			const network: EngineNetworkInspect | null = await deps.engine.inspectNetwork(deps.env.runtimeNetwork);
			const subnet = network?.IPAM.Config?.[0]?.Subnet;
			if (network !== null && subnet !== undefined) map.set(network.Name, subnet);
		} catch (error) {
			log.warn("runtime network inspect failed", { error: String(error) });
		}
		return map;
	}

	async function handle(url: URL, req: IncomingMessage): Promise<unknown> {
		if (req.method !== "GET" && req.method !== "HEAD") {
			throw new HttpError(405, "VALIDATION", "only GET is supported");
		}
		const segments = url.pathname.split("/").filter((segment) => segment !== "");
		if (url.pathname === "/health/live") {
			return { status: "ok", apiVersion: deps.engine.apiVersion, uptimeSeconds: Math.round(process.uptime()) };
		}
		if (segments[0] !== "internal" || segments[1] !== "deployments" || segments.length < 4) {
			throw new HttpError(404, "NOT_FOUND", `未知路径：${url.pathname}`);
		}
		const idOrProjectId = decodeURIComponent(segments[2] ?? "");
		const resource = segments[3];
		// sub-path after /data (e.g. "files", "file", "sqlite", "sqlite/rows")
		const action = segments.slice(4).join("/");
		const snapshot = await requireDeployment(idOrProjectId);
		const resolved = await inspectDeploymentContainer(snapshot);
		const inspect = resolved.inspect;

		if (resource === "resources") {
			return buildResourcesDto(inspect, await networkSubnets());
		}
		if (resource === "logs") {
			const tail = intParam(url.searchParams.get("tail"), LOGS_DEFAULT_TAIL, 1, LOGS_MAX_TAIL);
			if (inspect === null) return buildLogsDto(resolved.name, "", tail);
			const text = await deps.engine.containerLogs(inspect.Id, { tail });
			return buildLogsDto(inspect.Name.replace(/^\//, ""), text, tail);
		}
		if (resource !== "data") throw new HttpError(404, "NOT_FOUND", `未知资源：${resource}`);

		if (action === "" || action === "files") {
			return withVolumeContainer(snapshot, async (containerId) => {
				const list = await browser.listFiles(containerId);
				const payload: DataFilesDto = {
					source: "volume",
					volumeName: snapshot.volumeName,
					files: list.files,
					truncated: list.truncated,
				};
				return payload;
			});
		}
		if (action === "file") {
			const raw = url.searchParams.get("path") ?? "";
			const relative = normalizeDataRelativePath(raw);
			if (relative === null) throw new HttpError(400, "VALIDATION", "path 必须是 /data 下的相对路径");
			return withVolumeContainer(snapshot, async (containerId) => {
				const stat = await browser.stat(containerId, relative);
				if (stat === null) throw new HttpError(404, "NOT_FOUND", `数据文件不存在：${relative}`);
				const kind = classifyDataFile(relative);
				const payload: DataFileContentDto = {
					path: relative,
					kind,
					size: stat.size,
					content: null,
					truncated: false,
				};
				if (!isInlineTextKind(kind)) return payload;
				const data = await browser.readFile(containerId, relative, DATA_TEXT_MAX_BYTES);
				if (data === null) throw new HttpError(404, "NOT_FOUND", `数据文件不存在：${relative}`);
				payload.content = data.toString("utf8");
				payload.size = data.byteLength;
				payload.truncated = data.byteLength >= DATA_TEXT_MAX_BYTES;
				return payload;
			});
		}
		if (action === "sqlite" || action === "sqlite/rows") {
			const raw = url.searchParams.get("path") ?? "";
			const relative = normalizeDataRelativePath(raw);
			if (relative === null) throw new HttpError(400, "VALIDATION", "path 必须是 /data 下的相对路径");
			const fileName = relative.slice(relative.lastIndexOf("/") + 1);
			return withVolumeContainer(snapshot, async (containerId) => {
				const data = await browser.readFile(containerId, relative, DATA_SQLITE_MAX_BYTES);
				if (data === null) throw new HttpError(404, "NOT_FOUND", `SQLite 文件不存在：${relative}`);
				const wal = await browser.readFile(containerId, `${relative}-wal`, DATA_SQLITE_MAX_BYTES).catch(() => null);
				return withSqliteCopy(fileName, data, wal, (db) => {
					if (action === "sqlite") {
						const inspection = inspectSqlite(db, relative);
						const payload: SqliteTablesDto = {
							path: relative,
							tables: inspection.tables,
							schema: inspection.schema,
						};
						return payload;
					}
					const table = url.searchParams.get("table") ?? "";
					if (table === "") throw new HttpError(400, "VALIDATION", "table 参数必填");
					const limit = intParam(url.searchParams.get("limit"), DATA_ROWS_DEFAULT_LIMIT, 1, DATA_ROWS_MAX_LIMIT);
					const offset = intParam(url.searchParams.get("offset"), 0, 0, Number.MAX_SAFE_INTEGER);
					try {
						const payload: SqliteRowsDto = readSqliteRows(db, relative, { table, limit, offset });
						return payload;
					} catch (error) {
						const message = error instanceof Error ? error.message : String(error);
						// the only expected failure is a table that does not exist in this database
						if (message.startsWith("table not found")) throw new HttpError(404, "NOT_FOUND", message);
						throw error;
					}
				});
			});
		}
		throw new HttpError(404, "NOT_FOUND", `未知数据端点：data/${action}`);
	}

	const server = createServer((req: IncomingMessage, res: ServerResponse) => {
		const url = new URL(req.url ?? "/", `http://${req.headers.host ?? "deployer"}`);
		if (deps.env.internalToken !== "") {
			const token = req.headers["x-nb-internal-token"];
			if (token !== deps.env.internalToken) {
				sendJson(res, 401, {
					error: { code: "AUTH_REQUIRED", message: "缺少或错误的 x-nb-internal-token", retryable: false },
				});
				return;
			}
		}
		void handle(url, req)
			.then((body) => {
				if (!res.headersSent) sendJson(res, 200, body);
			})
			.catch((error: unknown) => {
				log.warn("internal api request failed", { path: url.pathname, error: String(error) });
				if (!res.headersSent) sendError(res, error);
				else res.destroy();
			});
	});

	return {
		server,
		start: () =>
			new Promise<void>((resolve, reject) => {
				server.once("error", reject);
				server.listen(deps.env.httpPort, "0.0.0.0", () => {
					server.removeListener("error", reject);
					log.info("internal api listening", {
						port: deps.env.httpPort,
						tokenRequired: deps.env.internalToken !== "",
					});
					resolve();
				});
			}),
		stop: () =>
			new Promise<void>((resolve) => {
				server.close(() => resolve());
			}),
	};
}
