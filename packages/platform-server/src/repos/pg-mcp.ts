// Drizzle/pg repository: admin-managed MCP servers (pi-mcp-adapter via per-workspace .mcp.json).
import { type McpServerRow, mcpServers } from "@nexbuild/platform-shared/schema";
import { and, asc, eq, ne } from "drizzle-orm";
import type { Db } from "../deps.ts";
import type { McpServersRepo } from "./types.ts";

export function createPgMcpServers(db: Db): McpServersRepo {
	return {
		async list(): Promise<McpServerRow[]> {
			return db.select().from(mcpServers).orderBy(asc(mcpServers.name));
		},
		async listEnabled(): Promise<McpServerRow[]> {
			return db.select().from(mcpServers).where(eq(mcpServers.enabled, true)).orderBy(asc(mcpServers.name));
		},
		async findById(id) {
			const [row] = await db.select().from(mcpServers).where(eq(mcpServers.id, id)).limit(1);
			return row;
		},
		async existsByName(name, excludeId) {
			const conditions = [eq(mcpServers.name, name)];
			if (excludeId !== undefined) conditions.push(ne(mcpServers.id, excludeId));
			const [row] = await db
				.select({ id: mcpServers.id })
				.from(mcpServers)
				.where(and(...conditions))
				.limit(1);
			return row !== undefined;
		},
		async create(input): Promise<McpServerRow> {
			const now = new Date();
			const [row] = await db
				.insert(mcpServers)
				.values({ ...input, createdAt: now, updatedAt: now })
				.returning();
			if (row === undefined) throw new Error("failed to insert mcp server");
			return row;
		},
		async update(id, patch) {
			const [row] = await db
				.update(mcpServers)
				.set({ ...patch, updatedAt: new Date() })
				.where(eq(mcpServers.id, id))
				.returning();
			return row;
		},
		async remove(id) {
			const rows = await db.delete(mcpServers).where(eq(mcpServers.id, id)).returning({ id: mcpServers.id });
			return rows.length > 0;
		},
	};
}
