// Project data browser (workbench "数据库" tab).
//
//   GET /projects/:id/data/files                        -> DataFilesDto
//   GET /projects/:id/data/file?path=                   -> DataFileContentDto
//   GET /projects/:id/data/sqlite?path=                 -> SqliteTablesDto
//   GET /projects/:id/data/sqlite/rows?path=&table=     -> SqliteRowsDto
//
// Source selection: a project with a managed deployment that is intended to be online reads the
// PUBLISHED app data volume through platform-deployer (the only component that can see the named
// volume); every other project reads the generated workspace directly. Owner or admin only, and
// every path goes through the workspace containment check (data-files.ts) before any filesystem or
// deployer call.
import type { DataFilesDto } from "@nexbuild/platform-shared";
import type { DeploymentRow, ProjectRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { AppDeps } from "../deps.ts";
import {
	readDataFileContent,
	readSqliteRows,
	readSqliteTables,
	resolveDataFilePath,
	SQLITE_ROWS_DEFAULT_LIMIT,
	SQLITE_ROWS_MAX_LIMIT,
	scanWorkspaceDataFiles,
} from "../lib/data-files.ts";
import { ApiError } from "../lib/errors.ts";
import { workspaceDirFor } from "../lib/files.ts";
import { deployerForDeployment, forwardWorkspaceRead } from "../lib/nodes.ts";
import { parseIntQuery, queryString } from "../lib/query.ts";
import { loadOwnedProject } from "./projects.ts";

interface DataSource {
	source: "workspace" | "volume";
	deployment: DeploymentRow | null;
}

/**
 * Where the data lives. Published + online deployments keep their SQLite/JSON in the app data
 * volume (`nb-app-{projectId8}-data:/data`), which only the deployer can read; everything else runs
 * in the generated workspace.
 */
async function resolveDataSource(deps: AppDeps, project: ProjectRow): Promise<DataSource> {
	const view = await deps.repos.deployments.findByProjectId(project.id);
	const deployment = view?.deployment ?? null;
	if (
		deployment !== null &&
		deployment.desiredState === "online" &&
		deployment.containerName !== null &&
		deployment.containerName.length > 0
	) {
		return { source: "volume", deployment };
	}
	return { source: "workspace", deployment };
}

function workspaceRootOf(deps: AppDeps, project: ProjectRow): string {
	return workspaceDirFor(deps.config.workspacesDir, project.id);
}

/**
 * Forward to the node that holds the workspace, when this replica is not it. Only the workspace
 * branch needs this — the volume branch already routes through deployerForDeployment, and the
 * deployer's internal API reads the published app's data dir on its own node.
 * Returns true when the upstream owns the response and the caller must return immediately.
 */
async function forwardIfRemoteWorkspace(
	deps: AppDeps,
	request: FastifyRequest,
	reply: FastifyReply,
	project: ProjectRow,
	source: DataSource,
): Promise<boolean> {
	if (source.source !== "workspace") return false;
	return forwardWorkspaceRead(deps, request, reply, project.nodeId);
}

function requirePathParam(request: FastifyRequest): string {
	const query = queryString(request);
	const value = query.path;
	if (value === undefined || value.trim().length === 0) {
		throw ApiError.validation("path query parameter is required");
	}
	return value;
}

export function dataRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/projects/:id/data/files", async (request, reply) => {
			const project = await loadOwnedProject(deps, request);
			reply.header("cache-control", "no-store");
			const source = await resolveDataSource(deps, project);
			if (source.source === "volume" && source.deployment !== null) {
				// Deployer payload is passed through verbatim (it is the DataFilesDto contract).
				return (await deployerForDeployment(deps, source.deployment.nodeId)).dataFiles(source.deployment.id);
			}
			if (await forwardIfRemoteWorkspace(deps, request, reply, project, source)) return reply;
			const scan = await scanWorkspaceDataFiles(workspaceRootOf(deps, project));
			const payload: DataFilesDto = {
				source: "workspace",
				volumeName: source.deployment?.volumeName ?? null,
				files: scan.files,
				truncated: scan.truncated,
			};
			return payload;
		});

		app.get("/projects/:id/data/file", async (request, reply) => {
			const project = await loadOwnedProject(deps, request);
			reply.header("cache-control", "no-store");
			const requested = requirePathParam(request);
			const source = await resolveDataSource(deps, project);
			if (source.source === "volume" && source.deployment !== null) {
				return (await deployerForDeployment(deps, source.deployment.nodeId)).dataFile(
					source.deployment.id,
					requested,
				);
			}
			if (await forwardIfRemoteWorkspace(deps, request, reply, project, source)) return reply;
			const absolute = resolveDataFilePath(workspaceRootOf(deps, project), requested);
			return readDataFileContent(absolute, requested);
		});

		app.get("/projects/:id/data/sqlite", async (request, reply) => {
			const project = await loadOwnedProject(deps, request);
			reply.header("cache-control", "no-store");
			const requested = requirePathParam(request);
			const source = await resolveDataSource(deps, project);
			if (source.source === "volume" && source.deployment !== null) {
				return (await deployerForDeployment(deps, source.deployment.nodeId)).dataSqlite(
					source.deployment.id,
					requested,
				);
			}
			if (await forwardIfRemoteWorkspace(deps, request, reply, project, source)) return reply;
			const absolute = resolveDataFilePath(workspaceRootOf(deps, project), requested);
			const tables = await readSqliteTables(absolute, requested);
			return {
				path: requested,
				tables: tables.map((table) => ({ name: table.name, rowCount: table.rowCount })),
				schema: tables.map((table) => ({ name: table.name, sql: table.sql })),
			};
		});

		app.get("/projects/:id/data/sqlite/rows", async (request, reply) => {
			const project = await loadOwnedProject(deps, request);
			reply.header("cache-control", "no-store");
			const query = queryString(request);
			const requested = requirePathParam(request);
			const table = query.table;
			if (table === undefined || table.trim().length === 0) {
				throw ApiError.validation("table query parameter is required");
			}
			const limit = parseIntQuery(query.limit, SQLITE_ROWS_DEFAULT_LIMIT, 1, SQLITE_ROWS_MAX_LIMIT);
			const offset = parseIntQuery(query.offset, 0, 0, Number.MAX_SAFE_INTEGER);
			const source = await resolveDataSource(deps, project);
			if (source.source === "volume" && source.deployment !== null) {
				return (await deployerForDeployment(deps, source.deployment.nodeId)).dataSqliteRows(
					source.deployment.id,
					requested,
					table,
					limit,
					offset,
				);
			}
			if (await forwardIfRemoteWorkspace(deps, request, reply, project, source)) return reply;
			const absolute = resolveDataFilePath(workspaceRootOf(deps, project), requested);
			const result = await readSqliteRows(absolute, requested, table, limit, offset);
			return { path: requested, table, ...result };
		});
	};
}
