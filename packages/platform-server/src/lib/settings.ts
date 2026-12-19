// Platform settings (nb_settings): 5s in-memory cache, zod-validated updates,
// SETTINGS_CHANNEL publish so workers re-tune concurrency immediately (§9).
// The store talks to the injectable SettingsRepo + a publish surface (no direct db/ioredis).
import {
	DEFAULT_SETTINGS,
	GENERATION_MODEL_SOURCES,
	type PlatformSettings,
	SETTINGS_CHANNEL,
	SETTINGS_KEYS,
	type SettingsKey,
} from "@nexbuild/platform-shared";
import { z } from "zod";
import type { SettingsRepo } from "../repos/types.ts";

/** Per-key value validation (also used to sanitize values read from the DB). */
export const SETTINGS_VALUE_SCHEMAS: { [K in SettingsKey]: z.ZodType<PlatformSettings[K]> } = {
	registration_enabled: z.boolean(),
	user_model_selection_enabled: z.boolean(),
	// 生成模型来源：current=当前模式（桌面按人目录参与）、admin=只用管理台配置的模型。
	generation_model_source: z.enum(GENERATION_MODEL_SOURCES),
	// 1-16 per ws5-web-admin.md ruling (orchestrator, 2026-09-15).
	generation_concurrency: z.number().int().min(1).max(16),
	// 1-32: per-user active-turn cap, admin-configurable. Upper bound kept in the same order of
	// magnitude as the generation lane scale so a raised quota cannot outrun worker capacity.
	max_active_turns_per_user: z.number().int().min(1).max(32),
	max_active_previews_per_user: z.number().int().min(0).max(100),
	// 全平台活跃预览总上限（所有用户合计）；0 = 不限制，上限 10000（单节点物理容量由端口段
	// 设置决定，多节点部署按节点数放大）。
	max_active_previews_total: z.number().int().min(0).max(10000),
	preview_idle_timeout_minutes: z.number().int().min(1).max(1440),
	// 预览与发布（process 模式）端口段：管理端可调大以提升单节点容量；跨键重叠校验见
	// validateSettingsConsistency（仅限单键的 zod 校验无法表达“两段不重叠”）。
	preview_port_min: z.number().int().min(1024).max(65535),
	preview_port_max: z.number().int().min(1024).max(65535),
	release_port_min: z.number().int().min(1024).max(65535),
	release_port_max: z.number().int().min(1024).max(65535),
	// 预览就绪后的 Playwright 冒烟检查；关闭仅跳过检查，不影响预览可用性。
	preview_smoke_enabled: z.boolean(),
	platform_public_url: z.string().min(1).max(512),
	default_template_key: z.string().min(1).max(64),
	// F4: when false, GET /gallery answers [] regardless of published public projects.
	gallery_enabled: z.boolean(),
	// 轮末编译门：worker 每轮收尾读取；timeout 上限 20 分钟对齐发布管线的 NPM_BUILD_TIMEOUT 量级，
	// 避免单轮收尾被坏构建长时间占用工作区锁。
	turn_end_build_gate: z.boolean(),
	turn_end_build_timeout_minutes: z.number().int().min(1).max(20),
	turn_end_visual_review: z.boolean(),
	turn_end_visual_polish: z.boolean(),
	// 方向 F：应用 5xx 错误率告警阈值（%），窗口内 ≥ MIN_ALERT_REQUESTS 次访问才评估。
	app_error_rate_alert_percent: z.number().int().min(1).max(100),
	// RSI 飞轮：总开关、自动晋升、评估模型行 id、灰度百分比、最少评估 case 数。
	rsi_enabled: z.boolean(),
	rsi_auto_promote: z.boolean(),
	rsi_eval_model_id: z.string().max(128),
	rsi_canary_percent: z.number().int().min(0).max(100),
	rsi_min_cases: z.number().int().min(1).max(50),
};

export function isSettingsKey(key: string): key is SettingsKey {
	return (SETTINGS_KEYS as readonly string[]).includes(key);
}

export type SettingsPatchResult =
	| { ok: true; values: Partial<PlatformSettings> }
	| { ok: false; issues: { path: string; message: string }[] };

