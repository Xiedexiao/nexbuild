// /apps/:slug/* — serving of published applications (v3 §3 + B2 visibility gate).
//
// VISIBILITY (B2): an app whose project OR active release is marked public is served anonymously,
// exactly as before. A private app requires a platform-issued capability: `?nb_access=<token>` (a
// browser navigation that cannot carry the bearer token; the token is exchanged for a cookie) or the
// `nb_app_access` cookie from a previous exchange. The token is HMAC-signed {slug, userId, exp}; the
// gate re-checks signature, expiry, slug and that the user still exists, is active and owns the
// project (admins pass). Missing/invalid credentials answer 401 AUTH_REQUIRED — as a small HTML page
// for browser navigations (Accept: text/html) and as the JSON envelope otherwise.
//
// Two serving modes, selected by RUNTIME_MODE:
// - docker (default): when the project has a managed nb_deployments row, EVERY request is
//   reverse-proxied to `http://{containerName}:{APP_RUNTIME_PORT}` on the runtime network. The app
//   runtime image owns static files, the SPA fallback and its own /api/*, so the api must not
//   second-guess paths. Unreachable container -> 503 APP_OFFLINE when the deployment is (supposed to
//   be) down/offline, otherwise 502 UPSTREAM with a readable message.
// - process (explicit fallback) or any project WITHOUT a deployment row: the v1/v2 artifact path —
//   serve `{artifact_path}/static` (exact path, then directory index, then index.html SPA fallback;
//   html no-cache, /assets/* cached 1y immutable) and proxy node-kind backends to the worker host.
import { createReadStream } from "node:fs";
import { readFile, stat } from "node:fs/promises";
import { request as httpRequest } from "node:http";
import path from "node:path";
import { RELEASE_MANIFEST_FILE, RELEASE_STATIC_SUBDIR } from "@nexbuild/platform-shared";
import type { DeploymentRow, ProjectRow, ReleaseRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync, FastifyReply, FastifyRequest } from "fastify";
import type { AppDeps } from "../deps.ts";
import {
	APP_ACCESS_COOKIE,
	APP_ACCESS_TOKEN_TTL_SECONDS,
	appAccessCookieHeader,
	readCookie,
	verifyAppAccessToken,
} from "../lib/app-access-token.ts";
import { ApiError } from "../lib/errors.ts";
import { verifyAccessToken } from "../lib/jwt.ts";
import { parseHttpEndpoint, resolveNodeRoute } from "../lib/nodes.ts";
import { queryString } from "../lib/query.ts";

interface ReleaseManifest {
	entry?: string;
	kind?: string;
	port?: number;
}

const CONTENT_TYPES: Record<string, string> = {
	".html": "text/html; charset=utf-8",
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
	".txt": "text/plain; charset=utf-8",
	".xml": "application/xml; charset=utf-8",
	".wasm": "application/wasm",
	".mp4": "video/mp4",
	".webm": "video/webm",
	".mp3": "audio/mpeg",
	".pdf": "application/pdf",
};

export function contentTypeFor(filePath: string): string {
	return CONTENT_TYPES[path.extname(filePath).toLowerCase()] ?? "application/octet-stream";
}

const HOP_BY_HOP_HEADERS = new Set([
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
]);

/** Upper bound on a proxied app request (both the node-runtime and the container path). */
const PROXY_TIMEOUT_MS = 60_000;

/**
 * Staleness bound of the slug cache, and therefore of a publish/rollback becoming visible on a
 * replica that did not serve the mutation. 2s: a published app's page load issues dozens of asset
 * requests inside it, so one query per app per 2s replaces dozens, while nobody perceives the delay
 * after clicking "发布" or "回滚".
 */
export const APP_SLUG_CACHE_TTL_MS = 2_000;
/** Cap so a scan of random /apps/{slug} URLs cannot grow the map without bound. */
export const APP_SLUG_CACHE_MAX_ENTRIES = 10_000;

interface ActiveReleaseContext {
	release: ReleaseRow;
	manifest: ReleaseManifest | null;
	kind: "static" | "node";
	staticDir: string | null;
	runtimePort: number | null;
}

async function loadProjectBySlug(deps: AppDeps, slug: string): Promise<ProjectRow> {
	const cached = deps.appSlugCache.get(slug);
	if (cached !== undefined) return cached;
	const project = await deps.repos.projects.findBySlug(slug);
	if (project === undefined || project.status === "archived") {
		throw ApiError.notFound("app not found");
	}
	deps.appSlugCache.set(slug, project);
	return project;
}

