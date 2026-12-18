// /admin/providers — CRUD + connectivity test. api_key is stored AES-256-GCM encrypted and
// never returned; DTOs carry the mask only. :test answers 200 {ok,message} for every upstream
// outcome (WS5 contract); non-2xx is reserved for platform errors.
import {
	asProviderApi,
	createProviderRequest,
	type ProviderApi,
	type ProviderDto,
	updateProviderRequest,
} from "@nexbuild/platform-shared";
import type { ProviderRow } from "@nexbuild/platform-shared/schema";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../../deps.ts";
import { writeAudit } from "../../lib/audit.ts";
import { parseWith, requireAdmin } from "../../lib/auth.ts";
import { providerDto } from "../../lib/dto.ts";
import { ApiError } from "../../lib/errors.ts";
import { idempotencyPreHandler } from "../../lib/idempotency.ts";
import { uuidv7 } from "../../lib/ids.ts";
import { parseUuidParam } from "../../lib/query.ts";
import { testProviderConnectivity } from "../../lib/upstream.ts";

async function findProviderById(deps: AppDeps, providerId: string): Promise<ProviderRow> {
	const row = await deps.repos.providers.findById(providerId);
	if (row === undefined) throw ApiError.notFound("provider not found");
	return row;
}

function providerApiOf(row: ProviderRow): ProviderApi {
	return asProviderApi(row.api);
}

