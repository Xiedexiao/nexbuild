// POST /interactions/:id/respond — answer a pending interaction, emit interaction.responded,
// and notify the waiting worker via the FROZEN shared channel interactionChannel(id)
// ("nb:interaction:{id}") with the message {state:"answered"} (worker re-reads the row).
// Re-answering an already answered interaction is idempotent (returns current state, no error).
import { interactionChannel, respondInteractionRequest } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { assertProjectAccess, parseWith, requireUser } from "../lib/auth.ts";
import { ApiError } from "../lib/errors.ts";
import { appendEvents } from "../lib/events.ts";
import { idempotencyPreHandler } from "../lib/idempotency.ts";
import { parseUuidParam } from "../lib/query.ts";

export function interactionRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.post(
			"/interactions/:id/respond",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request) => {
				const user = requireUser(request);
				const { id } = request.params as { id: string };
				const interactionId = parseUuidParam(id, "interaction id");
				const body = parseWith(respondInteractionRequest, request.body);
				const found = await deps.repos.interactions.findWithOwnership(interactionId);
				if (found === undefined) throw ApiError.notFound("interaction not found");
				assertProjectAccess(user, found.project);

				if (found.interaction.state !== "pending") {
					// Idempotent: answering twice returns the settled state instead of an error.
					return { ok: true, interactionId, state: found.interaction.state };
				}
				const updated = await deps.repos.interactions.markAnswered(interactionId, {
					answer: body.answer ?? null,
					answeredBy: user.id,
					answeredAt: new Date(),
				});
				if (updated === undefined) {
					// Lost a race with another answer; reload and report the settled state.
					const current = await deps.repos.interactions.findWithOwnership(interactionId);
					return { ok: true, interactionId, state: current?.interaction.state ?? "answered" };
				}

				await appendEvents(deps, found.interaction.conversationId, [
					{
						type: "interaction.responded",
						payload: { interactionId, answer: body.answer ?? null },
						turnId: found.interaction.turnId,
					},
				]);
				// Frozen channel; body is a superset of {state:"answered"} and also carries the
				// answer inline (WS3 accepts either and re-reads the row as the source of truth).
				await deps.redis.publish(
					interactionChannel(interactionId),
					JSON.stringify({ state: "answered", answer: body.answer ?? null, answeredBy: user.id }),
				);
				return { ok: true, interactionId, state: "answered" };
			},
		);
	};
}