/**
 * Drop a cached slug. Called by the mutation paths (publish/rollback/offline/archive/delete) so the
 * replica that served the change is immediately consistent; other replicas converge within the cache
 * TTL. Negative lookups are deliberately NOT cached: a stale 404 right after a project is created is
 * far more confusing than one extra query per unknown slug.
 */
export function invalidateAppSlugCache(deps: AppDeps, slug: string): void {
	deps.appSlugCache.delete(slug);
}

async function loadActiveRelease(deps: AppDeps, project: ProjectRow): Promise<ActiveReleaseContext> {
	const release = await deps.repos.releases.findActiveByProjectId(project.id);
	if (release === undefined) {
		throw ApiError.notFound("app has no active release");
	}
	// Defense in depth: artifacts must live inside RELEASES_DIR (paths come from the DB).
	if (release.artifactPath !== null) {
		const releasesRoot = path.resolve(deps.config.releasesDir);
		const artifactRoot = path.resolve(release.artifactPath);
		if (artifactRoot !== releasesRoot && !artifactRoot.startsWith(`${releasesRoot}${path.sep}`)) {
			throw ApiError.notFound("app artifact is missing");
		}
	}
	let manifest: ReleaseManifest | null = null;
	if (release.artifactPath !== null) {
		try {
			const raw = await readFile(path.join(release.artifactPath, RELEASE_MANIFEST_FILE), "utf8");
			manifest = JSON.parse(raw) as ReleaseManifest;
		} catch {
			manifest = null;
		}
	}
	const kindRaw = manifest?.kind ?? release.artifactKind;
	const kind: "static" | "node" = kindRaw === "node" ? "node" : "static";
	const staticDir = release.artifactPath !== null ? path.join(release.artifactPath, RELEASE_STATIC_SUBDIR) : null;
	const runtimePort = release.runtimePort ?? manifest?.port ?? null;
	return { release, manifest, kind, staticDir, runtimePort };
}

async function sendStaticFile(reply: FastifyReply, filePath: string, urlPath: string, head: boolean): Promise<void> {
	const info = await stat(filePath);
	const contentType = contentTypeFor(filePath);
	const isHtml = contentType.startsWith("text/html");
	if (isHtml) {
		reply.header("cache-control", "no-cache");
	} else if (urlPath.startsWith("assets/")) {
		reply.header("cache-control", "public, max-age=31536000, immutable");
	}
	if (info.mtime !== undefined) {
		reply.header("last-modified", info.mtime.toUTCString());
	}
	reply.header("content-type", contentType);
	reply.header("content-length", String(info.size));
	if (head) {
		await reply.code(200).send();
		return;
	}
	await reply.code(200).send(createReadStream(filePath));
}

interface ResolvedStaticFile {
	file: string;
	urlPath: string;
}

/**
 * Resolve a wildcard path to a file inside the release's static dir: exact file -> directory
 * index.html -> SPA fallback index.html for extension-less ("navigational") paths. Returns null
 * when nothing matches (the caller decides between 404 and the node runtime proxy).
 */
async function resolveStaticTarget(staticDir: string, wildcard: string): Promise<ResolvedStaticFile | null> {
	const relative = wildcard.replace(/^\/+/, "");
	let decoded: string;
	try {
		decoded = decodeURIComponent(relative);
	} catch {
		throw ApiError.notFound("invalid path encoding");
	}
	const dirResolved = path.resolve(staticDir);
	const candidate = path.resolve(dirResolved, decoded);
	if (candidate !== dirResolved && !candidate.startsWith(`${dirResolved}${path.sep}`)) {
		throw ApiError.notFound("app file not found");
	}
	const indexFile = path.join(dirResolved, "index.html");

	let target: string | null = null;
	try {
		const info = await stat(candidate);
		if (info.isDirectory()) {
			const nestedIndex = path.join(candidate, "index.html");
			try {
				await stat(nestedIndex);
				target = nestedIndex;
			} catch {
				target = null;
			}
		} else {
			target = candidate;
		}
	} catch {
		target = null;
	}
	if (target !== null) {
		return { file: target, urlPath: path.posix.normalize(decoded.length > 0 ? decoded : "index.html") };
	}

	// SPA fallback only for extension-less navigation paths; asset misses stay unmatched.
	const lastSegment =
		decoded
			.split("/")
			.filter((segment) => segment.length > 0)
			.pop() ?? "";
	const navigational = decoded.length === 0 || !lastSegment.includes(".");
	if (!navigational) return null;
	try {
		await stat(indexFile);
	} catch {
		return null;
	}
	return { file: indexFile, urlPath: "index.html" };
}

