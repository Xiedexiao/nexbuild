// Drizzle/pg repositories: providers, models (with default-flag transactions), templates.
import {
	type ModelRow,
	models,
	type ProviderRow,
	providers,
	type TemplateRow,
	templates,
} from "@nexbuild/platform-shared/schema";
import { and, asc, eq, ne, sql } from "drizzle-orm";
import type { Db } from "../deps.ts";
import type {
	CreateModelInput,
	CreateProviderInput,
	CreateTemplateInput,
	ModelsRepo,
	ModelWithProvider,
	ProvidersRepo,
	TemplatesRepo,
} from "./types.ts";

function modelWithProviderSelect(db: Db) {
	return db
		.select({
			model: models,
			providerName: providers.name,
			providerApi: providers.api,
			providerBaseUrl: providers.baseUrl,
			providerKeyCipher: providers.apiKeyCipher,
		})
		.from(models)
		.innerJoin(providers, eq(models.providerId, providers.id));
}

export function createPgProviders(db: Db): ProvidersRepo {
	return {
		async list(): Promise<ProviderRow[]> {
			return db.select().from(providers).orderBy(asc(providers.name));
		},
		async findById(id) {
			const [row] = await db.select().from(providers).where(eq(providers.id, id)).limit(1);
			return row;
		},
		async existsByName(name, excludeId) {
			const conditions = [eq(providers.name, name)];
			if (excludeId !== undefined) conditions.push(ne(providers.id, excludeId));
			const [row] = await db
				.select({ id: providers.id })
				.from(providers)
				.where(and(...conditions))
				.limit(1);
			return row !== undefined;
		},
		async create(input: CreateProviderInput): Promise<ProviderRow> {
			const now = new Date();
			const [row] = await db
				.insert(providers)
				.values({ ...input, createdAt: now, updatedAt: now })
				.returning();
			if (row === undefined) throw new Error("failed to insert provider");
			return row;
		},
		async update(id, patch) {
			const [row] = await db
				.update(providers)
				.set({ ...patch, updatedAt: new Date() })
				.where(eq(providers.id, id))
				.returning();
			return row;
		},
		async delete(id) {
			const rows = await db.delete(providers).where(eq(providers.id, id)).returning({ id: providers.id });
			return rows.length > 0;
		},
		async countModels(providerId) {
			const [row] = await db
				.select({ value: sql<number>`count(*)::int` })
				.from(models)
				.where(eq(models.providerId, providerId));
			return row?.value ?? 0;
		},
		async listModelIds(providerId, limit) {
			const rows = await db
				.select({ modelId: models.modelId })
				.from(models)
				.where(eq(models.providerId, providerId))
				.limit(limit);
			return rows.map((row) => row.modelId);
		},
	};
}

export function createPgModels(db: Db): ModelsRepo {
	return {
		async findWithProvider(id): Promise<ModelWithProvider | undefined> {
			const [row] = await modelWithProviderSelect(db).where(eq(models.id, id)).limit(1);
			return row;
		},
		async listAllWithProvider() {
			return modelWithProviderSelect(db).orderBy(asc(providers.name), asc(models.displayName));
		},
		async listEnabledWithProvider() {
			return modelWithProviderSelect(db)
				.where(and(eq(models.enabled, true), eq(providers.enabled, true)))
				.orderBy(asc(providers.name), asc(models.displayName));
		},
		async existsByProviderAndModelId(providerId, modelId, excludeId) {
			const conditions = [eq(models.providerId, providerId), eq(models.modelId, modelId)];
			if (excludeId !== undefined) conditions.push(ne(models.id, excludeId));
			const [row] = await db
				.select({ id: models.id })
				.from(models)
				.where(and(...conditions))
				.limit(1);
			return row !== undefined;
		},
		async createWithDefault(input: CreateModelInput): Promise<ModelRow> {
			const now = new Date();
			return db.transaction(async (tx) => {
				if (input.isDefault) {
					await tx.update(models).set({ isDefault: false }).where(eq(models.isDefault, true));
				}
				const [row] = await tx
					.insert(models)
					.values({
						id: input.id,
						providerId: input.providerId,
						modelId: input.modelId,
						displayName: input.displayName,
						contextWindow: input.contextWindow,
						params: input.params ?? {},
						enabled: input.enabled,
						isDefault: input.isDefault,
						createdAt: now,
						updatedAt: now,
					})
					.returning();
				if (row === undefined) throw new Error("failed to insert model");
				return row;
			});
		},
		async updateWithDefault(id, patch) {
			return db.transaction(async (tx) => {
				if (patch.isDefault === true) {
					await tx
						.update(models)
						.set({ isDefault: false })
						.where(and(eq(models.isDefault, true), ne(models.id, id)));
				}
				const [row] = await tx
					.update(models)
					.set({ ...patch, updatedAt: new Date() })
					.where(eq(models.id, id))
					.returning();
				return row;
			});
		},
		async delete(id) {
			const rows = await db.delete(models).where(eq(models.id, id)).returning({ id: models.id });
			return rows.length > 0;
		},
		async setProvider(id, providerId) {
			const [row] = await db
				.update(models)
				.set({ providerId, updatedAt: new Date() })
				.where(eq(models.id, id))
				.returning();
			return row;
		},
		async setDefault(id): Promise<ModelRow | undefined> {
			return db.transaction(async (tx) => {
				await tx
					.update(models)
					.set({ isDefault: false })
					.where(and(eq(models.isDefault, true), ne(models.id, id)));
				const [row] = await tx
					.update(models)
					.set({ isDefault: true, enabled: true, updatedAt: new Date() })
					.where(eq(models.id, id))
					.returning();
				return row;
			});
		},
	};
}

export function createPgTemplates(db: Db): TemplatesRepo {
	return {
		async list(): Promise<TemplateRow[]> {
			return db.select().from(templates).orderBy(asc(templates.key));
		},
		async findById(id) {
			const [row] = await db.select().from(templates).where(eq(templates.id, id)).limit(1);
			return row;
		},
		async findByKey(key) {
			const [row] = await db.select().from(templates).where(eq(templates.key, key)).limit(1);
			return row;
		},
		async isEmpty() {
			const [row] = await db.select({ id: templates.id }).from(templates).limit(1);
			return row === undefined;
		},
		async create(input: CreateTemplateInput): Promise<TemplateRow> {
			const now = new Date();
			const [row] = await db
				.insert(templates)
				.values({ ...input, version: 1, createdAt: now, updatedAt: now })
				.returning();
			if (row === undefined) throw new Error("failed to insert template");
			return row;
		},
		async update(id, patch) {
			const [row] = await db
				.update(templates)
				.set({ ...patch, updatedAt: new Date() })
				.where(eq(templates.id, id))
				.returning();
			return row;
		},
		async delete(id) {
			const rows = await db.delete(templates).where(eq(templates.id, id)).returning({ id: templates.id });
			return rows.length > 0;
		},
	};
}
