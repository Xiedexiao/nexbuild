#!/usr/bin/env node
// NexBuild preview static server — dependency-free Node ESM.
// Spawned by the worker for static-mode previews:
//   node static-server.mjs --dir <workspace> --port <n> --base /preview/{id}/ [--host 0.0.0.0]
// Serves files under --dir at the --base prefix with SPA fallback to index.html, no-store caching,
// and strict path-escape protection. resolveRequestPath is exported for unit tests.
import { createServer } from "node:http";
import { createReadStream, existsSync, statSync } from "node:fs";
import { extname, join, resolve, sep } from "node:path";
import { pathToFileURL } from "node:url";

const MIME_TYPES = {
	".html": "text/html; charset=utf-8",
	".htm": "text/html; charset=utf-8",
	".js": "text/javascript; charset=utf-8",
	".mjs": "text/javascript; charset=utf-8",
	".cjs": "text/javascript; charset=utf-8",
	".css": "text/css; charset=utf-8",
	".json": "application/json; charset=utf-8",
	".map": "application/json; charset=utf-8",
	".svg": "image/svg+xml",
	".png": "image/png",
	".jpg": "image/jpeg",
	".jpeg": "image/jpeg",
	".gif": "image/gif",
	".webp": "image/webp",
	".avif": "image/avif",
	".ico": "image/x-icon",
	".woff": "font/woff",
	".woff2": "font/woff2",
	".ttf": "font/ttf",
	".otf": "font/otf",
	".eot": "application/vnd.ms-fontobject",
	".wasm": "application/wasm",
	".txt": "text/plain; charset=utf-8",
	".md": "text/plain; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".pdf": "application/pdf",
};

function contentTypeFor(filePath) {
	const ext = extname(filePath).toLowerCase();
	return MIME_TYPES[ext] ?? "application/octet-stream";
}

/** Normalize the base prefix to a leading+trailing-slash form ("/" stays "/"). */
export function normalizeBase(basePath) {
	let base = typeof basePath === "string" && basePath !== "" ? basePath : "/";
	if (!base.startsWith("/")) base = `/${base}`;
	if (!base.endsWith("/")) base = `${base}/`;
	return base;
}

/**
 * Pure path resolution: map a request pathname under `base` to a file inside `rootDir`.
 * Returns {kind:"file", filePath} | {kind:"notFound"} (outside base) | {kind:"forbidden"} (escape).
 * Lexical containment check; the caller stats the result and applies directory/SPA fallback.
 */
export function resolveRequestPath(rootDir, basePath, urlPathname) {
	const base = normalizeBase(basePath);
	if (typeof urlPathname !== "string" || !urlPathname.startsWith("/")) {
		return { kind: "notFound" };
	}
	let pathname = urlPathname;
	if (base !== "/" && pathname === base.slice(0, -1)) {
		pathname = base; // "/preview/x" → "/preview/x/"
	}
	if (base !== "/" && !pathname.startsWith(base)) {
		return { kind: "notFound" };
	}
	const rawRel = pathname.slice(base.length);
	let rel;
	try {
		rel = decodeURIComponent(rawRel);
	} catch {
		return { kind: "forbidden" }; // malformed percent-encoding
	}
	if (rel.includes("\0")) return { kind: "forbidden" };
	const root = resolve(rootDir);
	const target = resolve(root, rel);
	if (target !== root && !target.startsWith(root + sep)) {
		return { kind: "forbidden" };
	}
	return { kind: "file", filePath: target };
}

function send(res, req, filePath) {
	let info;
	try {
		info = statSync(filePath);
	} catch {
		return false;
	}
	if (!info.isFile()) return false;
	res.writeHead(200, {
		"Content-Type": contentTypeFor(filePath),
		"Content-Length": String(info.size),
		"Cache-Control": "no-store",
		"X-Content-Type-Options": "nosniff",
	});
	if (req.method === "HEAD") {
		res.end();
		return true;
	}
	const stream = createReadStream(filePath);
	stream.on("error", () => res.destroy());
	stream.pipe(res);
	return true;
}

export function createStaticServer(options) {
	const rootDir = resolve(options.dir);
	const base = normalizeBase(options.base);
	return createServer((req, res) => {
		if (req.method !== "GET" && req.method !== "HEAD") {
			res.writeHead(405, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
			res.end("method not allowed");
			return;
		}
		let pathname;
		try {
			pathname = new URL(req.url ?? "/", "http://localhost").pathname;
		} catch {
			res.writeHead(400, { "Content-Type": "text/plain; charset=utf-8" });
			res.end("bad request");
			return;
		}
		const resolved = resolveRequestPath(rootDir, base, pathname);
		if (resolved.kind === "forbidden") {
			res.writeHead(403, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
			res.end("forbidden");
			return;
		}
		if (resolved.kind === "notFound") {
			res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
			res.end("not found");
			return;
		}
		let target = resolved.filePath;
		// directory → its index.html
		try {
			if (statSync(target).isDirectory()) target = join(target, "index.html");
		} catch {
			// missing — fall through to SPA fallback
		}
		if (send(res, req, target)) return;
		// SPA fallback: unknown paths serve the app shell
		const fallback = join(rootDir, "index.html");
		if (existsSync(fallback) && send(res, req, fallback)) return;
		res.writeHead(404, { "Content-Type": "text/plain; charset=utf-8", "Cache-Control": "no-store" });
		res.end("not found");
	});
}

function parseArgs(argv) {
	const options = { dir: undefined, port: undefined, base: "/", host: "0.0.0.0" };
	for (let i = 0; i < argv.length; i += 1) {
		const arg = argv[i];
		if (arg === "--dir") options.dir = argv[++i];
		else if (arg === "--port") options.port = Number.parseInt(argv[++i], 10);
		else if (arg === "--base") options.base = argv[++i];
		else if (arg === "--host") options.host = argv[++i];
	}
	return options;
}

function start() {
	const options = parseArgs(process.argv.slice(2));
	if (options.dir === undefined || !Number.isFinite(options.port)) {
		process.stderr.write("usage: static-server.mjs --dir <root> --port <n> [--base /preview/{id}/] [--host 0.0.0.0]\n");
		process.exit(2);
	}
	const server = createStaticServer(options);
	server.on("error", (error) => {
		process.stderr.write(`static-server listen error: ${error.message}\n`);
		process.exit(1);
	});
	server.listen(options.port, options.host, () => {
		process.stdout.write(`static-server listening on ${options.host}:${options.port} base=${normalizeBase(options.base)} dir=${options.dir}\n`);
	});
	const shutdown = () => {
		server.close(() => process.exit(0));
		setTimeout(() => process.exit(0), 3000).unref();
	};
	process.on("SIGTERM", shutdown);
	process.on("SIGINT", shutdown);
}

// run only when invoked directly (vitest imports this module for the pure helpers)
const invokedPath = process.argv[1];
if (invokedPath !== undefined && import.meta.url === pathToFileURL(resolve(invokedPath)).href) {
	start();
}