async function serveStatic(
	reply: FastifyReply,
	request: FastifyRequest,
	staticDir: string,
	wildcard: string,
): Promise<void> {
	const resolved = await resolveStaticTarget(staticDir, wildcard);
	if (resolved === null) throw ApiError.notFound("app file not found");
	await sendStaticFile(reply, resolved.file, resolved.urlPath, request.method === "HEAD");
}

interface UpstreamTarget {
	host: string;
	port: number;
	/** Path (including query) sent upstream. */
	path: string;
	label: string;
}

/**
 * True when the Authorization header carries a token THIS platform issued (verified against the
 * control-plane secret). Tenant apps authenticate with their own bearer tokens (opaque session
 * ids, their own JWTs) — those verify fails and must reach the app backend untouched; only a
 * platform JWT is stripped so tenant code can never see control-plane credentials.
 */
async function isPlatformAccessToken(secret: string, header: unknown): Promise<boolean> {
	if (typeof header !== "string" || !header.startsWith("Bearer ")) return false;
	const token = header.slice("Bearer ".length).trim();
	if (token.length === 0) return false;
	try {
		await verifyAccessToken(secret, token);
		return true;
	} catch {
		return false;
	}
}

/**
 * Forward the current request to an HTTP upstream. Returns null after the response was relayed, or
 * the transport error WITHOUT touching the reply, so the caller can pick the right status code.
 * A platform-issued bearer JWT is stripped (tenant code must never see control-plane credentials);
 * the app's own Authorization (its login token) is forwarded, as are cookies (the B2 app-access
 * cookie belongs to the app's own path scope).
 */
async function proxyUpstream(
	request: FastifyRequest,
	reply: FastifyReply,
	target: UpstreamTarget,
	jwtSecret: string,
): Promise<Error | null> {
	const headers: Record<string, string | string[]> = {};
	for (const [name, value] of Object.entries(request.headers)) {
		if (value === undefined) continue;
		const lower = name.toLowerCase();
		if (HOP_BY_HOP_HEADERS.has(lower)) continue;
		if (lower === "authorization" || lower === "host") continue;
		headers[name] = value;
	}
	if (!(await isPlatformAccessToken(jwtSecret, request.headers.authorization))) {
		const auth = request.headers.authorization;
		if (typeof auth === "string") headers.authorization = auth;
	}
	headers.host = `${target.host}:${target.port}`;
	const body = Buffer.isBuffer(request.body) ? (request.body as Buffer) : null;

	return new Promise<Error | null>((resolve) => {
		const proxyRequest = httpRequest(
			{
				host: target.host,
				port: target.port,
				path: target.path,
				method: request.method,
				headers,
				timeout: PROXY_TIMEOUT_MS,
			},
			(proxyResponse) => {
				const responseHeaders: Record<string, string | string[]> = {};
				for (const [name, value] of Object.entries(proxyResponse.headers)) {
					if (value === undefined) continue;
					if (HOP_BY_HOP_HEADERS.has(name.toLowerCase())) continue;
					responseHeaders[name] = value;
				}
				void reply
					.code(proxyResponse.statusCode ?? 502)
					.headers(responseHeaders)
					.send(proxyResponse);
				resolve(null);
			},
		);
		proxyRequest.on("error", (error: Error) => {
			request.log.warn({ err: error, target }, `${target.label} proxy error`);
			resolve(error);
		});
		proxyRequest.on("timeout", () => {
			proxyRequest.destroy(new Error(`${target.label} proxy timeout`));
		});
		if (body !== null && body.length > 0) {
			proxyRequest.end(body);
		} else {
			proxyRequest.end();
		}
	});
}

/** Request path + query as sent to the upstream (`/` for the bare app root). */
function upstreamPath(request: FastifyRequest, wildcard: string): string {
	const search = request.url.includes("?") ? `?${request.url.slice(request.url.indexOf("?") + 1)}` : "";
	return `/${wildcard.replace(/^\/+/, "")}${search}`;
}