/** Pure validation of an admin settings patch: unknown keys and wrong value types are rejected. */
export function validateSettingsPatch(patch: Record<string, unknown>): SettingsPatchResult {
	const issues: { path: string; message: string }[] = [];
	const values: Partial<PlatformSettings> = {};
	for (const [key, value] of Object.entries(patch)) {
		if (!isSettingsKey(key)) {
			issues.push({ path: key, message: "unknown settings key" });
			continue;
		}
		const result = SETTINGS_VALUE_SCHEMAS[key].safeParse(value);
		if (!result.success) {
			for (const issue of result.error.issues) {
				issues.push({ path: key, message: issue.message });
			}
			continue;
		}
		(values as unknown as Record<string, unknown>)[key] = result.data;
	}
	if (issues.length > 0) return { ok: false, issues };
	return { ok: true, values };
}

/**
 * Cross-key consistency for a MERGED settings view (current values + patch): every range is ordered
 * and the preview/release port ranges do not overlap. Per-key bounds live in SETTINGS_VALUE_SCHEMAS;
 * this runs after merging so a patch that moves only one endpoint is still checked against the other.
 */
export function validateSettingsConsistency(merged: PlatformSettings): { path: string; message: string }[] {
	const issues: { path: string; message: string }[] = [];
	if (merged.preview_port_min > merged.preview_port_max) {
		issues.push({ path: "preview_port_min", message: "preview_port_min must be <= preview_port_max" });
	}
	if (merged.release_port_min > merged.release_port_max) {
		issues.push({ path: "release_port_min", message: "release_port_min must be <= release_port_max" });
	}
	if (merged.preview_port_min <= merged.release_port_max && merged.release_port_min <= merged.preview_port_max) {
		issues.push({ path: "preview_port_min", message: "preview and release port ranges must not overlap" });
	}
	return issues;
}

/** Merge raw setting rows over DEFAULT_SETTINGS; corrupt/unknown rows keep the default. */
export function mergeSettings(rows: { key: string; value: unknown }[]): PlatformSettings {
	const merged: PlatformSettings = { ...DEFAULT_SETTINGS };
	for (const row of rows) {
		if (!isSettingsKey(row.key)) continue;
		const result = SETTINGS_VALUE_SCHEMAS[row.key].safeParse(row.value);
		if (!result.success) continue;
		(merged as unknown as Record<string, unknown>)[row.key] = result.data;
	}
	return merged;
}

export interface SettingsStore {
	/** Merged view: DEFAULT_SETTINGS overridden by DB rows (5s cache). */
	get(): Promise<PlatformSettings>;
	/** Upsert keys, invalidate the cache, PUBLISH nb:settings, return the merged view. */
	update(patch: Partial<PlatformSettings>, updatedBy: string | null): Promise<PlatformSettings>;
	/**
	 * Drop the in-memory cache without publishing. Called when ANOTHER replica published a change:
	 * `update()` only clears the local cache, so without this every other replica keeps answering
	 * stale values for up to ttlMs — which for `registration_enabled` means a security switch stays
	 * open for 5 seconds after an admin closes it.
	 */
	invalidate(): void;
}

export interface SettingsPublisher {
	publish(channel: string, message: string): Promise<unknown>;
}

export interface SettingsStoreOptions {
	ttlMs?: number;
	/** Injectable clock (tests). */
	now?: () => number;
}

export function createSettingsStore(
	repo: SettingsRepo,
	publisher: SettingsPublisher,
	options: SettingsStoreOptions = {},
): SettingsStore {
	const ttlMs = options.ttlMs ?? 5000;
	const now = options.now ?? Date.now;
	let cached: PlatformSettings | null = null;
	let cachedAt = 0;

	async function load(): Promise<PlatformSettings> {
		return mergeSettings(await repo.readAll());
	}

	return {
		async get(): Promise<PlatformSettings> {
			const current = now();
			if (cached !== null && current - cachedAt < ttlMs) return cached;
			cached = await load();
			cachedAt = now();
			return cached;
		},
		async update(patch: Partial<PlatformSettings>, updatedBy: string | null): Promise<PlatformSettings> {
			const entries = Object.entries(patch) as [SettingsKey, unknown][];
			await repo.upsertMany(entries.map(([key, value]) => ({ key, value, updatedBy })));
			cached = null;
			cachedAt = 0;
			await publisher.publish(
				SETTINGS_CHANNEL,
				JSON.stringify({ keys: entries.map(([key]) => key), updatedAt: new Date().toISOString() }),
			);
			return this.get();
		},
		invalidate(): void {
			cached = null;
			cachedAt = 0;
		},
	};
}
