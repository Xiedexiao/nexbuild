// Fastify request decorations shared across routes.
import type { UserRow } from "@nexbuild/platform-shared/schema";
import type { IdempotencyRequestState } from "./lib/idempotency.ts";

declare module "fastify" {
	interface FastifyRequest {
		/** Populated by the bearer-JWT auth hook on every authenticated /api/v1 route. */
		user?: UserRow;
		/** Idempotency claim/replay state for the current request. */
		idempotency?: IdempotencyRequestState;
	}
}