/**
 * 503 APP_OFFLINE for a deployment that is intentionally (or observably) not serving. The code is
 * not part of the frozen ErrorCode union, so the envelope is written directly and the orchestrator
 * is asked to add APP_OFFLINE to ERROR_CODES (D2 contract request).
 */
function sendAppOffline(reply: FastifyReply, message: string): void {
	void reply.code(503).send({ error: { code: "APP_OFFLINE", message, retryable: true } });
}

/** States in which Docker says the container is definitively not serving. */
const NOT_RUNNING_STATES: ReadonlySet<string> = new Set(["stopped", "missing", "failed"]);

/**
 * Docker-mode serving: proxy everything to the deployment's container. The container name is
 * written by the deployer into nb_deployments; without one there is nothing to reach.
 */
async function serveDeployment(
	deps: AppDeps,
	request: FastifyRequest,
	reply: FastifyReply,
	project: ProjectRow,
	deployment: DeploymentRow,
	wildcard: string,
): Promise<void> {
	if (deployment.desiredState === "deleted") {
		sendAppOffline(reply, `app ${project.slug} has been removed`);
		return;
	}
	if (deployment.desiredState !== "online") {
		sendAppOffline(reply, `app ${project.slug} is offline (desired_state=${deployment.desiredState})`);
		return;
	}
	const host = deployment.containerName;
	if (host === null || host.length === 0) {
		sendAppOffline(reply, `app ${project.slug} has no container yet (the deployer has not reported one)`);
		return;
	}
	// Clustering: the container name only resolves on the owning node's runtime network. When this
	// deployment was placed elsewhere, forward the whole original path to that node's api, which is
	// attached to the right network and serves it locally (see lib/nodes.ts for loop safety).
	const route = await resolveNodeRoute(deps, deployment.nodeId);
	if (route.kind === "unknown") {
		sendAppOffline(
			reply,
			`app ${project.slug} is placed on node ${route.nodeId}, which has no nb_deploy_nodes registration`,
		);
		return;
	}
	if (route.kind === "remote") {
		const endpoint = parseHttpEndpoint(route.apiUrl);
		if (endpoint === null) {
			sendAppOffline(reply, `node ${route.nodeId} published an unusable api_url: ${route.apiUrl}`);
			return;
		}
		const forwardFailure = await proxyUpstream(
			request,
			reply,
			{
				host: endpoint.host,
				port: endpoint.port,
				path: request.raw.url ?? `/apps/${project.slug}`,
				label: `node ${route.nodeId} api`,
			},
			deps.config.jwtSecret,
		);
		if (forwardFailure === null) return;
		throw ApiError.upstream(`node ${route.nodeId} api ${route.apiUrl} is unreachable: ${forwardFailure.message}`, {
			deploymentId: deployment.id,
			nodeId: route.nodeId,
		});
	}
	const failure = await proxyUpstream(
		request,
		reply,
		{
			host,
			port: deps.config.appRuntimePort,
			path: upstreamPath(request, wildcard),
			label: "app container",
		},
		deps.config.jwtSecret,
	);
	if (failure === null) return;
	if (NOT_RUNNING_STATES.has(deployment.observedState)) {
		sendAppOffline(
			reply,
			`app ${project.slug} is not running (observed_state=${deployment.observedState}): ${failure.message}`,
		);
		return;
	}
	throw ApiError.upstream(`app container ${host}:${deps.config.appRuntimePort} is unreachable: ${failure.message}`, {
		deploymentId: deployment.id,
		containerName: host,
	});
}

/** True when the app may be served anonymously (either the project or the active release is public). */
// 快照校验：桌面收回/下架后即使 visibility=public 也不再匿名放行
import { isAppGrantedPublic } from "../lib/app-grants.ts";

export function isAppPublicForAnonymousServing(project: ProjectRow, release: ReleaseRow | undefined): boolean {
	if (project.visibility === "public") return true;
	if (release !== undefined && release.visibility === "public") return true;
	if (project.visibility !== "private") return true; // unknown value: never silently lock an app out
	return false;
}

function wantsHtml(request: FastifyRequest): boolean {
	const accept = request.headers.accept;
	return typeof accept === "string" && accept.includes("text/html");
}

/**
 * 401 for a private app without valid credentials: a readable HTML page for a browser navigation
 * (so the user sees why instead of raw JSON), the frozen error envelope everywhere else.
 */
