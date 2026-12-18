// POST /turns/:id/cancel — frozen cancel semantics:
// 1. ownership + cancellable-state check (queued/running/waiting_user, else 409);
// 2. SET nb:cancel:{turnId} "1" EX 3600 so the worker aborts at a safe point;
// 3. if the turn is still `queued` (never claimed), terminalize it immediately
//    (state=cancelled + turn.cancelled/run.state.changed events); otherwise the worker
//    writes the terminal state after aborting.
import { cancelKey } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { writeAudit } from "../lib/audit.ts";
import { assertProjectAccess, requireUser } from "../lib/auth.ts";
import { ApiError } from "../lib/errors.ts";
import { publishEventNotifications } from "../lib/events.ts";
import { idempotencyPreHandler } from "../lib/idempotency.ts";
import { parseUuidParam } from "../lib/query.ts";

export const CANCEL_FLAG_TTL_SECONDS = 3600;
const CANCELLABLE_STATES: ReadonlySet<string> = new Set(["queued", "running", "waiting_user"]);

export function turnRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.post(
			"/turns/:id/cancel",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request) => {
				const user = requireUser(request);
				const { id } = request.params as { id: string };
				const turnId = parseUuidParam(id, "turn id");
				const found = await deps.repos.turns.findWithOwnership(turnId);
				if (found === undefined) throw ApiError.notFound("turn not found");
				assertProjectAccess(user, found.project);
				if (!CANCELLABLE_STATES.has(found.turn.state)) {
					throw ApiError.conflict(`turn already finished (${found.turn.state})`);
				}

				await deps.redis.set(cancelKey(turnId), "1", { exSeconds: CANCEL_FLAG_TTL_SECONDS });

				let state = found.turn.state;
				if (found.turn.state === "queued") {
					const cancelled = await deps.flows.cancelQueuedTurn(turnId, "cancelled by user");
					if (cancelled !== null) {
						state = cancelled.state;
						try {
							await publishEventNotifications(deps.redis, cancelled.notifications);
						} catch (error) {
							request.log.error({ err: error }, "failed to publish turn.cancelled notifications");
						}
					}
					// cancelled === null: a worker claimed the turn mid-request; the cancel flag
					// is already set and the worker aborts it at the next safe point.
				}

				await writeAudit(deps.repos.audits, {
					actorId: user.id,
					action: "turn.cancel",
					resourceType: "turn",
					resourceId: turnId,
					payload: { conversationId: found.turn.conversationId, state },
				});
				return { ok: true, turnId, state, requestedState: "cancelled" };
			},
		);
	};
}