export function adminProviderRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.get("/providers", async (): Promise<ProviderDto[]> => {
			const rows = await deps.repos.providers.list();
			return rows.map((row) => providerDto(row, deps.vault.mask(row.apiKeyCipher)));
		});

		app.post(
			"/providers",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const body = parseWith(createProviderRequest, request.body);
				if (await deps.repos.providers.existsByName(body.name)) {
					throw ApiError.conflict(`provider name "${body.name}" is already taken`);
				}
				const created = await deps.repos.providers.create({
					id: uuidv7(),
					name: body.name,
					api: body.api,
					baseUrl: body.baseUrl,
					apiKeyCipher: body.apiKey !== undefined ? deps.vault.encrypt(body.apiKey) : null,
					enabled: body.enabled,
				});
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.provider.create",
					resourceType: "provider",
					resourceId: created.id,
					payload: { name: created.name, api: created.api, hasApiKey: created.apiKeyCipher !== null },
				});
				return reply.code(201).send(providerDto(created, deps.vault.mask(created.apiKeyCipher)));
			},
		);

		app.put(
			"/providers/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const provider = await findProviderById(deps, parseUuidParam(params.id, "provider id"));
				const body = parseWith(updateProviderRequest, request.body);
				if (body.name !== undefined && body.name !== provider.name) {
					if (await deps.repos.providers.existsByName(body.name, provider.id)) {
						throw ApiError.conflict(`provider name "${body.name}" is already taken`);
					}
				}
				const updated = await deps.repos.providers.update(provider.id, {
					...(body.name !== undefined ? { name: body.name } : {}),
					...(body.api !== undefined ? { api: body.api } : {}),
					...(body.baseUrl !== undefined ? { baseUrl: body.baseUrl } : {}),
					...(body.enabled !== undefined ? { enabled: body.enabled } : {}),
					...(body.apiKey !== undefined ? { apiKeyCipher: deps.vault.encrypt(body.apiKey) } : {}),
				});
				if (updated === undefined) throw ApiError.internal("failed to update provider");
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.provider.update",
					resourceType: "provider",
					resourceId: updated.id,
					payload: { name: updated.name, apiKeyRotated: body.apiKey !== undefined },
				});
				return providerDto(updated, deps.vault.mask(updated.apiKeyCipher));
			},
		);

		app.delete(
			"/providers/:id",
			{ preHandler: idempotencyPreHandler(deps.idempotency, { required: false }) },
			async (request, reply) => {
				const actor = requireAdmin(request);
				const params = request.params as { id: string };
				const provider = await findProviderById(deps, parseUuidParam(params.id, "provider id"));
				const modelCount = await deps.repos.providers.countModels(provider.id);
				if (modelCount > 0) {
					throw ApiError.conflict(`provider still has ${modelCount} model(s); delete or reassign them first`, {
						modelCount,
					});
				}
				await deps.repos.providers.delete(provider.id);
				await writeAudit(deps.repos.audits, {
					actorId: actor.id,
					action: "admin.provider.delete",
					resourceType: "provider",
					resourceId: provider.id,
					payload: { name: provider.name },
				});
				return reply.code(204).send();
			},
		);

		app.post("/providers/:id/test", async (request) => {
			requireAdmin(request);
			const params = request.params as { id: string };
			const provider = await findProviderById(deps, parseUuidParam(params.id, "provider id"));
			const apiKey = deps.vault.decrypt(provider.apiKeyCipher);
			const modelIds = await deps.repos.providers.listModelIds(provider.id, 10);
			return testProviderConnectivity(providerApiOf(provider), provider.baseUrl, apiKey, modelIds);
		});

		// 网关模式收敛：把桌面按人供应商（desktop:*）下的模型迁到一个共享网关供应商，
		// 桌面供应商保留为空凭证壳（可再被 cleanup 清理）。目标重复 modelId 的桌面副本直接删除。
		app.post("/providers/merge-desktop", async (request) => {
			const actor = requireAdmin(request);
			const body = request.body as { targetProviderId?: string } | undefined;
			const targetId = body?.targetProviderId;
			if (typeof targetId !== "string" || targetId.length === 0) {
				throw ApiError.validation("targetProviderId required");
			}
			const target = await findProviderById(deps, targetId);
			if (target.name.startsWith("desktop:")) {
				throw ApiError.validation("target must be a shared/manual provider, not desktop:*");
			}
			const all = await deps.repos.models.listAllWithProvider();
			const targetModelIds = new Set(
				all.filter((row) => row.providerName === target.name).map((row) => row.model.modelId),
			);
			let moved = 0;
			let deduped = 0;
			let touchedProviders = 0;
			const desktopNames = new Set(
				(await deps.repos.providers.list()).filter((p) => p.name.startsWith("desktop:")).map((p) => p.name),
			);
			for (const row of all) {
				if (!desktopNames.has(row.providerName ?? "")) continue;
				if (targetModelIds.has(row.model.modelId)) {
					await deps.repos.models.delete(row.model.id);
					deduped += 1;
				} else {
					await deps.repos.models.setProvider(row.model.id, target.id);
					targetModelIds.add(row.model.modelId);
					moved += 1;
				}
				touchedProviders += 1;
			}
			await writeAudit(deps.repos.audits, {
				actorId: actor.id,
				action: "admin.provider.merge_desktop",
				resourceType: "provider",
				resourceId: target.id,
				payload: { target: target.name, moved, deduped },
			});
			return { ok: true, target: target.name, moved, deduped, desktopModelsProcessed: touchedProviders };
		});

		// 清理空的桌面按人供应商（合并后/同步收敛后留下的凭证壳或失效残留，如 example.invalid）。
		// 仍挂有模型的桌面供应商不动（避免误删在用目录）。
		app.post("/providers/cleanup-auto", async (request) => {
			const actor = requireAdmin(request);
			const rows = await deps.repos.providers.list();
			const deleted: string[] = [];
			for (const provider of rows) {
				if (!provider.name.startsWith("desktop:")) continue;
				if ((await deps.repos.providers.countModels(provider.id)) > 0) continue;
				await deps.repos.providers.delete(provider.id);
				deleted.push(provider.name);
			}
			await writeAudit(deps.repos.audits, {
				actorId: actor.id,
				action: "admin.provider.cleanup_auto",
				resourceType: "provider",
				resourceId: null,
				payload: { deleted },
			});
			return { ok: true, deleted };
		});
	};
}
