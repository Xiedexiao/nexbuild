// IO wrapper around the pure backend convention (backend/layout.ts): is backend/ present and
// runnable, and what is its resolved start command. Shared by the preview host (spawn the dev
// backend) and the publish pipeline (build + copy backend/ into the release server dir).
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { existsPath } from "../lib/workspace.ts";
import {
	BACKEND_DIR_NAME,
	BACKEND_SERVER_FILE,
	type BackendPackageJson,
	parseBackendPackageJson,
	parseStartCommand,
	resolveBackendStartScript,
	resolveServerEntryFile,
	type StartCommand,
} from "./layout.ts";

export interface BackendLayout {
	/** absolute backend directory inside the workspace */
	dir: string;
	/** resolved start script text, e.g. "node server.js" */
	startScript: string;
	/** argv form of startScript */
	startCommand: StartCommand;
	/** entry file relative to the backend dir (informational; the manifest derives it too) */
	entryFile: string;
	packageJson: BackendPackageJson | null;
}

/**
 * Detect a runnable backend in a workspace. Returns null when there is no backend/ at all, or when
 * backend/package.json exists without scripts.start and without server.js (nothing to run — the
 * workspace is then published as a static site, matching the v1 behaviour).
 */
export async function detectBackend(wsDir: string): Promise<BackendLayout | null> {
	const dir = join(wsDir, BACKEND_DIR_NAME);
	const packageJsonPath = join(dir, "package.json");
	const hasPackageJson = await existsPath(packageJsonPath);
	const hasServerJs = await existsPath(join(dir, BACKEND_SERVER_FILE));
	if (!hasPackageJson && !hasServerJs) return null;
	let packageJson: BackendPackageJson | null = null;
	if (hasPackageJson) {
		try {
			packageJson = parseBackendPackageJson(await readFile(packageJsonPath, "utf8"));
		} catch {
			packageJson = null;
		}
	}
	const startScript = resolveBackendStartScript({
		startScript: packageJson?.startScript ?? null,
		hasServerJs,
	});
	if (startScript === null) return null;
	const startCommand = parseStartCommand(startScript);
	if (startCommand === null) return null;
	return { dir, startScript, startCommand, entryFile: resolveServerEntryFile(startCommand), packageJson };
}
