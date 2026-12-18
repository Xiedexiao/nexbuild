// Hand-rolled reverse-proxy primitives (node:http) for the preview lane.
// Why not @fastify/http-proxy: its rewritePrefix is static and cannot keep the ORIGINAL
// request path per route param — the worker's vite/static server is mounted at
// /preview/{id}/ (vite base) and requires the full original path (integration ruling
// 2026-09-15). These helpers pipe raw streams both ways and forward the path verbatim.
import type { IncomingHttpHeaders, IncomingMessage, Server, ServerResponse } from "node:http";
import { request as httpRequest } from "node:http";
import type { Duplex } from "node:stream";

/** Hop-by-hop headers must never be forwarded in either direction (RFC 9110 §7.6.1). */
const HOP_BY_HOP_HEADERS: ReadonlySet<string> = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/** Security baseline §10: default lanes (preview before preserveCredentials) strip all credentials. */
const STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set(["authorization", "cookie", "proxy-authorization"]);

/**
 * Never leave the lane even when preserveCredentials is on. preserveCredentials exists so an
 * Authorization bearer (the caller's own JWT, re-authenticated by the receiving replica) survives
 * the forward; cookie-jar material and proxy-scoped credentials do not belong to that contract.
 * The preview lane depends on this as defense in depth: the sandbox iframe is opaque (no
 * allow-same-origin), so the browser never attaches platform cookies and document.cookie is
 * shadowed by the injected shim — but if a future sandbox change re-grants same-origin, a
 * forwarded cookie header would hand the platform's cookie jar to generated code.
 */
const ALWAYS_STRIPPED_REQUEST_HEADERS: ReadonlySet<string> = new Set(["cookie", "proxy-authorization"]);

export interface UpstreamTarget {
	host: string;
	port: number;
}

export interface ProxyRequestOptions {
	/**
	 * Forward the Authorization header instead of stripping it, while cookie/proxy-authorization
	 * stay stripped (ALWAYS_STRIPPED_REQUEST_HEADERS) — i.e. fine-grained pass-through, not a
	 * blanket credential preserve.
	 *
	 * Security model of the preview lane (§10): the unguessable previewId is the capability token,
	 * and the opaque sandbox iframe cannot reach platform credentials — the browser never attaches
	 * platform cookies to opaque-origin fetches and document.cookie/localStorage are shadowed by the
	 * injected shim. An Authorization header that arrives at this lane was sent explicitly by the
	 * app's own code (its own login token for /api/auth/*), so forwarding it is necessary for the
	 * generated app's login state and leaks nothing. The api-to-api workspace forward is the other
	 * case — the receiving replica authenticates the SAME user with the SAME JWT (signed by the
	 * cluster-wide secret), so dropping the header would turn every forwarded workspace read into a
	 * 401.
	 */
	preserveCredentials?: boolean;
	/** Response headers to add to (overriding) the upstream response; the preview lane uses this for CORS. */
	responseHeaders?: Record<string, string>;
	/** Response headers to drop before forwarding to the downstream client (e.g. set-cookie on the preview lane). */
	stripResponseHeaders?: ReadonlySet<string>;
	/**
	 * Rewrites uncompressed GET text response bodies before they reach the client: the preview lane
	 * injects a storage shim into HTML and makes vite's root-absolute URLs prefix-independent in
	 * html/js/css (see proxy/preview-relative.ts). Everything else — binaries, encoded bodies,
	 * non-GET — keeps streaming. Buffered path: these payloads are small (dev-server documents and
	 * modules) and the rewrite needs the whole body.
	 */
	bodyTransform?: (body: Buffer, context: BodyTransformContext) => Buffer;
}

/** What the transform needs to know about the response it is rewriting. */
export interface BodyTransformContext {
	/** Upstream response content-type (lower-cased, may include a charset). */
	contentType: string;
	/** Original request path + query, e.g. `/preview/{id}/src/main.tsx?t=1`. */
	requestPath: string;
}

