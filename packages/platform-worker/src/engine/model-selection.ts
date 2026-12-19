// Pure model selection for a generation turn. Kept free of drizzle so the source/priority rules
// (admin-only source excludes desktop:* catalogs, explicit selection wins, RSI routing, default and
// first-enabled fallbacks) are unit-testable without a database.
import {
	DESKTOP_PROVIDER_PREFIX,
	type GenerationModelSource,
	modelSourceAllowsProvider,
} from "@nexbuild/platform-shared";
import type { ModelRow, ProviderRow } from "@nexbuild/platform-shared/schema";
import { type ModelOutcomeStat, orderCandidatesByPolicy, type RoutingPolicy } from "./model-policy.ts";

export interface ModelCandidate {
	model: ModelRow;
	provider: ProviderRow;
}

export interface ModelSelectionResult {
	candidate: ModelCandidate;
	/** true when an explicitly pending model was promoted to active this turn */
	promoted: boolean;
}

export interface SelectModelOptions {
	source: GenerationModelSource;
	priority: "user" | "gateway";
	ownerName: string;
	activeModelRowId: string | null;
	pendingModelRowId: string | null;
	/** RSI model_params_policy.routing (disabled → priority chain) */
	routing?: { policy: RoutingPolicy; stats: ReadonlyMap<string, ModelOutcomeStat> };
}

function isGateway(providerName: string): boolean {
	return !providerName.startsWith(DESKTOP_PROVIDER_PREFIX);
}

/**
 * Resolve which enabled provider/model row runs this turn.
 * Order: explicit pending → explicit active → RSI routing (when enabled) → priority chain
 * (desktop/shared per NB_MODEL_PRIORITY, default flag first) → any default → first enabled.
 * Under generation_model_source="admin" desktop:* rows are removed before every step, so a
 * previously selected desktop model silently falls back to the admin-configured default.
 */
export function selectModelCandidate(
	rows: readonly ModelCandidate[],
	options: SelectModelOptions,
): ModelSelectionResult | undefined {
	const allowed = rows.filter((row) => modelSourceAllowsProvider(options.source, row.provider.name));
	const byId = (modelRowId: string | null): ModelCandidate | undefined =>
		modelRowId === null ? undefined : allowed.find((row) => row.model.id === modelRowId);

	const pending = byId(options.pendingModelRowId);
	if (pending !== undefined) return { candidate: pending, promoted: true };
	const active = byId(options.activeModelRowId);
	if (active !== undefined) return { candidate: active, promoted: false };

	const routing = options.routing;
	if (routing?.policy.enabled === true) {
		const usable = allowed
			.filter(
				(row) =>
					isGateway(row.provider.name) ||
					(options.ownerName !== "" && row.provider.name === `${DESKTOP_PROVIDER_PREFIX}${options.ownerName}`),
			)
			.map((row) => ({ ...row, key: `${row.provider.name}/${row.model.modelId}` }));
		if (usable.length > 0) {
			const picked = orderCandidatesByPolicy(usable, routing.stats, routing.policy)[0];
			if (picked !== undefined) return { candidate: picked, promoted: false };
		}
	}

	const gateway =
		allowed.find((row) => isGateway(row.provider.name) && row.model.isDefault) ??
		allowed.find((row) => isGateway(row.provider.name));
	const desktop =
		options.ownerName !== ""
			? allowed.find((row) => row.provider.name === `${DESKTOP_PROVIDER_PREFIX}${options.ownerName}`)
			: undefined;
	const preferred = options.priority === "user" ? (desktop ?? gateway) : (gateway ?? desktop);
	if (preferred !== undefined) return { candidate: preferred, promoted: false };
	const def = allowed.find((row) => row.model.isDefault);
	if (def !== undefined) return { candidate: def, promoted: false };
	const fallback = allowed[0];
	return fallback === undefined ? undefined : { candidate: fallback, promoted: false };
}
