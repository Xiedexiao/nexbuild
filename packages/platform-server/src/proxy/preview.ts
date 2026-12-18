// /preview/:previewId/* reverse proxy to the worker's vite/node dev server (§7.4) and
// /preview/:previewId/api/* to the full-stack backend (F1/F2 full-stack previews).
// Hand-rolled node:http pipe (lib/proxy.ts): the ORIGINAL request path is forwarded verbatim
// because the worker serves the app under /preview/{id}/ (vite base) — integration-tested
// 2026-09-15. For /api/* only the /preview/{id} prefix is stripped, so the generated backend
// receives /api/... exactly as it does behind /apps/{slug}/api/... (§2 path convention).
// HTTP routes answer with the error envelope before hijacking; WS upgrades are handled on the raw
// server ('upgrade' event) with bidirectional socket piping.
// Security §10: the unguessable preview id is the capability token. The sandbox iframe is opaque
// (no allow-same-origin), so generated code can never reach PLATFORM credentials: the browser
// attaches no cookies to opaque-origin fetches, and document.cookie/localStorage are shadowed by
// the injected shim. An Authorization header arriving at this lane was therefore sent explicitly
// by the app's own code (its own login token for /api/auth/*) — preserveCredentials forwards it so
// the generated app keeps its login state; cookie/proxy-authorization stay stripped upstream
// (defense in depth against a future sandbox change), and the backend's Set-Cookie is dropped so
// a generated app can never plant a cookie in the platform's domain. In exchange the app's
// fetches arrive with `Origin: null` and the lane answers no-credentials CORS itself (safe:
// platform cookies never ride along, so `*` cannot become a credentialed cross-origin read).
import type { PreviewRow } from "@nexbuild/platform-shared/schema";
import type { FastifyInstance, FastifyReply, FastifyRequest } from "fastify";
import type { AppDeps } from "../deps.ts";
import { ApiError } from "../lib/errors.ts";
import { isUuid } from "../lib/ids.ts";
import { attachUpgradeProxy, type ProxyRequestOptions, proxyHttpRequest, type UpstreamTarget } from "../lib/proxy.ts";
import { relativizePreviewBody } from "./preview-relative.ts";

const PROXY_METHODS = ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"] as const;
/** Backend routes of a full-stack preview live under /api/* (§2). */
const API_PREFIX = "api";

/**
 * CORS for the opaque-origin iframe: the sandboxed app's fetches arrive with `Origin: null`, and
 * since request credentials are stripped a wildcard (no-credentials) policy is the correct one.
 * Preflights are answered app-wide by the @fastify/cors plugin (its onRequest hook runs before
 * route handlers), configured in app.ts with the full method list this lane proxies; the lane
 * itself owns the actual-response headers and drops upstream Set-Cookie.
 */
const CORS_RESPONSE_HEADERS: Record<string, string> = {
	"access-control-allow-origin": "*",
	"access-control-expose-headers": "content-type, content-length, etag, last-modified, location, x-request-id",
};
const STRIPPED_RESPONSE_HEADERS: ReadonlySet<string> = new Set(["set-cookie"]);

/**
 * In-memory localStorage/sessionStorage shim injected into preview HTML. The sandbox iframe has no
 * allow-same-origin (generated code must never reach the platform origin's storage), where storage
 * accessors throw SecurityError; this shadows them with per-frame ephemeral stores so apps that
 * persist UI state or login tokens keep working inside the preview.
 */
