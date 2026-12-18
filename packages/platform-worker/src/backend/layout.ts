// Full-stack backend convention (taskbook §2) — pure decisions, no IO.
//
//   backend/                      zero-dependency Node service (may declare dependencies)
//     package.json                optional {"scripts":{"start":"node server.js","build":"..."}}
//     server.js                   fallback entry when scripts.start is not declared
//
// The service must listen on PORT (the platform allocates the port and records it as
// nb_previews.api_port / nb_releases.runtime_port) and answer GET /health/live with 2xx; a backend
// that also answers GET / with <500 is accepted when /health/live does not exist (taskbook §2).

export const BACKEND_DIR_NAME = "backend";
export const BACKEND_SERVER_FILE = "server.js";
/** Literal taskbook fallback: no scripts.start declared, but backend/server.js exists. */
export const DEFAULT_BACKEND_START_COMMAND = "node server.js";
/** Frozen compiled-backend entry convention (40-fullstack-template §3.4): tsc outDir dist, entry server.ts. */
export const DEFAULT_COMPILED_START_COMMAND = "node dist/server.js";
export const HEALTH_LIVE_PATH = "/health/live";
export const HEALTH_FALLBACK_PATH = "/";

export interface BackendPackageJson {
	/** scripts.start (trimmed), null when absent or empty */
	startScript: string | null;
	/** scripts.build (trimmed), null when absent or empty */
	buildScript: string | null;
	/** number of declared runtime dependencies (drives `npm install --omit=dev` at publish time) */
	dependencyCount: number;
}

/** argv form of a start command; `display` keeps the original text for logs and manifest.json. */
export interface StartCommand {
	command: string;
	args: string[];
	display: string;
}

/** Shell operators we refuse to tokenize ourselves; those scripts run through `sh -c`. */
const SHELL_META = /[|&;<>$`()\n]/;

/**
 * Parse backend/package.json facts. Invalid JSON returns null so callers fall back to the
 * server.js convention instead of failing the whole publish/preview.
 */
export function parseBackendPackageJson(text: string): BackendPackageJson | null {
	let parsed: { scripts?: { start?: unknown; build?: unknown }; dependencies?: unknown };
	try {
		parsed = JSON.parse(text) as typeof parsed;
	} catch {
		return null;
	}
	const script = (value: unknown): string | null =>
		typeof value === "string" && value.trim() !== "" ? value.trim() : null;
	const dependencies = parsed.dependencies;
	return {
		startScript: script(parsed.scripts?.start),
		buildScript: script(parsed.scripts?.build),
		dependencyCount: dependencies !== null && typeof dependencies === "object" ? Object.keys(dependencies).length : 0,
	};
}

/**
 * Resolve the backend start script: declared scripts.start wins, otherwise the literal
 * `node server.js` fallback when backend/server.js exists, otherwise the backend is not runnable
 * (a package.json without scripts.start and without server.js cannot be hosted).
 */
export function resolveBackendStartScript(input: { startScript: string | null; hasServerJs: boolean }): string | null {
	const declared = input.startScript?.trim() ?? "";
	if (declared !== "") return declared;
	return input.hasServerJs ? DEFAULT_BACKEND_START_COMMAND : null;
}

/** Whitespace tokenizer with quote/backslash handling; null = unbalanced quote (caller uses `sh -c`). */
function tokenize(text: string): string[] | null {
	const tokens: string[] = [];
	let current = "";
	let quote: '"' | "'" | null = null;
	let started = false;
	for (let index = 0; index < text.length; index++) {
		const char = text[index] ?? "";
		if (quote !== null) {
			if (char === quote) {
				quote = null;
				continue;
			}
			current += char;
			started = true;
			continue;
		}
		if (char === '"' || char === "'") {
			quote = char;
			started = true;
			continue;
		}
		if (char === "\\") {
			const next = text[index + 1];
			if (next !== undefined) {
				current += next;
				index++;
				started = true;
			}
			continue;
		}
		if (char === " " || char === "\t") {
			if (started) {
				tokens.push(current);
				current = "";
				started = false;
			}
			continue;
		}
		current += char;
		started = true;
	}
	if (quote !== null) return null;
	if (started) tokens.push(current);
	return tokens.length > 0 ? tokens : null;
}

/**
 * Turn a start script into argv. Plain commands ("node server.js") spawn directly; scripts using
 * shell operators (or unparsable quoting) run through `sh -c` so legit scripts keep working.
 * Returns null for an empty script.
 */
export function parseStartCommand(script: string): StartCommand | null {
	const display = script.trim();
	if (display === "") return null;
	const tokens = SHELL_META.test(display) ? null : tokenize(display);
	if (tokens === null) return { command: "sh", args: ["-c", display], display };
	const command = tokens[0] ?? "";
	if (command === "") return null;
	return { command, args: tokens.slice(1), display };
}

/**
 * Entry file (relative to the backend dir) of a start command: the last non-flag javascript
 * argument of `node <file>` style commands, else the server.js convention.
 */
export function resolveServerEntryFile(startCommand: StartCommand): string {
	const files = startCommand.args.filter((arg) => !arg.startsWith("-"));
	const candidate = files[files.length - 1];
	if (candidate === undefined) return BACKEND_SERVER_FILE;
	if (candidate.includes("..") || candidate.startsWith("/")) return BACKEND_SERVER_FILE;
	if (!/\.(c|m)?js$/.test(candidate)) return BACKEND_SERVER_FILE;
	return candidate.replace(/^\.\//, "");
}

/**
 * Production start command of a COMPILED TypeScript backend (40-fullstack-template §3.4): the
 * workspace start script runs through tsx (a devDependency that never ships in the artifact), so
 * the manifest records the tsc output instead. Entry derivation: the first .ts argument of
 * scripts.start ("tsx src/server.ts", "tsx watch src/server.ts") maps src/X.ts → dist/X.js;
 * anything unparsable falls back to the frozen `node dist/server.js` convention.
 */
export function deriveCompiledStartCommand(startScript: string | null): string {
	const parsed = startScript === null ? null : parseStartCommand(startScript);
	if (parsed !== null && parsed.command === "node") return parsed.display;
	const files = parsed?.args.filter((arg) => !arg.startsWith("-")) ?? [];
	const tsEntry = files.find((arg) => arg.endsWith(".ts"));
	if (tsEntry !== undefined) {
		const relative = tsEntry
			.replace(/^\.\//, "")
			.replace(/^src\//, "")
			.slice(0, -".ts".length);
		if (relative !== "" && !relative.includes("..") && !relative.startsWith("/")) {
			return `node dist/${relative}.js`;
		}
	}
	return DEFAULT_COMPILED_START_COMMAND;
}