function sendAppAuthRequired(reply: FastifyReply, slug: string, html: boolean, reason: string): void {
	void reply.header("cache-control", "no-store");
	if (html) {
		void reply
			.code(401)
			.type("text/html; charset=utf-8")
			.send(
				`<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">` +
					`<title>需要登录 · ${slug}</title></head><body style="font-family:system-ui;padding:48px">` +
					`<h1>需要访问权限</h1><p>应用 <code>${slug}</code> 未公开。请从 NexBuild 项目页点击「访问」重新打开。</p>` +
					`<p style="color:#667">${reason}</p></body></html>`,
			);
		return;
	}
	void reply.code(401).send({ error: { code: "AUTH_REQUIRED", message: reason } });
}

/**
 * B2 gate. Returns true when the request may proceed (public app, or a valid capability exchanged
 * for a cookie); false when the 401 response was already sent. `?nb_access=` wins over the cookie so
 * a freshly minted token always refreshes the session.
 */
async function authorizeAppAccess(
	deps: AppDeps,
	request: FastifyRequest,
	reply: FastifyReply,
	project: ProjectRow,
): Promise<boolean> {
	const release = await deps.repos.releases.findActiveByProjectId(project.id);
	if (isAppPublicForAnonymousServing(project, release) && isAppGrantedPublic(project.slug)) {
		return true;
	}

	const query = queryString(request);
	const fromQuery = query.nb_access;
	const fromCookie = readCookie(request.headers.cookie, APP_ACCESS_COOKIE);
	const token = fromQuery !== undefined && fromQuery.length > 0 ? fromQuery : fromCookie;
	if (token === null || token.length === 0) {
		sendAppAuthRequired(
			reply,
			project.slug,
			wantsHtml(request),
			"app is private; a valid nb_access token is required",
		);
		return false;
	}
	const claims = verifyAppAccessToken(deps.config.jwtSecret, token);
	if (claims === null) {
		sendAppAuthRequired(
			reply,
			project.slug,
			wantsHtml(request),
			"app access token is missing, invalid, or expired; reopen the app from NexBuild",
		);
		return false;
	}
	if (claims.slug !== project.slug) {
		sendAppAuthRequired(reply, project.slug, wantsHtml(request), "app access token was issued for a different app");
		return false;
	}
	const user = await deps.repos.users.findById(claims.userId);
	if (user === undefined || user.status !== "active") {
		sendAppAuthRequired(reply, project.slug, wantsHtml(request), "app access token owner no longer has access");
		return false;
	}
	if (user.role !== "admin" && project.ownerId !== user.id) {
		sendAppAuthRequired(reply, project.slug, wantsHtml(request), "app access token owner does not own this app");
		return false;
	}
	// A token arriving in the query string is exchanged for a path-scoped cookie, so follow-up
	// requests (assets, /api/*, SPA navigations) stay authorized without the parameter.
	// cookie Path 恒为 "/"（前缀无关：服务端不知道外部挂载前缀，详见 app-access-token.ts）。
	if (fromQuery !== undefined && fromQuery.length > 0) {
		reply.header(
			"set-cookie",
			appAccessCookieHeader(token, APP_ACCESS_TOKEN_TTL_SECONDS, request.protocol === "https"),
		);
	}
	return true;
}

