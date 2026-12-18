// /snapshots routes: per-project list of immutable code snapshots + restore (enqueue
// QUEUE_SNAPSHOT; the worker swaps the live workspace and emits workspace.restored).
import type { CodeSnapshotDto } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { requireUser } from "../lib/auth.ts";
import { codeSnapshotDto } from "../lib/dto.ts";
import { ApiError } from "../lib/errors.ts";
import { idempotencyPreHandler } from "../lib/idempotency.ts";
import { uuidv7 } from "../lib/ids.ts";
import { parseUuidParam } from "../lib/query.ts";
import { loadOwnedProject } from "./projects.ts";

// waiting_user counts: the engine child is still alive and owns the workspace while the turn
// awaits an interaction answer (the worker's workspace-lock guard is the authoritative check).
const BUSY_TURN_STATES: readonly string[] = ["queued", "running", "waiting_user"];

export function snapshotRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/projects/:id/snapshots", async (request): Promise<CodeSnapshotDto[]> => {
			requireUser(request);
			const project = await loadOwnedProject(deps, request);
			const rows = await deps.repos.codeSnapshots.listByProject(project.id);
			return rows.map(codeSnapshotDto);
		});

		app.post(
			"/projects/:id/snapshots/:sid/restore",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: true }) },
			async (request, reply) => {
				requireUser(request);
				const project = await loadOwnedProject(deps, request);
				const { sid } = request.params as { sid: string };
				const snapshotId = parseUuidParam(sid, "snapshot id");
				const snapshot = await deps.repos.codeSnapshots.findById(snapshotId);
				if (snapshot === undefined || snapshot.projectId !== project.id) {
					throw ApiError.notFound("snapshot not found for this project");
				}
				const conversation = await deps.repos.conversations.findByProjectId(project.id);
				if (conversation !== undefined && BUSY_TURN_STATES.includes(conversation.status)) {
					throw ApiError.conflict("a generation turn is running; stop it before restoring a snapshot");
				}
				try {
					await deps.queues.addSnapshotRestore({
						snapshotId: snapshot.id,
						projectId: project.id,
						requestId: uuidv7(),
					});
				} catch (error) {
					request.log.error({ err: error }, "failed to enqueue snapshot restore job");
					throw ApiError.upstream("failed to enqueue restore; retry");
				}
				return reply.code(202).send({ ok: true, snapshotId: snapshot.id });
			},
		);
	};
}
