// Pure publish-pipeline decisions (ws3 spec §4 + taskbook §2): workspace build layout, artifact
// directory pick, manifest shape (static and node), release artifact paths, and build-log tailing.
// Unit-tested without IO.
import { join } from "node:path";
import { RELEASE_MANIFEST_FILE, RELEASE_SERVER_SUBDIR, RELEASE_STATIC_SUBDIR } from "@nexbuild/platform-shared";
import { DEFAULT_BACKEND_START_COMMAND, parseStartCommand, resolveServerEntryFile } from "../backend/layout.ts";

export type ReleaseArtifactKind = "static" | "node";

export interface ReleaseManifest {
	kind: ReleaseArtifactKind;
	/** static: "index.html"; node: "server/<entry>" relative to the artifact dir */
	entry: string;
	createdAt: string;
	sourceDigest: string;
	/** node artifacts: sub-directory holding the served frontend (frozen name "static") */
	staticDir?: string;
	/** node artifacts: sub-directory holding the backend (frozen name "server") */
	serverDir?: string;
	/** node artifacts: original start command text, run with cwd = serverDir */
	startCommand?: string;
}

/** v1 static manifest (frozen shape: kind/entry/createdAt/sourceDigest only). */
export function buildReleaseManifest(input: { sourceDigest: string; createdAt: Date | string }): ReleaseManifest {
	const createdAt = typeof input.createdAt === "string" ? input.createdAt : input.createdAt.toISOString();
	return { kind: "static", entry: "index.html", createdAt, sourceDigest: input.sourceDigest };
}

/**
 * Node artifact manifest (taskbook §2 frozen shape):
 * {kind:"node", staticDir:"static", serverDir:"server", entry:"server/server.js",
 *  startCommand:"node server.js", sourceDigest, createdAt}.
 * `entry` is derived from the start command's script file so "node dist/main.js" records
 * "server/dist/main.js"; unresolvable commands fall back to the server.js convention.
 */
export function buildNodeReleaseManifest(input: {
	sourceDigest: string;
	createdAt: Date | string;
	startCommand: string;
}): ReleaseManifest {
	const createdAt = typeof input.createdAt === "string" ? input.createdAt : input.createdAt.toISOString();
	const startCommand = input.startCommand.trim() === "" ? DEFAULT_BACKEND_START_COMMAND : input.startCommand.trim();
	const parsed = parseStartCommand(startCommand);
	const entryFile = parsed === null ? "server.js" : resolveServerEntryFile(parsed);
	return {
		kind: "node",
		entry: `${RELEASE_SERVER_SUBDIR}/${entryFile}`,
		staticDir: RELEASE_STATIC_SUBDIR,
		serverDir: RELEASE_SERVER_SUBDIR,
		startCommand,
		createdAt,
		sourceDigest: input.sourceDigest,
	};
}

export function renderReleaseManifest(manifest: ReleaseManifest): string {
	return `${JSON.stringify(manifest, null, 2)}\n`;
}

/** {RELEASES_DIR}/{projectId}/{releaseSeq}/ — artifact root holding static/, manifest.json, source.tar.gz. */
export function releaseArtifactDir(releasesDir: string, projectId: string, releaseSeq: number): string {
	return join(releasesDir, projectId, String(releaseSeq));
}

export function releaseStaticDir(artifactDir: string): string {
	return join(artifactDir, RELEASE_STATIC_SUBDIR);
}

/** Node artifacts: the backend directory (working directory of the runtime process). */
export function releaseServerDir(artifactDir: string): string {
	return join(artifactDir, RELEASE_SERVER_SUBDIR);
}

export function releaseManifestPath(artifactDir: string): string {
	return join(artifactDir, RELEASE_MANIFEST_FILE);
}

export interface BuildLayoutFacts {
	frontendPackageJson: boolean;
	rootPackageJson: boolean;
	rootIndexHtml: boolean;
	frontendIndexHtml: boolean;
}

/**
 * Which directory owns the build: frontend/ when the split template is used, workspace root for
 * single-page layouts, null when there is nothing buildable at all.
 */
export function resolveBuildDirName(facts: BuildLayoutFacts): "frontend" | "." | null {
	if (facts.frontendPackageJson) return "frontend";
	if (facts.rootPackageJson) return ".";
	if (facts.frontendIndexHtml) return "frontend";
	if (facts.rootIndexHtml) return ".";
	return null;
}

/** Build output directory inside the build dir: dist preferred, then build (vite/CRA conventions). */
export function pickArtifactDirName(entries: readonly string[]): "dist" | "build" | null {
	const set = new Set(entries);
	if (set.has("dist")) return "dist";
	if (set.has("build")) return "build";
	return null;
}

/** Whether package.json defines a build script. */
export function hasBuildScript(packageJsonText: string): boolean {
	try {
		const parsed = JSON.parse(packageJsonText) as { scripts?: { build?: unknown } };
		return typeof parsed.scripts?.build === "string" && parsed.scripts.build.trim() !== "";
	} catch {
		return false;
	}
}

/** taskbook §9: build_log truncated to 64KB (tail kept) */
export const BUILD_LOG_TAIL_BYTES = 64 * 1024;

/** Byte-safe tail for build logs stored in nb_releases.build_log; never splits a utf8 character. */
export function tailText(text: string, maxBytes = BUILD_LOG_TAIL_BYTES): string {
	const buffer = Buffer.from(text, "utf8");
	if (buffer.byteLength <= maxBytes) return text;
	let start = buffer.byteLength - maxBytes;
	// advance past utf8 continuation bytes (0b10xxxxxx) so the tail starts at a character boundary
	while (start < buffer.byteLength && (buffer[start] & 0xc0) === 0x80) start += 1;
	return buffer.subarray(start).toString("utf8");
}

/**
 * vite base injected into release builds (env VITE_BASE). Relative "./" — no longer the absolute
 * /apps/{slug}/ — so published apps are prefix-agnostic: assets/API resolve relative to the serving
 * document and the SPA uses hash routing (skeleton main.tsx), so the same artifact works under any
 * reverse-proxy prefix without a rebuild. Slug-independent by design; kept as a function so the
 * injection point reads uniformly.
 */
export function releaseBasePath(): string {
	return "./";
}