export function appsRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		// Buffer raw bodies so POST/PUT can be forwarded to node-kind runtimes untouched.
		app.addContentTypeParser("*", { parseAs: "buffer" }, (_request, body, done) => {
			done(null, body);
		});
		app.addContentTypeParser("application/json", { parseAs: "buffer" }, (_request, body, done) => {
			done(null, body);
		});

		// Usage stats: a served app request is recorded with its latency when it succeeds (<400);
		// a 5xx response counts as an error hit (方向 F 错误率)。401 auth failures, 404 slug misses
		// and 503 offline answers are not tagged (nbUsageProjectId unset) and never counted.
		app.addHook("onResponse", async (request, reply) => {
			const projectId = (request as FastifyRequest & { nbUsageProjectId?: string }).nbUsageProjectId;
			if (projectId === undefined) return;
			const status = request.raw.statusCode ?? 0;
			if (status >= 400) {
				if (status >= 500) deps.usage.record(projectId, { error: true });
				return;
			}
			deps.usage.record(projectId, { latencyMs: reply.elapsedTime });
		});

		const handler = async (request: FastifyRequest, reply: FastifyReply): Promise<void> => {
			const { slug } = request.params as { slug: string };
			const wildcard = (request.params as Record<string, string>)["*"] ?? "";
			const project = await loadProjectBySlug(deps, slug);
			// B2: private apps require a valid capability before anything is read or proxied.
			if (!(await authorizeAppAccess(deps, request, reply, project))) return;
			// Usage stats: the onResponse hook below counts only successful responses, so offline
			// apps (503) and auth failures (401) do not pollute the counters.
			(request as FastifyRequest & { nbUsageProjectId?: string }).nbUsageProjectId = project.id;

			// v3 docker mode: a managed deployment wins over the artifact path (the runtime image
			// serves static + /api internally, so nothing is intercepted here).
			if (deps.config.runtimeMode === "docker") {
				const view = await deps.repos.deployments.findByProjectId(project.id);
				if (view !== undefined) {
					await serveDeployment(deps, request, reply, project, view.deployment, wildcard);
					return;
				}
			}

			// Process mode — and docker mode for a project that has no deployment row yet.
			const context = await loadActiveRelease(deps, project);
			if (context.kind === "node") {
				// §2 routing for full-stack artifacts: the release's frontend is served straight from
				// static/, the generated backend owns /api/*, and everything else proxies after the
				// static lookup (including the SPA fallback) found nothing.
				const isApiPath = wildcard === "api" || wildcard.startsWith("api/");
				if (!isApiPath && context.staticDir !== null) {
					const resolved = await resolveStaticTarget(context.staticDir, wildcard);
					if (resolved !== null) {
						await sendStaticFile(reply, resolved.file, resolved.urlPath, request.method === "HEAD");
						return;
					}
				}
				if (context.runtimePort === null) {
					throw ApiError.upstream("node release has no runtime port recorded");
				}
				const failure = await proxyUpstream(
					request,
					reply,
					{
						host: deps.config.workerHost,
						port: context.runtimePort,
						path: upstreamPath(request, wildcard),
						label: "node runtime",
					},
					deps.config.jwtSecret,
				);
				if (failure !== null) {
					throw ApiError.upstream(`app runtime unreachable: ${failure.message}`, {
						host: deps.config.workerHost,
						port: context.runtimePort,
					});
				}
				return;
			}
			if (context.staticDir === null) {
				throw ApiError.notFound("release artifact is missing");
			}
			try {
				await stat(context.staticDir);
			} catch {
				throw ApiError.notFound("release artifact is missing");
			}
			await serveStatic(reply, request, context.staticDir, wildcard);
		};

		app.route({
			method: ["GET", "HEAD"],
			url: "/apps/:slug",
			handler: async (request, reply) => {
				// Redirect the bare slug to the trailing-slash URL instead of serving index.html here:
				// release builds inject the relative vite base "./", so a document served at
				// /apps/{slug} makes the browser resolve index.html's `assets/...` references one
				// level up (e.g. /apps/assets/... -> 404). At /apps/{slug}/ they resolve under
				// /apps/{slug}/assets/. The query string (nb_access capability token) is preserved.
				// The Location is RELATIVE ("{slug}/...", RFC 7231 §7.1.2): the browser resolves it
				// against the original public URL, so a reverse-proxy mount prefix (/nexbuild → web
				// root) survives the redirect. A root-absolute /apps/... Location would drop the
				// prefix and land on a path the outer proxy does not route (404).
				const slug = (request.params as Record<string, string>).slug;
				const queryIndex = request.url.indexOf("?");
				const rawPath = queryIndex === -1 ? request.url : request.url.slice(0, queryIndex);
				if (rawPath.endsWith("/")) {
					// ignoreTrailingSlash routes "/apps/{slug}/" onto this exact route too: serve it
					// through the wildcard logic. Redirecting here again would resolve the relative
					// Location against .../{slug}/ and DOUBLE the slug in the browser URL.
					(request.params as Record<string, string>)["*"] = "";
					await handler(request, reply);
					return;
				}
				const suffix = queryIndex === -1 ? "" : request.url.slice(queryIndex);
				return reply.redirect(`${slug}/${suffix}`, 301);
			},
		});
		app.route({
			method: ["GET", "HEAD", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
			url: "/apps/:slug/*",
			handler,
		});
	};
}