const STORAGE_SHIM_SCRIPT =
	"<script>(function(){function m(){var s=Object.create(null);return{getItem:function(k){return k in s?s[k]:null;}," +
	"setItem:function(k,v){s[k]=String(v);},removeItem:function(k){delete s[k];},clear:function(){s=Object.create(null);}," +
	"key:function(i){return Object.keys(s)[i]||null;},get length(){return Object.keys(s).length;}};}" +
	"function blocked(n){try{void window[n].length;return false;}catch(e){return true;}}" +
	'if(blocked("localStorage"))Object.defineProperty(window,"localStorage",{value:m(),configurable:true});' +
	'if(blocked("sessionStorage"))Object.defineProperty(window,"sessionStorage",{value:m(),configurable:true});' +
	// Cookie shadow: axios's XSRF check reads document.cookie on every dispatch (isURLSameOrigin is
	// always true behind this proxy → cookies.read → document.cookie). In the opaque sandbox that
	// read throws SecurityError, so every request crashes before it is sent. Probe first: only take
	// over when access throws (normal iframes keep the browser-native behavior). The shadow is a
	// per-frame in-memory map — an opaque document has nothing to persist to, cookie attributes are
	// ignored, an empty jar reads back as "" instead of throwing.
	"var jar=Object.create(null);" +
	"try{void document.cookie;}catch(e){/* axios XSRF 检查会读 document.cookie，opaque sandbox（无 allow-same-origin）下抛 SecurityError，所有请求发出前即崩；仅在抛错时以内存影子接管，opaque 文档无持久化意义，属性忽略，空时返回空串 */" +
	'Object.defineProperty(document,"cookie",{get:function(){var o=[];for(var k in jar)o.push(k+"="+jar[k]);return o.join("; ");},' +
	'set:function(v){var p=String(v).split(";"),i=p[0].indexOf("=");if(i>0)jar[p[0].slice(0,i).trim()]=p[0].slice(i+1).trim();},configurable:true});}' +
	// Diagnostics: an opaque sandbox frame cannot be inspected from the parent, but postMessage
	// crosses the boundary — report script errors and load state for supportability.
	'function tell(o){try{parent.postMessage(Object.assign({__nbPreview:1},o),"*");}catch(e){}}' +
	'window.addEventListener("error",function(e){tell({t:"error",m:String(e.message),u:String(e.filename||"")+":"+(e.lineno||0)+":"+(e.colno||0),s:String(e.error&&e.error.stack||"")});});' +
	// element-level failures (script/link fetch) do not reach window.onerror: capture on document
	'document.addEventListener("error",function(e){var el=e.target||{};tell({t:"elerr",m:String(el.src||el.href||"unknown").slice(-120)});},true);' +
	'window.addEventListener("unhandledrejection",function(e){var r=e.reason;tell({t:"reject",m:String(r&&r.message||r),s:String(r&&r.stack||"")});});' +
	// App API failures: an app that catches fetch errors never surfaces anything. Report >=400
	// responses (status only — the body stream stays untouched for the app) and network rejections.
	'var of=window.fetch;if(typeof of==="function"){window.fetch=function(i,n){var u=typeof i==="string"?i:(i&&i.url)||"request";var m=(n&&n.method)||(i&&i.method)||"GET";return of.apply(this,arguments).then(function(r){if(r&&r.status>=400)tell({t:"http",m:m+" "+String(u).slice(-120)+" -> "+r.status});return r;},function(e){tell({t:"http",m:m+" "+String(u).slice(-120)+" 网络失败: "+String(e&&e.message||e)});throw e;});};}' +
	// Capability attempts: the opaque sandbox (and any non-HTTPS platform origin) blocks microphone/
	// camera/geolocation, which apps usually surface as a misleading "permission denied". Report the
	// attempt so the parent can explain the real restriction; the native call still runs unchanged.
	'function cap(c){tell({t:"cap",m:c});}' +
	'function wrap(o,k,c){try{var f=o&&o[k];if(typeof f!=="function")return;o[k]=function(){cap(c);return f.apply(this,arguments);};}catch(e){}}' +
	'["SpeechRecognition","webkitSpeechRecognition"].forEach(function(n){var C=window[n];if(C&&C.prototype)wrap(C.prototype,"start","microphone");});' +
	'try{var md=navigator.mediaDevices,gum=md&&md.getUserMedia;if(typeof gum==="function")md.getUserMedia=function(c){cap(c&&c.video?"camera":"microphone");return gum.apply(md,arguments);};}catch(e){}' +
	'try{var geo=navigator.geolocation;if(geo){wrap(geo,"getCurrentPosition","geolocation");wrap(geo,"watchPosition","geolocation");}}catch(e){}' +
	// delayed snapshots: modules execute after the load event, so sample the mount result later
	'function snap(tag){var r=document.getElementById("root");' +
	'tell({t:tag,n:(document.body.innerText||"").length,c:r?r.children.length:-1});}' +
	'window.addEventListener("load",function(){snap("load");setTimeout(function(){snap("t3");},3000);setTimeout(function(){snap("t8");},8000);});})();</script>';

function injectStorageShim(html: string): string {
	if (!/<head[^>]*>/i.test(html)) return `${STORAGE_SHIM_SCRIPT}${html}`;
	return html.replace(/<head[^>]*>/i, (head) => `${head}${STORAGE_SHIM_SCRIPT}`);
}

const PREVIEW_PROXY_OPTIONS: ProxyRequestOptions = {
	// Forward the app's own Authorization (its login token) to the generated backend; cookie/
	// proxy-authorization still never leave the lane (see ALWAYS_STRIPPED_REQUEST_HEADERS).
	preserveCredentials: true,
	responseHeaders: CORS_RESPONSE_HEADERS,
	stripResponseHeaders: STRIPPED_RESPONSE_HEADERS,
	bodyTransform: (body) => Buffer.from(injectStorageShim(body.toString("utf8")), "utf8"),
};

/**
 * Front-end lane options: the storage shim (any document in the opaque sandbox iframe) PLUS
 * prefix-independent URLs — vite emits every URL it generates as "base + path" (base =
 * /preview/{id}/), which resolves outside an external reverse-proxy prefix and 404s. See
 * preview-relative.ts for the rewrite rules; at the origin root every rewrite is an equivalent
 * transformation, so this changes nothing for existing deployments.
 */
function frontendProxyOptions(previewId: string): ProxyRequestOptions {
	const mountBase = `/preview/${previewId}/`;
	return {
		...PREVIEW_PROXY_OPTIONS,
		bodyTransform: (body, context) => {
			const text = relativizePreviewBody(body.toString("utf8"), {
				mountBase,
				requestPath: context.requestPath,
				contentType: context.contentType,
			});
			return Buffer.from(context.contentType.includes("text/html") ? injectStorageShim(text) : text, "utf8");
		},
	};
}

