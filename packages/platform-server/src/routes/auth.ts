// /auth/* routes: register (settings-gated), login (rate limited + audited), me.
import {
	ACCESS_TOKEN_TTL_SECONDS,
	type AuthResponse,
	loginRequest,
	ROLE_USER,
	registerRequest,
	type UserDto,
} from "@nexbuild/platform-shared";
import type { UserRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { writeAudit } from "../lib/audit.ts";
import { parseWith, requireUser } from "../lib/auth.ts";
import { userDto } from "../lib/dto.ts";
import { ApiError } from "../lib/errors.ts";
import { uuidv7 } from "../lib/ids.ts";
import { signAccessToken } from "../lib/jwt.ts";
import { hashPassword, verifyPassword } from "../lib/password.ts";
import { assertLoginRateAllowed } from "../lib/ratelimit.ts";

async function buildAuthResponse(deps: AppDeps, user: UserRow): Promise<AuthResponse> {
	const accessToken = await signAccessToken(deps.config.jwtSecret, {
		sub: user.id,
		username: user.username,
		role: user.role === "admin" ? "admin" : "user",
	});
	return { accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, user: userDto(user) };
}

export function authRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.post("/auth/register", async (request, reply) => {
			const settings = await deps.settingsStore.get();
			if (!settings.registration_enabled) {
				throw ApiError.forbidden("registration is disabled on this platform");
			}
			const body = parseWith(registerRequest, request.body);
			const existing = await deps.repos.users.findByUsername(body.username);
			if (existing !== undefined) {
				throw ApiError.conflict("username is already taken");
			}
			const created = await deps.repos.users.create({
				id: uuidv7(),
				username: body.username,
				passwordHash: await hashPassword(body.password),
				displayName: body.displayName ?? null,
				role: ROLE_USER,
			});
			await writeAudit(deps.repos.audits, {
				actorId: created.id,
				action: "auth.register",
				resourceType: "user",
				resourceId: created.id,
				payload: { username: created.username },
			});
			const response = await buildAuthResponse(deps, created);
			return reply.code(201).send(response);
		});

		app.post("/auth/login", async (request, reply) => {
			try {
				await assertLoginRateAllowed(deps.redis, request.ip, deps.config.rateLimitLoginPerMinute);
			} catch (error) {
				// Credential-stuffing signal: the audit table records failed logins, this counts the
				// ones rejected before a password hash was even computed.
				deps.metrics.observeRateLimited("login");
				throw error;
			}
			const body = parseWith(loginRequest, request.body);
			const user = await deps.repos.users.findByUsername(body.username);
			if (user === undefined || !(await verifyPassword(body.password, user.passwordHash))) {
				await writeAudit(deps.repos.audits, {
					actorId: user?.id ?? null,
					action: "auth.login.failed",
					resourceType: "user",
					resourceId: user?.id ?? null,
					payload: { username: body.username, reason: user === undefined ? "unknown_user" : "bad_password" },
				});
				throw ApiError.unauthorized("invalid username or password");
			}
			if (user.status !== "active") {
				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "auth.login.failed",
					resourceType: "user",
					resourceId: user.id,
					payload: { username: user.username, reason: "disabled" },
				});
				throw ApiError.forbidden("user is disabled");
			}
			await writeAudit(deps.repos.audits, {
				actorId: user.id,
				action: "auth.login",
				resourceType: "user",
				resourceId: user.id,
				payload: { username: user.username },
			});
			const response = await buildAuthResponse(deps, user);
			return reply.code(200).send(response);
		});

		app.get("/auth/me", async (request) => {
			return userDto(requireUser(request)) satisfies UserDto;
		});
	};
}