/** Content types whose bodies the transform may rewrite (text payloads only). */
const TRANSFORMABLE_CONTENT_TYPES: readonly string[] = ["text/html", "javascript", "text/css"];

function isTransformableContentType(contentType: string): boolean {
	return TRANSFORMABLE_CONTENT_TYPES.some((type) => contentType.includes(type));
}

export function buildUpstreamHeaders(
	original: IncomingHttpHeaders,
	target: UpstreamTarget,
	options: ProxyRequestOptions = {},
): IncomingHttpHeaders {
	const headers: IncomingHttpHeaders = {};
	for (const [name, value] of Object.entries(original)) {
		const lower = name.toLowerCase();
		if (HOP_BY_HOP_HEADERS.has(lower) || lower === "host") continue;
		if (ALWAYS_STRIPPED_REQUEST_HEADERS.has(lower)) continue;
		if (options.preserveCredentials !== true && STRIPPED_REQUEST_HEADERS.has(lower)) continue;
		if (value === undefined) continue;
		headers[name] = value;
	}
	headers.host = `${target.host}:${target.port}`;
	return headers;
}

const NO_STRIPPED_HEADERS: ReadonlySet<string> = new Set();

export function filterUpstreamResponseHeaders(
	headers: IncomingHttpHeaders,
	stripped: ReadonlySet<string> = NO_STRIPPED_HEADERS,
): IncomingHttpHeaders {
	const filtered: IncomingHttpHeaders = {};
	for (const [name, value] of Object.entries(headers)) {
		const lower = name.toLowerCase();
		// transfer-encoding is dropped: the client parser already de-chunked the body and
		// node re-frames it for the downstream connection.
		if (HOP_BY_HOP_HEADERS.has(lower) || stripped.has(lower)) continue;
		if (value === undefined) continue;
		filtered[name] = value;
	}
	return filtered;
}

/**
 * Pipe one HTTP request to the upstream, preserving method, original path (request.url) and
 * body. `rawUrl` is forwarded verbatim (query string included). When Fastify already consumed
 * the request stream (content-type parser), pass the captured bytes as `preReadBody`: they are
 * written with a corrected content-length instead of piping the drained stream (which would
 * silently forward zero bytes and hang a body-awaiting upstream).
 */
export function proxyHttpRequest(
	req: IncomingMessage,
	res: ServerResponse,
	target: UpstreamTarget,
	rawUrl: string,
	onError: (error: Error) => void,
	preReadBody?: Buffer | null,
	options: ProxyRequestOptions = {},
): void {
	const headers = buildUpstreamHeaders(req.headers, target, options);
	if (preReadBody !== undefined && preReadBody !== null) headers["content-length"] = String(preReadBody.length);
	const upstream = httpRequest(
		{
			hostname: target.host,
			port: target.port,
			path: rawUrl,
			method: req.method ?? "GET",
			headers,
		},
		(upstreamResponse) => {
			const contentType = String(upstreamResponse.headers["content-type"] ?? "");
			const transform =
				options.bodyTransform !== undefined &&
				req.method === "GET" &&
				isTransformableContentType(contentType) &&
				upstreamResponse.headers["content-encoding"] === undefined
					? options.bodyTransform
					: undefined;
			if (transform !== undefined) {
				const chunks: Buffer[] = [];
				upstreamResponse.on("data", (chunk: Buffer) => chunks.push(chunk));
				upstreamResponse.on("end", () => {
					const body = transform(Buffer.concat(chunks), { contentType, requestPath: rawUrl });
					const downstream = filterUpstreamResponseHeaders(upstreamResponse.headers, options.stripResponseHeaders);
					delete downstream["content-length"];
					if (options.responseHeaders !== undefined) {
						for (const [name, value] of Object.entries(options.responseHeaders)) downstream[name] = value;
					}
					downstream["content-length"] = String(body.length);
					res.writeHead(upstreamResponse.statusCode ?? 502, downstream as Record<string, string | string[]>);
					res.end(body);
				});
				upstreamResponse.on("error", (error: Error) => {
					onError(error);
					res.destroy();
				});
				return;
			}
			const downstream = filterUpstreamResponseHeaders(upstreamResponse.headers, options.stripResponseHeaders);
			if (options.responseHeaders !== undefined) {
				for (const [name, value] of Object.entries(options.responseHeaders)) downstream[name] = value;
			}
			res.writeHead(upstreamResponse.statusCode ?? 502, downstream as Record<string, string | string[]>);
			upstreamResponse.pipe(res);
			upstreamResponse.on("error", (error: Error) => {
				onError(error);
				res.destroy();
			});
		},
	);
	upstream.on("error", (error: Error) => {
		onError(error);
		if (!res.headersSent) {
			res.writeHead(502, { "content-type": "application/json; charset=utf-8" });
			res.end(
				JSON.stringify({
					error: { code: "UPSTREAM", message: `preview upstream unreachable: ${error.message}`, retryable: true },
				}),
			);
		} else {
			res.destroy();
		}
	});
	req.on("aborted", () => upstream.destroy());
	req.on("error", () => upstream.destroy());
	if (preReadBody !== undefined && preReadBody !== null) upstream.end(preReadBody);
	else req.pipe(upstream);
}

