// /admin/mcp-servers — CRUD for MCP servers surfaced to the pi engine via per-workspace .mcp.json
// (pi-mcp-adapter). stdio env values and remote headers are stored AES-256-GCM encrypted and only
// returned as configured key lists; :test runs a best-effort reachability probe.
import {
	asMcpTransport,
	createMcpServerRequest,
	type McpServerDto,
	type McpTransport,
	updateMcpServerRequest,
} from "@nexbuild/platform-shared";
import type { McpServerRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { writeAudit } from "../../lib/audit.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { mcpServerDto } from "../../lib/dto.ts";
import { ApiError } from "../../lib/errors.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { uuidv7 } from "../../lib/ids.ts";
import { probeRemoteEndpoint, probeStdioCommand } from "../../lib/mcp-probe.ts";
import { parseUuidParam } from "../../lib/query.ts";

type TransportFields = {
	transport: McpTransport;
	command?: string | null;
	url?: string | null;
};

function assertTransportFields(fields: TransportFields): void {
	if (fields.transport === "stdio" && (fields.command ?? "") === "") {
		throw ApiError.validation("stdio transport requires a command");
	}
	if (fields.transport !== "stdio" && (fields.url ?? "") === "") {
		throw ApiError.validation(`${fields.transport} transport requires a url`);
	}
}

function encryptMap(values: Record<string, string>, vault: AppDeps["vault"]): string {
	return JSON.stringify(Object.fromEntries(Object.entries(values).map(([key, value]) => [key, vault.encrypt(value)])));
}

function decryptMap(stored: string | null, vault: AppDeps["vault"]): Record<string, string> {
	if (stored === null) return {};
	try {
		const parsed: unknown = JSON.parse(stored);
		if (parsed === null || typeof parsed !== "object") return {};
		const result: Record<string, string> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value === "string") {
				const plain = vault.decrypt(value);
				if (plain !== null) result[key] = plain;
			}
		}
		return result;
	} catch {
		return {};
	}
}

function parseArgsJson(stored: string | null): string[] {
	if (stored === null) return [];
	try {
		const parsed: unknown = JSON.parse(stored);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

async function findMcpServerById(deps: AppDeps, id: string): Promise<McpServerRow> {
	const row = await deps.repos.mcpServers.findById(id);
	if (row === undefined) throw ApiError.notFound("mcp server not found");
	return row;
}

export function adminMcpServerRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/mcp-servers", async (): Promise<McpServerDto[]> => {
			const rows = await deps.repos.mcpServers.list();
			return rows.map((row) => mcpServerDto(row));
		});

		app.post(
			"/mcp-servers",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const body = parseWith(createMcpServerRequest, request.body);
				assertTransportFields(body);
				if (await deps.repos.mcpServers.existsByName(body.name)) {
					throw ApiError.conflict(`mcp server name "${body.name}" is already taken`);
				}
				const created = await deps.repos.mcpServers.create({
					id: uuidv7(),
					name: body.name,
					description: body.description ?? null,
					transport: body.transport,
					command: body.command ?? null,
					argsJson: body.args !== undefined ? JSON.stringify(body.args) : null,
					envJson: body.env !== undefined ? encryptMap(body.env, deps.vault) : null,
					url: body.url ?? null,
					headersJson: body.headers !== undefined ? encryptMap(body.headers, deps.vault) : null,
					enabled: body.enabled,
					createdBy: actor.id,
				});
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.mcpServer.create",
					resourceType: "mcp_server",
					resourceId: created.id,
					payload: { name: created.name, transport: created.transport },
				});
				return reply.code(201).send(mcpServerDto(created));
			},
		);

		app.put(
			"/mcp-servers/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const server = await findMcpServerById(deps, parseUuidParam(params.id, "mcp server id"));
				const body = parseWith(updateMcpServerRequest, request.body);
				if (body.name !== undefined && body.name !== server.name) {
					if (await deps.repos.mcpServers.existsByName(body.name, server.id)) {
						throw ApiError.conflict(`mcp server name "${body.name}" is already taken`);
					}
				}
				assertTransportFields({
					transport: asMcpTransport(body.transport ?? server.transport),
					command: body.command !== undefined ? body.command : server.command,
					url: body.url !== undefined ? body.url : server.url,
				});
				const updated = await deps.repos.mcpServers.update(server.id, {
					...(body.name !== undefined ? { name: body.name } : {}),
					...(body.description !== undefined ? { description: body.description } : {}),
					...(body.transport !== undefined ? { transport: body.transport } : {}),
					...(body.command !== undefined ? { command: body.command } : {}),
					...(body.args !== undefined ? { argsJson: JSON.stringify(body.args) } : {}),
					...(body.env !== undefined ? { envJson: encryptMap(body.env, deps.vault) } : {}),
					...(body.url !== undefined ? { url: body.url } : {}),
					...(body.headers !== undefined ? { headersJson: encryptMap(body.headers, deps.vault) } : {}),
					...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
				});
				if (updated === undefined) throw ApiError.internal("failed to update mcp server");
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.mcpServer.update",
					resourceType: "mcp_server",
					resourceId: updated.id,
					payload: { name: updated.name, enabled: updated.enabled },
				});
				return mcpServerDto(updated);
			},
		);

		app.delete(
			"/mcp-servers/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const server = await findMcpServerById(deps, parseUuidParam(params.id, "mcp server id"));
				await deps.repos.mcpServers.remove(server.id);
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.mcpServer.delete",
					resourceType: "mcp_server",
					resourceId: server.id,
					payload: { name: server.name },
				});
				return reply.code(204).send();
			},
		);

		app.post("/mcp-servers/:id/test", async (request) => {
			requireAdmin(request);
			const params = request.params as { id: string };
			const server = await findMcpServerById(deps, parseUuidParam(params.id, "mcp server id"));
			if (server.transport === "stdio") {
				const env = decryptMap(server.envJson, deps.vault);
				return probeStdioCommand(server.command ?? "", parseArgsJson(server.argsJson), env);
			}
			return probeRemoteEndpoint(server.url ?? "", decryptMap(server.headersJson, deps.vault));
		});
	};
}
