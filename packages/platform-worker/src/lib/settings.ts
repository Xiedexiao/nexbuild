// Platform settings loaded from nb_settings, merged over the frozen defaults. The worker re-reads
// settings at startup, on nb:settings notifications, and per preview-reaper tick so admin changes
// take effect without a restart (architecture §9).
import {
	asGenerationModelSource,
	DEFAULT_SETTINGS,
	type PlatformSettings,
	SETTINGS_KEYS,
	type SettingsKey,
} from "@nexbuild/platform-shared";
import { settings } from "@nexbuild/platform-shared/schema";
import type { Db } from "./db.ts";

const BOOLEAN_KEYS: ReadonlySet<SettingsKey> = new Set([
	"registration_enabled",
	"user_model_selection_enabled",
	"preview_smoke_enabled",
	"turn_end_build_gate",
	"turn_end_visual_review",
	"turn_end_visual_polish",
	"rsi_enabled",
	"rsi_auto_promote",
]);
const NUMBER_KEYS: ReadonlySet<SettingsKey> = new Set([
	"generation_concurrency",
	"max_active_turns_per_user",
	"max_active_previews_per_user",
	"max_active_previews_total",
	"preview_idle_timeout_minutes",
	"preview_port_min",
	"preview_port_max",
	"release_port_min",
	"release_port_max",
	"turn_end_build_timeout_minutes",
	"rsi_canary_percent",
	"rsi_min_cases",
]);

function isSettingsKey(key: string): key is SettingsKey {
	return (SETTINGS_KEYS as readonly string[]).includes(key);
}

function coerce(key: SettingsKey, value: unknown): unknown {
	if (BOOLEAN_KEYS.has(key)) {
		if (typeof value === "boolean") return value;
		if (typeof value === "number") return value !== 0;
		if (typeof value === "string") return value === "true" || value === "1";
		return undefined;
	}
	if (NUMBER_KEYS.has(key)) {
		const num = typeof value === "number" ? value : Number.parseInt(String(value), 10);
		return Number.isFinite(num) ? num : undefined;
	}
	if (typeof value === "string") return value;
	if (value === null || value === undefined) return undefined;
	return String(value);
}

export async function loadSettings(db: Db): Promise<PlatformSettings> {
	const merged: PlatformSettings = { ...DEFAULT_SETTINGS };
	const rows = await db.select().from(settings);
	for (const row of rows) {
		if (!isSettingsKey(row.key)) continue;
		const value = coerce(row.key, row.value);
		if (value === undefined) continue;
		(merged as unknown as Record<string, unknown>)[row.key] = value;
	}
	merged.generation_concurrency = Math.max(1, Math.min(32, Math.trunc(merged.generation_concurrency)));
	// Unknown/legacy strings (corrupt row, future enum) fall back to the frozen default source.
	merged.generation_model_source = asGenerationModelSource(merged.generation_model_source);
	return merged;
}
