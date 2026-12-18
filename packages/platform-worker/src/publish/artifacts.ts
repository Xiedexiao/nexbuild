// Release artifact access shared by the publish pipeline, the runtime supervisor wiring and tests:
// reading manifest.json and resolving the runtime working directory / start command from it.
// Older artifacts without a manifest or with the v1 static shape degrade to the frozen conventions
// ("server" sub-dir, `node server.js`).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { DEFAULT_BACKEND_START_COMMAND, parseStartCommand, type StartCommand } from "../backend/layout.ts";
import { type ReleaseManifest, releaseManifestPath, releaseServerDir, releaseStaticDir } from "./layout.ts";

export async function readReleaseManifest(artifactDir: string): Promise<ReleaseManifest | null> {
	try {
		const raw = await readFile(releaseManifestPath(artifactDir), "utf8");
		const parsed = JSON.parse(raw) as Partial<ReleaseManifest>;
		if (parsed.kind !== "static" && parsed.kind !== "node") return null;
		return {
			kind: parsed.kind,
			entry: typeof parsed.entry === "string" ? parsed.entry : "index.html",
			createdAt: typeof parsed.createdAt === "string" ? parsed.createdAt : new Date(0).toISOString(),
			sourceDigest: typeof parsed.sourceDigest === "string" ? parsed.sourceDigest : "",
			...(typeof parsed.staticDir === "string" ? { staticDir: parsed.staticDir } : {}),
			...(typeof parsed.serverDir === "string" ? { serverDir: parsed.serverDir } : {}),
			...(typeof parsed.startCommand === "string" ? { startCommand: parsed.startCommand } : {}),
		};
	} catch {
		return null;
	}
}

/** Working directory of the runtime process: the artifact's server dir (manifest override, else "server"). */
export function resolveReleaseServerDir(artifactDir: string, manifest: ReleaseManifest | null): string {
	const name = manifest?.serverDir;
	return name === undefined || name === "" ? releaseServerDir(artifactDir) : join(artifactDir, name);
}

/** Served frontend directory of a node artifact (manifest override, else "static"). */
export function resolveReleaseStaticDir(artifactDir: string, manifest: ReleaseManifest | null): string {
	const name = manifest?.staticDir;
	return name === undefined || name === "" ? releaseStaticDir(artifactDir) : join(artifactDir, name);
}

/** Start command recorded in the manifest, defaulting to the frozen `node server.js` convention. */
export function resolveReleaseStartCommand(manifest: ReleaseManifest | null): StartCommand {
	const script = manifest?.startCommand?.trim() ?? "";
	return (
		parseStartCommand(script === "" ? DEFAULT_BACKEND_START_COMMAND : script) ?? {
			command: "node",
			args: ["server.js"],
			display: DEFAULT_BACKEND_START_COMMAND,
		}
	);
}