export type UpgradeTargetResolver = (pathname: string) => Promise<{ target: UpstreamTarget } | null>;

/**
 * WebSocket upgrade proxy: listens on the raw http server, resolves /preview/* upgrades to a
 * worker target and pipes both sockets after a successful upstream handshake. Returns the
 * disposer for fastify's onClose.
 */
export function attachUpgradeProxy(server: Server, resolve: UpgradeTargetResolver): () => void {
	const listener = (req: IncomingMessage, socket: Duplex, head: Buffer): void => {
		const pathname = new URL(req.url ?? "/", "http://internal.invalid").pathname;
		void resolve(pathname)
			.then((resolved) => {
				if (resolved === null) {
					socket.write("HTTP/1.1 404 Not Found\r\nconnection: close\r\n\r\n");
					socket.destroy();
					return;
				}
				const { target } = resolved;
				const headers = buildUpstreamHeaders(req.headers, target);
				headers.upgrade = req.headers.upgrade ?? "websocket";
				headers.connection = "Upgrade";
				const upstream = httpRequest({
					hostname: target.host,
					port: target.port,
					path: req.url ?? pathname,
					method: "GET",
					headers,
					agent: false,
				});
				upstream.on("upgrade", (upstreamRes, upstreamSocket, upstreamHead) => {
					const statusLine = `HTTP/1.1 ${upstreamRes.statusCode ?? 101} ${upstreamRes.statusMessage ?? ""}\r\n`;
					const headerLines = Object.entries(filterUpstreamResponseHeaders(upstreamRes.headers))
						.map(([name, value]) => `${name}: ${Array.isArray(value) ? value.join(", ") : value}`)
						.join("\r\n");
					socket.write(`${statusLine}${headerLines}\r\n\r\n`);
					if (upstreamHead !== undefined && upstreamHead.length > 0) socket.write(upstreamHead);
					if (head !== undefined && head.length > 0) upstreamSocket.write(head);
					upstreamSocket.pipe(socket);
					socket.pipe(upstreamSocket);
					const destroyBoth = (): void => {
						socket.destroy();
						upstreamSocket.destroy();
					};
					socket.on("error", destroyBoth);
					socket.on("close", destroyBoth);
					upstreamSocket.on("error", destroyBoth);
					upstreamSocket.on("close", destroyBoth);
				});
				upstream.on("error", () => {
					socket.destroy();
				});
				upstream.on("response", () => {
					// upstream answered without upgrading
					socket.destroy();
				});
				upstream.end();
			})
			.catch(() => {
				socket.destroy();
			});
	};
	server.on("upgrade", listener);
	return () => {
		server.off("upgrade", listener);
	};
}
