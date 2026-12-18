// F5 source export.
// GET  /projects/:id/export            -> ExportDto with a 5-minute HMAC download URL
// GET  /projects/:id/export/download   -> streams a store-only ZIP of the project workspace
// The listing endpoint requires project access (owner or admin) and writes an audit row.
// The download endpoint is a SIGNED URL: it is authenticated by the short-lived, project-bound
// HMAC token alone, because the web UI triggers it with a plain `<a download href>` (a browser
// navigation cannot carry the bearer token). The token is single-purpose, expires in 5 minutes and
// is bound to one project; the download is still audited, attributing the actor from the token.
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { writeAudit } from "../lib/audit.ts";
import { requireUser } from "../lib/auth.ts";
import { ApiError } from "../lib/errors.ts";
import { createWorkspaceZipStream, EXPORT_MAX_FILES, type ExportScan, scanWorkspaceForExport } from "../lib/export.ts";
import { signExportToken, verifyExportToken } from "../lib/export-token.ts";
import { workspaceDirFor } from "../lib/files.ts";
import { forwardWorkspaceRead } from "../lib/nodes.ts";
import { parseUuidParam, queryString } from "../lib/query.ts";
import { loadOwnedProject } from "./projects.ts";

/** Scan the workspace and reject whatever the store-only writer cannot represent. */
async function scanExportableWorkspace(deps: AppDeps, projectId: string): Promise<ExportScan> {
	const scan = await scanWorkspaceForExport(workspaceDirFor(deps.config.workspacesDir, projectId));
	if (scan.files.length === 0) {
		throw ApiError.notFound("project workspace has no files to export yet");
	}
	if (scan.truncated) {
		throw ApiError.validation(`workspace holds more than ${EXPORT_MAX_FILES} files; export is not supported`);
	}
	if (scan.oversizedFile !== null) {
		throw ApiError.validation(`workspace file is too large to export: ${scan.oversizedFile}`);
	}
	return scan;
}

export function exportRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/projects/:id/export", async (request, reply) => {
			const user = requireUser(request);
			const project = await loadOwnedProject(deps, request);
			// Scan, signed URL and audit row all happen where the files are: a replica without this
			// project's workspace forwards the whole request instead of failing on an empty directory.
			// Forwarding happens before any audit write, so exactly one row is recorded.
			if (await forwardWorkspaceRead(deps, request, reply, project.nodeId)) return reply;
			const scan = await scanExportableWorkspace(deps, project.id);
			const { token, expiresAt } = signExportToken(deps.config.jwtSecret, {
				projectId: project.id,
				userId: user.id,
			});
			const fileName = `${project.slug}.zip`;
			await writeAudit(deps.repos.audits, {
				actorId: user.id,
				action: "project.export",
				resourceType: "project",
				resourceId: project.id,
				payload: {
					fileName,
					fileCount: scan.files.length,
					sizeBytes: scan.totalBytes,
					tokenExpiresAt: expiresAt.toISOString(),
				},
			});
			return {
				projectId: project.id,
				fileName,
				downloadUrl: `/api/v1/projects/${project.id}/export/download?token=${encodeURIComponent(token)}`,
				sizeBytes: scan.totalBytes,
				createdAt: new Date().toISOString(),
			};
		});

		app.get("/projects/:id/export/download", async (request, reply) => {
			const { id } = request.params as { id: string };
			const projectId = parseUuidParam(id, "project id");
			const claims = verifyExportToken(deps.config.jwtSecret, queryString(request).token ?? "");
			if (claims === null) {
				throw ApiError.forbidden("export token is missing, invalid, or expired");
			}
			if (claims.projectId !== projectId) {
				throw ApiError.forbidden("export token was issued for a different project");
			}
			const project = await deps.repos.projects.findById(projectId);
			if (project === undefined) throw ApiError.notFound("project not found");
			// The token is verified here first, so a forged or expired one is rejected without ever
			// reaching the node. The ZIP then streams back through this replica: one extra hop for a
			// rare, user-initiated download, in exchange for not having to expose node apis publicly.
			if (await forwardWorkspaceRead(deps, request, reply, project.nodeId)) return reply;
			const scan = await scanExportableWorkspace(deps, project.id);
			await writeAudit(deps.repos.audits, {
				actorId: claims.userId,
				action: "project.export.download",
				resourceType: "project",
				resourceId: project.id,
				payload: { fileCount: scan.files.length, sizeBytes: scan.totalBytes, viaSignedUrl: true },
			});
			reply.header("content-type", "application/zip");
			reply.header("content-disposition", `attachment; filename="${project.slug}.zip"`);
			reply.header("cache-control", "no-store");
			return reply.send(createWorkspaceZipStream(scan));
		});
	};
}
