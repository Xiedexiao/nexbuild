// Per-turn .mcp.json materialization (pi-mcp-adapter convention): admin-enabled MCP servers are
// written to the workspace root so every engine turn sees the current configuration. stdio env
// values and remote headers are decrypted at write time (mode 0600, like models.json). Failures
// are non-fatal: the turn continues without MCP tools.
import { chmod, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { decryptApiKey } from "@nexbuild/platform-shared/crypto";
import { type McpServerRow, mcpServers } from "@nexbuild/platform-shared/schema";
import { eq } from "drizzle-orm";
import type { Db } from "../lib/db.ts";
import type { Logger } from "../lib/log.ts";

/** One entry of the standard .mcp.json "mcpServers" map. */
export interface McpJsonServer {
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	url?: string;
	headers?: Record<string, string>;
	/** sse transport marker; streamable-http needs no type field */
	type?: "sse";
}

export interface McpJson {
	mcpServers: Record<string, McpJsonServer>;
}

function decryptMap(stored: string | null, encryptionSecret: string): Record<string, string> {
	if (stored === null) return {};
	try {
		const parsed: unknown = JSON.parse(stored);
		if (parsed === null || typeof parsed !== "object") return {};
		const result: Record<string, string> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value !== "string") continue;
			const plain = decryptApiKey(encryptionSecret, value);
			if (plain === undefined) continue; // corrupt cipher: skip the entry, keep the rest
			result[key] = plain;
		}
		return result;
	} catch {
		return {};
	}
}

function parseArgsJson(stored: string | null): string[] | undefined {
	if (stored === null) return undefined;
	try {
		const parsed: unknown = JSON.parse(stored);
		if (!Array.isArray(parsed)) return undefined;
		const args = parsed.filter((item): item is string => typeof item === "string");
		return args.length > 0 ? args : undefined;
	} catch {
		return undefined;
	}
}

export function buildMcpJson(rows: readonly McpServerRow[], encryptionSecret: string): McpJson {
	const out: Record<string, McpJsonServer> = {};
	for (const row of rows) {
		if (row.transport === "stdio") {
			if (row.command === null || row.command === "") continue;
			const args = parseArgsJson(row.argsJson);
			const env = decryptMap(row.envJson, encryptionSecret);
			out[row.name] = {
				command: row.command,
				...(args !== undefined ? { args } : {}),
				...(Object.keys(env).length > 0 ? { env } : {}),
			};
		} else {
			if (row.url === null || row.url === "") continue;
			const headers = decryptMap(row.headersJson, encryptionSecret);
			out[row.name] = {
				url: row.url,
				...(Object.keys(headers).length > 0 ? { headers } : {}),
				...(row.transport === "sse" ? { type: "sse" as const } : {}),
			};
		}
	}
	return { mcpServers: out };
}

/**
 * Rewrite {ws}/.mcp.json from the admin-managed MCP servers. Non-fatal by design: a DB hiccup or
 * corrupt cipher must not fail the turn — the engine runs without MCP tools instead.
 */
export async function materializeMcpJson(
	db: Db,
	encryptionSecret: string,
	workspaceDir: string,
	log: Logger,
): Promise<void> {
	const path = join(workspaceDir, ".mcp.json");
	try {
		const rows = await db.select().from(mcpServers).where(eq(mcpServers.enabled, true));
		const json = buildMcpJson(rows, encryptionSecret);
		if (Object.keys(json.mcpServers).length === 0) {
			// remove a stale file so disabled/deleted servers disappear next turn
			await rm(path).catch(() => {});
			return;
		}
		await writeFile(path, `${JSON.stringify(json, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
		// the file embeds decrypted secrets — force 0600 even when overwriting an existing file
		await chmod(path, 0o600).catch(() => {});
	} catch (error) {
		log.warn("failed to materialize .mcp.json; continuing without MCP servers", {
			error: error instanceof Error ? error.message : String(error),
		});
	}
}
