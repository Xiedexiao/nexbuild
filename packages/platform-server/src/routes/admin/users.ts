// /admin/users — list (paginated {items,total}), create, update (role/displayName/password),
// enable/disable. Admins cannot disable or demote themselves. Disabling a user also revokes
// their queued turns (cancel-flag + direct terminalization; running turns abort via the worker).
import { adminCreateUserRequest, adminUpdateUserRequest, cancelKey } from "@nexbuild/platform-shared";
import type { UserRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { writeAudit } from "../../lib/audit.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { userDto } from "../../lib/dto.ts";
import { ApiError } from "../../lib/errors.ts";
import { publishEventNotifications } from "../../lib/events.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { uuidv7 } from "../../lib/ids.ts";
import { hashPassword } from "../../lib/password.ts";
import { parseUuidParam, queryString } from "../../lib/query.ts";
import { CANCEL_FLAG_TTL_SECONDS } from "../turns.ts";
import { pageResult, parsePageParams } from "./pagination.ts";

async function findUserById(deps: AppDeps, userId: string): Promise<UserRow> {
	const row = await deps.repos.users.findById(userId);
	if (row === undefined) throw ApiError.notFound("user not found");
	return row;
}

/** Revoke a disabled user's active turns: cancel flags for all, direct cancel for queued ones. */
async function revokeUserTurns(deps: AppDeps, userId: string, logError: (e: unknown, m: string) => void) {
	const activeTurns = await deps.repos.turns.listActiveForOwner(userId);
	let cancelled = 0;
	for (const turn of activeTurns) {
		await deps.redis.set(cancelKey(turn.id), "1", { exSeconds: CANCEL_FLAG_TTL_SECONDS });
		if (turn.state === "queued") {
			const outcome = await deps.flows.cancelQueuedTurn(turn.id, "user disabled by admin");
			if (outcome !== null) {
				cancelled += 1;
				try {
					await publishEventNotifications(deps.redis, outcome.notifications);
				} catch (error) {
					logError(error, "failed to publish turn.cancelled notifications");
				}
			}
		}
	}
	return { flagged: activeTurns.length, cancelled };
}

export function adminUserRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/users", async (request) => {
			const query = queryString(request);
			const { limit, offset } = parsePageParams(query);
			const page = await deps.repos.users.list(limit, offset);
			return pageResult(
				page.rows.map((row) => userDto(row)),
				page.total,
			);
		});

		app.post(
			"/users",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const body = parseWith(adminCreateUserRequest, request.body);
				const existing = await deps.repos.users.findByUsername(body.username);
				if (existing !== undefined) {
					throw ApiError.conflict("username is already taken");
				}
				const created = await deps.repos.users.create({
					id: uuidv7(),
					username: body.username,
					passwordHash: await hashPassword(body.password),
					displayName: body.displayName ?? null,
					role: body.role,
				});
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.user.create",
					resourceType: "user",
					resourceId: created.id,
					payload: { username: created.username, role: created.role },
				});
				return reply.code(201).send(userDto(created));
			},
		);

		app.put(
			"/users/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const target = await findUserById(deps, parseUuidParam(params.id, "user id"));
				const body = parseWith(adminUpdateUserRequest, request.body);
				if (body.role !== undefined && body.role !== "admin" && target.id === actor.id) {
					throw ApiError.forbidden("you cannot demote yourself");
				}
				const updated = await deps.repos.users.update(target.id, {
					...(body.role !== undefined ? { role: body.role } : {}),
					...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
					...(body.password !== undefined ? { passwordHash: await hashPassword(body.password) } : {}),
				});
				if (updated === undefined) throw ApiError.internal("failed to update user");
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.user.update",
					resourceType: "user",
					resourceId: updated.id,
					payload: {
						username: updated.username,
						roleChanged: body.role !== undefined,
						passwordReset: body.password !== undefined,
						displayNameChanged: body.displayName !== undefined,
					},
				});
				return userDto(updated);
			},
		);

		app.post(
			"/users/:id/enable",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const target = await findUserById(deps, parseUuidParam(params.id, "user id"));
				const updated = await deps.repos.users.update(target.id, { status: "active" });
				if (updated === undefined) throw ApiError.internal("failed to enable user");
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.user.enable",
					resourceType: "user",
					resourceId: updated.id,
					payload: { username: updated.username },
				});
				return userDto(updated);
			},
		);

		app.post(
			"/users/:id/disable",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const target = await findUserById(deps, parseUuidParam(params.id, "user id"));
				if (target.id === actor.id) {
					throw ApiError.forbidden("you cannot disable yourself");
				}
				const updated = await deps.repos.users.update(target.id, { status: "disabled" });
				if (updated === undefined) throw ApiError.internal("failed to disable user");
				const revoked = await revokeUserTurns(deps, target.id, (error, message) =>
					request.log.error({ err: error }, message),
				);
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.user.disable",
					resourceType: "user",
					resourceId: updated.id,
					payload: { username: updated.username, ...revoked },
				});
				return userDto(updated);
			},
		);
	};
}
