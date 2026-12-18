// Auth plumbing: bearer-JWT onRequest hook (per-request user lookup, disabled users rejected),
// admin guard, ownership assertions, and zod body parsing helpers.
import { ROLE_ADMIN } from "@nexbuild/platform-shared";
import type { ProjectRow, UserRow } from "@nexbuild/platform-shared/schema";
import type { FastifyRequest } from "fastify";
import type { z } from "zod";
import type { AppDeps } from "../deps.ts";
import { ApiError, flattenZodIssues } from "./errors.ts";
import { verifyAccessToken } from "./jwt.ts";

/** Routes (relative to the /api/v1 mount prefix) that skip bearer auth. */
export const AUTH_EXEMPT_ROUTES: ReadonlySet<string> = new Set([
	"/auth/login",
	"/auth/register",
	"/public/config",
	"/health/live",
	"/health/ready",
]);

/**
 * Parameterized routes that skip bearer auth because they carry their own capability token
 * (signed URL opened by a plain browser navigation, e.g. `<a download href>`):
 * the handler verifies the HMAC token, its expiry and its project binding.
 */
export const AUTH_EXEMPT_SUFFIXES: readonly string[] = ["/export/download"];

export function isAuthExemptRoute(routePath: string): boolean {
	if (AUTH_EXEMPT_ROUTES.has(routePath)) return true;
	return AUTH_EXEMPT_SUFFIXES.some((suffix) => routePath.endsWith(suffix));
}

/** Route urls arrive fully qualified ("/api/v1/auth/login"); compare against relative paths. */
export function toApiRelativePath(routeUrl: string): string {
	return routeUrl.startsWith("/api/v1") ? routeUrl.slice("/api/v1".length) || "/" : routeUrl;
}

export function createAuthHook(deps: AppDeps): (request: FastifyRequest) => Promise<void> {
	return async (request) => {
		const routePath = toApiRelativePath(request.routeOptions?.url ?? "");
		if (isAuthExemptRoute(routePath)) return;
		const header = request.headers.authorization;
		if (typeof header !== "string" || !header.startsWith("Bearer ")) {
			throw ApiError.unauthorized("missing bearer token");
		}
		const token = header.slice("Bearer ".length).trim();
		if (token.length === 0) {
			throw ApiError.unauthorized("missing bearer token");
		}
		const claims = await verifyAccessToken(deps.config.jwtSecret, token);
		// Per-request DB lookup (§9): disabled users and role changes take effect immediately.
		const user = await deps.repos.users.findById(claims.sub);
		if (user === undefined) {
			throw ApiError.unauthorized("user no longer exists");
		}
		if (user.status !== "active") {
			throw ApiError.forbidden("user is disabled");
		}
		request.user = user;
	};
}

/** Current authenticated user; throws when the auth hook did not run (programming error). */
export function requireUser(request: FastifyRequest): UserRow {
	if (request.user === undefined) {
		throw ApiError.unauthorized();
	}
	return request.user;
}

export function requireAdmin(request: FastifyRequest): UserRow {
	const user = requireUser(request);
	if (user.role !== ROLE_ADMIN) {
		throw ApiError.forbidden("admin role required");
	}
	return user;
}

/**
 * Owner or admin may access a project's resources. Cross-tenant reads are answered with
 * 404 NOT_FOUND (frozen contract: data-level access violations never leak existence).
 */
export function assertProjectAccess(user: UserRow, project: ProjectRow): void {
	if (user.role === ROLE_ADMIN || project.ownerId === user.id) return;
	throw ApiError.notFound("project not found");
}

export function parseWith<TSchema extends z.ZodTypeAny>(schema: TSchema, data: unknown): z.infer<TSchema> {
	const result = schema.safeParse(data);
	if (!result.success) {
		throw ApiError.validation("request validation failed", flattenZodIssues(result.error));
	}
	return result.data;
}
