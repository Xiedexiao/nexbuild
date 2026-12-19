// Generation model source helpers for the control plane: the admin console setting
// generation_model_source decides whether per-user desktop catalogs (desktop:<username>) may serve
// generation at all, and the legacy NB_MODEL_PRIORITY environment only orders providers inside the
// "current" source. GET /models, the conversation DTO and select-model all resolve through here so
// the UI and the worker agree on the effective model.
import {
	type GenerationModelSource,
	type ModelOptionDto,
	modelSourceAllowsProvider,
	type PlatformSettings,
} from "@nexbuild/platform-shared";
import type { ModelWithProvider } from "../repos/types.ts";
import { modelOptionDto } from "./dto.ts";

export type ModelPriority = "user" | "gateway";

/**
 * Legacy provider priority (NB_MODEL_PRIORITY): "user" = desktop catalog first then shared
 * providers, "gateway" = shared providers first then desktop. Only consulted under the "current"
 * source; "admin" ignores desktop catalogs entirely.
 */
export function modelPriorityFromEnv(env: NodeJS.ProcessEnv = process.env): ModelPriority {
	return env.NB_MODEL_PRIORITY?.trim() === "gateway" ? "gateway" : "user";
}

/** Enabled provider/model rows the current source allows, in repository order. */
export function visibleModelRows(
	settings: Pick<PlatformSettings, "generation_model_source">,
	rows: readonly ModelWithProvider[],
): ModelWithProvider[] {
	return rows.filter((row) => modelSourceAllowsProvider(settings.generation_model_source, row.providerName));
}

export function isModelRowAllowed(
	settings: Pick<PlatformSettings, "generation_model_source">,
	providerName: string,
): boolean {
	return modelSourceAllowsProvider(settings.generation_model_source, providerName);
}

/**
 * Effective model without an explicit conversation selection: mirrors the worker's resolveModel
 * fallback chain (default first within the source, then the priority-selected provider). Returns
 * undefined when no enabled model is allowed by the source (admin mode with only desktop catalogs).
 */
export function pickEffectiveModel(
	rows: readonly ModelWithProvider[],
	source: GenerationModelSource,
	priority: ModelPriority,
	desktopName: string | null,
): ModelWithProvider | undefined {
	const allowed = rows.filter((row) => modelSourceAllowsProvider(source, row.providerName));
	const isGateway = (row: { providerName: string }): boolean => !row.providerName.startsWith("desktop:");
	const gateway = allowed.find((row) => isGateway(row) && row.model.isDefault) ?? allowed.find(isGateway);
	const desktop = desktopName !== null ? allowed.find((row) => row.providerName === desktopName) : undefined;
	const preferred = priority === "user" ? (desktop ?? gateway) : (gateway ?? desktop);
	return preferred ?? allowed.find((row) => row.model.isDefault) ?? allowed[0];
}

/** DTO for a conversation's effective model; null when the source allows no enabled model. */
export function effectiveModelOption(
	rows: readonly ModelWithProvider[],
	source: GenerationModelSource,
	priority: ModelPriority,
	desktopName: string | null,
): ModelOptionDto | null {
	const picked = pickEffectiveModel(rows, source, priority, desktopName);
	return picked === undefined ? null : modelOptionDto(picked.model, picked.providerName);
}
