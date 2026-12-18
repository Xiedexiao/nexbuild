// Minimal structured logging for the worker process. stdout JSON-ish lines are easy to scrape
// from docker logs; no external dependency.
export interface Logger {
	info(message: string, meta?: unknown): void;
	warn(message: string, meta?: unknown): void;
	error(message: string, meta?: unknown): void;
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

export function createLogger(scope: string): Logger {
	return {
		info: (message, meta) => emit("info", scope, message, meta),
		warn: (message, meta) => emit("warn", scope, message, meta),
		error: (message, meta) => emit("error", scope, message, meta),
	};
}
