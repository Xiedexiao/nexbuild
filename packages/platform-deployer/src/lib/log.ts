// Minimal structured logging for the deployer process (same line shape as platform-worker so
// `docker logs nexbuild-deployer-1` stays greppable). No external dependency.
export interface Logger {
	info(message: string, meta?: unknown): void;
	warn(message: string, meta?: unknown): void;
	error(message: string, meta?: unknown): void;
	/**
	 * Expected, repeating diagnostics (e.g. "this instance is not the reconcile leader"). Optional so
	 * the object-literal loggers used by tests and fakes keep satisfying Logger; call sites use
	 * `log.debug?.(…)`.
	 */
	debug?(message: string, meta?: unknown): void;
}

function emit(level: string, scope: string, message: string, meta?: unknown): void {
	const time = new Date().toISOString();
	if (meta === undefined) {
		console.log(`${time} [${level}] ${scope}: ${message}`);
		return;
	}
	let rendered: string;
	try {
		rendered = JSON.stringify(meta);
	} catch {
		rendered = String(meta);
	}
	console.log(`${time} [${level}] ${scope}: ${message} ${rendered}`);
}

/** LOG_LEVEL=debug (the variable platform-server already uses for its pino level) enables debug lines. */
function debugEnabled(env: NodeJS.ProcessEnv = process.env): boolean {
	return (env.LOG_LEVEL ?? "").trim().toLowerCase() === "debug";
}

export function createLogger(scope: string): Logger {
	// resolved once at startup: the level is a deployment decision, not something that changes at runtime
	const debug = debugEnabled()
		? (message: string, meta?: unknown): void => emit("debug", scope, message, meta)
		: (): void => {};
	return {
		info: (message, meta) => emit("info", scope, message, meta),
		warn: (message, meta) => emit("warn", scope, message, meta),
		error: (message, meta) => emit("error", scope, message, meta),
		debug,
	};
}
