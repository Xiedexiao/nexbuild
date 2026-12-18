// Read-only access to a published app's data volume through the Docker Engine archive endpoint:
//   GET /containers/{id}/archive?path=/data[/…]  ->  tar stream, parsed incrementally
//
// Chosen path: the app container itself when it exists (running or stopped); otherwise a throwaway
// read-only helper container mounting the same named volume. The host path
// /var/lib/docker/volumes/<name>/_data is deliberately NOT used — the deployer does not mount the
// host docker root and must not need it. Nothing here ever writes to the volume.
import type { DataFileDto } from "@nexbuild/platform-shared";
import { DockerApiError, type DockerEngine } from "../docker/engine.ts";
import type { EngineArchiveStat } from "../docker/types.ts";
import type { Logger } from "../lib/log.ts";
import { scanTarStream, type TarEntryHeader } from "../tar/read.ts";
import {
	APP_DATA_MOUNT,
	classifyDataFile,
	DATA_LIST_MAX_DEPTH,
	DATA_LIST_MAX_FILES,
	DATA_LIST_MAX_STREAM_BYTES,
	dataContainerPath,
	dataRelativeDepth,
	hasSkippedSegment,
	normalizeDataRelativePath,
} from "./kinds.ts";

export interface VolumeBrowserDeps {
	engine: DockerEngine;
	log: Logger;
}

export interface DataFileList {
	files: DataFileDto[];
	truncated: boolean;
	/** archive entries seen (before filtering/caps) */
	scanned: number;
}

export class VolumeBrowser {
	private readonly deps: VolumeBrowserDeps;

	constructor(deps: VolumeBrowserDeps) {
		this.deps = deps;
	}

	/** List top-level + one nesting level of /data, capped by count and streamed bytes. */
	async listFiles(containerId: string, options: { maxFiles?: number; maxBytes?: number } = {}): Promise<DataFileList> {
		const maxFiles = options.maxFiles ?? DATA_LIST_MAX_FILES;
		const stream = await this.deps.engine.archive(containerId, APP_DATA_MOUNT);
		const scan = await scanTarStream(stream, {
			maxTotalBytes: options.maxBytes ?? DATA_LIST_MAX_STREAM_BYTES,
			onEntry: () => "skip", // headers only: never buffer file payloads while listing
		});
		const files: DataFileDto[] = [];
		let truncated = scan.truncated;
		for (const entry of scan.entries) {
			if (entry.type !== "file") continue;
			if (hasSkippedSegment(entry.name)) continue;
			const relative = toRelative(entry.name);
			if (relative === null || hasSkippedSegment(relative)) continue;
			const depth = dataRelativeDepth(entry.name, "data");
			if (depth < 0 || depth > DATA_LIST_MAX_DEPTH) continue;
			if (files.length >= maxFiles) {
				truncated = true;
				break;
			}
			files.push({
				path: relative,
				size: entry.size,
				kind: classifyDataFile(relative),
				modifiedAt: entry.mtimeMs === null ? null : new Date(entry.mtimeMs).toISOString(),
				source: "volume",
			});
		}
		files.sort((a, b) => (a.path < b.path ? -1 : a.path > b.path ? 1 : 0));
		return { files, truncated, scanned: scan.entries.length };
	}

	/** Read one file's bytes (capped). Returns null when the path does not exist. */
	async readFile(containerId: string, relativePath: string, maxBytes: number): Promise<Buffer | null> {
		const normalized = normalizeDataRelativePath(relativePath);
		if (normalized === null) throw new Error("invalid data path");
		if (hasSkippedSegment(normalized)) throw new Error("path is not browsable");
		const absolute = dataContainerPath(normalized);
		const stream = await this.deps.engine.archive(containerId, absolute);
		const baseName = normalized.slice(normalized.lastIndexOf("/") + 1);
		const scan = await scanTarStream(stream, {
			maxTotalBytes: maxBytes + 64 * 1024,
			maxCaptureBytes: maxBytes,
			onEntry: (entry) =>
				entry.type === "file" && entry.name.replace(/^\.\//, "") === baseName ? "capture" : "skip",
		});
		for (const [name, data] of scan.captured) {
			if (name.replace(/^\.\//, "") === baseName) return data;
		}
		return null;
	}

	/** stat one path without reading it (used to size-limit content responses). */
	async stat(containerId: string, relativePath: string): Promise<EngineArchiveStat | null> {
		const normalized = normalizeDataRelativePath(relativePath);
		if (normalized === null) return null;
		const stream = await this.deps.engine.archive(containerId, dataContainerPath(normalized));
		const scan = await scanTarStream(stream, { maxTotalBytes: 128 * 1024, onEntry: () => "skip" });
		const entry = scan.entries[0];
		if (entry === undefined) return null;
		return {
			name: entry.name,
			size: entry.size,
			mode: entry.mode,
			mtime: entry.mtimeMs === null ? "" : new Date(entry.mtimeMs).toISOString(),
		};
	}
}

function toRelative(entryName: string): string | null {
	const normalized = entryName.replace(/^\.\//, "").replace(/\/$/, "");
	const prefix = "data";
	if (normalized === prefix) return null;
	const relative = normalized.startsWith(`${prefix}/`) ? normalized.slice(prefix.length + 1) : normalized;
	return relative === "" ? null : relative;
}

export function isMissingArchivePath(error: unknown): boolean {
	return error instanceof DockerApiError && error.notFound;
}

export type { TarEntryHeader };
