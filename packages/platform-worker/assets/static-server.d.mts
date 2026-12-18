// Type declarations for assets/static-server.mjs (dependency-free preview static server).
// Keeps the runtime asset plain JS while root-level `tsgo --noEmit` (which includes test/**)
// can type-check imports of its pure helpers.
import type { Server } from "node:http";

export interface ResolvedFile {
	kind: "file";
	filePath: string;
}

export interface ResolvedNotFound {
	kind: "notFound";
}

export interface ResolvedForbidden {
	kind: "forbidden";
}

export type ResolvedRequestPath = ResolvedFile | ResolvedNotFound | ResolvedForbidden;

export function normalizeBase(basePath: string | undefined): string;

export function resolveRequestPath(
	rootDir: string,
	basePath: string | undefined,
	urlPathname: string,
): ResolvedRequestPath;

export function createStaticServer(options: { dir: string; base?: string }): Server;