function readyTarget(deps: AppDeps, preview: PreviewRow, port: number | null, what: string): UpstreamTarget {
	if (preview.state !== "ready" || port === null) {
		throw new ApiError(
			409,
			"CONFLICT",
			`preview ${what} is ${preview.state}${preview.error !== null ? `: ${preview.error}` : ""}`,
			undefined,
			true,
		);
	}
	const host = preview.workerHost.length > 0 ? preview.workerHost : deps.config.workerHost;
	return { host, port };
}

/** Resolve a preview to its worker upstream; throws envelope errors for HTTP routes. */
async function loadPreview(deps: AppDeps, previewId: string): Promise<PreviewRow> {
	if (!isUuid(previewId)) {
		throw ApiError.notFound("preview not found");
	}
	const found = await deps.repos.previews.findWithProject(previewId);
	if (found === undefined) {
		throw ApiError.notFound("preview not found");
	}
	return found.preview;
}

async function resolvePreviewTarget(deps: AppDeps, previewId: string): Promise<UpstreamTarget> {
	const preview = await loadPreview(deps, previewId);
	return readyTarget(deps, preview, preview.webPort, "front-end");
}

async function resolvePreviewApiTarget(deps: AppDeps, previewId: string): Promise<UpstreamTarget> {
	const preview = await loadPreview(deps, previewId);
	const port = preview.apiPort;
	if (port === null) {
		throw new ApiError(
			409,
			"CONFLICT",
			`preview has no backend running (state=${preview.state}); the workspace has no backend/ directory`,
			undefined,
			true,
		);
	}
	return readyTarget(deps, preview, port, "back-end");
}

/** Strip the /preview/{id} mount prefix, keeping /api/... and the query string intact. */
export function stripPreviewPrefix(rawUrl: string, previewId: string): string {
	const prefix = `/preview/${previewId}`;
	const rest = rawUrl.startsWith(prefix) ? rawUrl.slice(prefix.length) : rawUrl;
	return rest.startsWith("/") ? rest : `/${rest}`;
}

/** Body captured by the scoped buffer parser; null keeps the raw-stream pipe path. */
function rawBodyOf(request: FastifyRequest): Buffer | null {
	return Buffer.isBuffer(request.body) && request.body.length > 0 ? request.body : null;
}

export function registerPreviewProxy(server: FastifyInstance, deps: AppDeps): void {
	// Encapsulated scope with RAW body parsers (mirrors appsRoutes): Fastify would otherwise
	// consume JSON bodies before the handler runs, and piping the drained raw stream would
	// forward zero bytes — a generated express backend then waits forever on a Content-Length
	// promise (POST /preview/{id}/api/* hang, integration find 2026-09-16).
	void server.register(async (scope) => {
		scope.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
			done(null, body);
		});
		scope.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => {
			done(null, body);
		});

		const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
			const { previewId } = request.params as { previewId: string };
			const target = await resolvePreviewTarget(deps, previewId);
			const body = rawBodyOf(request);
			reply.hijack();
			proxyHttpRequest(
				request.raw,
				reply.raw,
				target,
				request.raw.url ?? "/",
				(error) => {
					request.log.warn({ err: error, previewId }, "preview upstream error");
				},
				body,
				frontendProxyOptions(previewId),
			);
		};

		const apiHandler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
			const { previewId } = request.params as { previewId: string };
			const target = await resolvePreviewApiTarget(deps, previewId);
			const body = rawBodyOf(request);
			reply.hijack();
			proxyHttpRequest(
				request.raw,
				reply.raw,
				target,
				stripPreviewPrefix(request.raw.url ?? "/", previewId),
				(error) => {
					request.log.warn({ err: error, previewId }, "preview api upstream error");
				},
				body,
				PREVIEW_PROXY_OPTIONS,
			);
		};

		scope.route({ method: [...PROXY_METHODS], url: "/preview/:previewId", handler });
		// Static segment first: find-my-way prefers /api over the wildcard route.
		scope.route({ method: [...PROXY_METHODS], url: `/preview/:previewId/${API_PREFIX}`, handler: apiHandler });
		scope.route({ method: [...PROXY_METHODS], url: `/preview/:previewId/${API_PREFIX}/*`, handler: apiHandler });
		scope.route({ method: [...PROXY_METHODS], url: "/preview/:previewId/*", handler });
	});

	const dispose = attachUpgradeProxy(server.server, async (pathname) => {
		if (!pathname.startsWith("/preview/")) return null;
		const previewId = pathname.split("/")[2] ?? "";
		const isApi = pathname.split("/")[3] === API_PREFIX;
		try {
			return {
				target: isApi
					? await resolvePreviewApiTarget(deps, previewId)
					: await resolvePreviewTarget(deps, previewId),
			};
		} catch {
			return null;
		}
	});
	server.addHook("onClose", () => {
		dispose();
	});
}
