// /admin/models — CRUD + per-model 1-token test + set-default.
// GET returns ModelOptionDto plus admin-only extras {enabled, params, createdAt} (AdminModelDto,
// ratified with WS5 2026-09-15; frozen ModelOptionDto itself is unchanged).
import {
	asProviderApi,
	createModelRequest,
	type ModelOptionDto,
	type ProviderApi,
	updateModelRequest,
} from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { writeAudit } from "../../lib/audit.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { modelOptionDto } from "../../lib/dto.ts";
import { ApiError } from "../../lib/errors.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { uuidv7 } from "../../lib/ids.ts";
import { applyProfileToParams, readModelProfiles, saveModelProfile } from "../../lib/model-profile.ts";
import { parseUuidParam } from "../../lib/query.ts";
import { testModelCompletion } from "../../lib/upstream.ts";
import type { ModelWithProvider } from "../../repos/types.ts";

export interface AdminModelDto extends ModelOptionDto {
	enabled: boolean;
	params?: Record<string, unknown>;
	createdAt?: string;
}

function adminModelDto(row: ModelWithProvider): AdminModelDto {
	return {
		...modelOptionDto(row.model, row.providerName),
		enabled: row.model.enabled,
		params: (row.model.params ?? {}) as Record<string, unknown>,
		createdAt: row.model.createdAt.toISOString(),
	};
}

async function findModelOr404(deps: AppDeps, modelPk: string): Promise<ModelWithProvider> {
	const found = await deps.repos.models.findWithProvider(modelPk);
	if (found === undefined) throw ApiError.notFound("model not found");
	return found;
}

export function adminModelRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/models", async (): Promise<AdminModelDto[]> => {
			const rows = await deps.repos.models.listAllWithProvider();
			return rows.map((row) => adminModelDto(row));
		});

		app.post(
			"/models",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const body = parseWith(createModelRequest, request.body);
				const provider = await deps.repos.providers.findById(body.providerId);
				if (provider === undefined) throw ApiError.validation("providerId does not reference a provider");
				if (await deps.repos.models.existsByProviderAndModelId(body.providerId, body.modelId)) {
					throw ApiError.conflict(`model "${body.modelId}" already exists under this provider`);
				}
				// 新建行自动继承该 modelId 的能力档案（新用户/新副本无需重新配置）。
				const profile = (await readModelProfiles(deps)).get(body.modelId);
				const created = await deps.repos.models.createWithDefault({
					id: uuidv7(),
					providerId: body.providerId,
					modelId: body.modelId,
					displayName: body.displayName,
					contextWindow: profile?.contextWindow ?? body.contextWindow,
					params: profile === undefined ? body.params : applyProfileToParams(body.params ?? {}, profile),
					enabled: body.enabled,
					isDefault: body.isDefault,
				});
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.model.create",
					resourceType: "model",
					resourceId: created.id,
					payload: { modelId: created.modelId, providerId: created.providerId, isDefault: created.isDefault },
				});
				return reply.code(201).send(adminModelDto(await findModelOr404(deps, created.id)));
			},
		);

		app.put(
			"/models/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const existing = await findModelOr404(deps, parseUuidParam(params.id, "model id"));
				const body = parseWith(updateModelRequest, request.body);
				if (
					body.modelId !== undefined &&
					body.modelId !== existing.model.modelId &&
					(await deps.repos.models.existsByProviderAndModelId(
						existing.model.providerId,
						body.modelId,
						existing.model.id,
					))
				) {
					throw ApiError.conflict(`model "${body.modelId}" already exists under this provider`);
				}
				const updated = await deps.repos.models.updateWithDefault(existing.model.id, {
					...(body.modelId !== undefined ? { modelId: body.modelId } : {}),
					...(body.displayName !== undefined ? { displayName: body.displayName } : {}),
					...(body.contextWindow !== undefined ? { contextWindow: body.contextWindow } : {}),
					...(body.params !== undefined ? { params: body.params } : {}),
					...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
					...(body.isDefault !== undefined ? { isDefault: body.isDefault } : {}),
				});
				if (updated === undefined) throw ApiError.internal("failed to update model");
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.model.update",
					resourceType: "model",
					resourceId: updated.id,
					payload: { modelId: updated.modelId, isDefault: updated.isDefault, enabled: updated.enabled },
				});
				return adminModelDto(await findModelOr404(deps, updated.id));
			},
		);

		app.delete(
			"/models/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const existing = await findModelOr404(deps, parseUuidParam(params.id, "model id"));
				await deps.repos.models.delete(existing.model.id);
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.model.delete",
					resourceType: "model",
					resourceId: existing.model.id,
					payload: { modelId: existing.model.modelId, wasDefault: existing.model.isDefault },
				});
				return reply.code(204).send();
			},
		);

		app.post(
			"/models/:id/set-default",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const existing = await findModelOr404(deps, parseUuidParam(params.id, "model id"));
				const updated = await deps.repos.models.setDefault(existing.model.id);
				if (updated === undefined) throw ApiError.internal("failed to set default model");
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.model.set-default",
					resourceType: "model",
					resourceId: existing.model.id,
					payload: { modelId: existing.model.modelId },
				});
				return adminModelDto(await findModelOr404(deps, existing.model.id));
			},
		);

		app.post("/models/:id/test", async (request) => {
			requireAdmin(request);
			const params = request.params as { id: string };
			const found = await findModelOr404(deps, parseUuidParam(params.id, "model id"));
			const apiKey = deps.vault.decrypt(found.providerKeyCipher);
			const api: ProviderApi = asProviderApi(found.providerApi);
			return testModelCompletion(api, found.providerBaseUrl, apiKey, found.model.modelId);
		});

		// 简化多副本管理：同一 modelId 往往因桌面按人同步出现在多个供应商下。按 modelId 一次性
		// 把能力配置（上下文/最大输出/思考开关/思考档位/思考预算/视觉）应用到所有副本，避免逐行改。
		app.post("/models/apply-profile", async (request) => {
			const actor = requireAdmin(request);
			const body = request.body as
				| {
						modelId?: string;
						contextWindow?: number;
						maxTokens?: number | null;
						thinking?: string;
						thinkingLevel?: string;
						thinkingBudget?: number | null;
						supportsVision?: boolean;
				  }
				| undefined;
			const modelId = body?.modelId;
			if (typeof modelId !== "string" || modelId.length === 0) {
				throw ApiError.validation("modelId required");
			}
			const rows = (await deps.repos.models.listAllWithProvider()).filter((r) => r.model.modelId === modelId);
			for (const row of rows) {
				const params = applyProfileToParams((row.model.params ?? {}) as Record<string, unknown>, body ?? {});
				await deps.repos.models.updateWithDefault(row.model.id, {
					params,
					...(body?.contextWindow !== undefined ? { contextWindow: body.contextWindow } : {}),
				});
			}
			// 落档案：此后新建的同 modelId 行（桌面同步/管理台新增）自动继承，新用户无需再配置。
			await saveModelProfile(
				deps,
				modelId,
				{
					contextWindow: body?.contextWindow,
					maxTokens: body?.maxTokens,
					thinking: body?.thinking,
					thinkingLevel: body?.thinkingLevel,
					thinkingBudget: body?.thinkingBudget,
					supportsVision: body?.supportsVision,
				},
				actor.id,
			);
			await writeAudit(deps.repos.audits, {
				actorId: actor.id,
				action: "admin.model.apply_profile",
				resourceType: "model",
				resourceId: null,
				payload: { modelId, updated: rows.length },
			});
			return { ok: true, modelId, updated: rows.length };
		});
	};
}
