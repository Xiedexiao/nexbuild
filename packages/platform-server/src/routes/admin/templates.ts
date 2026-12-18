// /admin/templates — CRUD. Content changes bump version; in-use templates can only be disabled.
import { createTemplateRequest, type TemplateDto, updateTemplateRequest } from "@nexbuild/platform-shared";
import type { TemplateRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { snapshotTemplateArtifacts } from "../../lib/artifacts.ts";
import { writeAudit } from "../../lib/audit.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { templateDto } from "../../lib/dto.ts";
import { ApiError } from "../../lib/errors.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { uuidv7 } from "../../lib/ids.ts";
import { parseUuidParam } from "../../lib/query.ts";

async function findTemplateById(deps: AppDeps, templateId: string): Promise<TemplateRow> {
	const row = await deps.repos.templates.findById(templateId);
	if (row === undefined) throw ApiError.notFound("template not found");
	return row;
}

function isContentChange(
	body: {
		name?: string;
		description?: string;
		category?: string;
		systemPrompt?: string;
		scaffoldPrompt?: string;
		skeletonKey?: string | null;
	},
	row: TemplateRow,
): boolean {
	return (
		(body.name !== undefined && body.name !== row.name) ||
		(body.description !== undefined && body.description !== row.description) ||
		(body.category !== undefined && body.category !== row.category) ||
		(body.systemPrompt !== undefined && body.systemPrompt !== row.systemPrompt) ||
		(body.scaffoldPrompt !== undefined && body.scaffoldPrompt !== row.scaffoldPrompt) ||
		// skeletonKey decides what the worker seeds into a fresh workspace -> content, bumps version.
		(body.skeletonKey !== undefined && (body.skeletonKey ?? null) !== row.skeletonKey)
	);
}

export function adminTemplateRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/templates", async (): Promise<TemplateDto[]> => {
			const rows = await deps.repos.templates.list();
			return rows.map((row) => templateDto(row));
		});

		app.post(
			"/templates",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const body = parseWith(createTemplateRequest, request.body);
				const existing = await deps.repos.templates.findByKey(body.key);
				if (existing !== undefined) {
					throw ApiError.conflict(`template key "${body.key}" is already taken`);
				}
				const created = await deps.repos.templates.create({
					id: uuidv7(),
					key: body.key,
					name: body.name,
					description: body.description ?? null,
					category: body.category ?? null,
					systemPrompt: body.systemPrompt,
					scaffoldPrompt: body.scaffoldPrompt,
					skeletonKey: body.skeletonKey ?? null,
					enabled: body.enabled,
				});
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.template.create",
					resourceType: "template",
					resourceId: created.id,
					payload: { key: created.key },
				});
				// 管理台保存即产生不可变策略制品版本（worker 每轮从 active 指针加载；可回滚/被 RSI 替换）。
				await snapshotTemplateArtifacts(deps.repos, created, actor.id, {});
				return reply.code(201).send(templateDto(created));
			},
		);

		app.put(
			"/templates/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const template = await findTemplateById(deps, parseUuidParam(params.id, "template id"));
				const previousSystemPrompt = template.systemPrompt;
				const previousScaffoldPrompt = template.scaffoldPrompt;
				const body = parseWith(updateTemplateRequest, request.body);
				const updated = await deps.repos.templates.update(template.id, {
					...(body.name !== undefined ? { name: body.name } : {}),
					...(body.description !== undefined ? { description: body.description } : {}),
					...(body.category !== undefined ? { category: body.category } : {}),
					...(body.systemPrompt !== undefined ? { systemPrompt: body.systemPrompt } : {}),
					...(body.scaffoldPrompt !== undefined ? { scaffoldPrompt: body.scaffoldPrompt } : {}),
					// nullish per the frozen createTemplateRequest zod: null/undefined both store NULL;
					// omitting the field entirely preserves the current value.
					...(body.skeletonKey !== undefined ? { skeletonKey: body.skeletonKey ?? null } : {}),
					...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
					// ws2-server.md: every content change bumps the version (worker re-reads per turn).
					...(isContentChange(body, template) ? { version: template.version + 1 } : {}),
				});
				if (updated === undefined) throw ApiError.internal("failed to update template");
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.template.update",
					resourceType: "template",
					resourceId: updated.id,
					payload: { key: updated.key, version: updated.version, enabled: updated.enabled },
				});
				await snapshotTemplateArtifacts(deps.repos, updated, actor.id, {
					systemPrompt: updated.systemPrompt !== previousSystemPrompt,
					scaffoldPrompt: updated.scaffoldPrompt !== previousScaffoldPrompt,
				});
				return templateDto(updated);
			},
		);

		app.delete(
			"/templates/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const template = await findTemplateById(deps, parseUuidParam(params.id, "template id"));
				const usageCount = await deps.repos.projects.countByTemplateKey(template.key);
				if (usageCount > 0) {
					throw ApiError.conflict(
						`template is referenced by ${usageCount} project(s); disable it instead of deleting`,
						{ projectCount: usageCount },
					);
				}
				await deps.repos.templates.delete(template.id);
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.template.delete",
					resourceType: "template",
					resourceId: template.id,
					payload: { key: template.key },
				});
				return reply.code(204).send();
			},
		);
	};
}
