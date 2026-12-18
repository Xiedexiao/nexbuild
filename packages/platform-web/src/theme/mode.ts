// Theme mode store: dark / light / system(default). Persisted in localStorage; "system" follows
// prefers-color-scheme live. The effective theme drives both the antd ThemeConfig (theme/index.ts)
// and the CSS custom-property scheme via <html data-theme="dark|light"> (styles/theme.css).
// main.tsx calls initTheme() once before render; index.html sets data-theme pre-paint to avoid FOUC.
import { useSyncExternalStore } from "react";
import { isEmbed } from "../lib/embed";
import { onBridgeReady } from "../lib/embed-bridge";

export type ThemeMode = "dark" | "light" | "system";
export type EffectiveTheme = "dark" | "light";

export const THEME_STORAGE_KEY = "nexbuild-theme-mode";
const MEDIA_QUERY = "(prefers-color-scheme: dark)";

const listeners = new Set<() => void>();

function emit(): void {
	for (const listener of listeners) listener();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	return () => {
		listeners.delete(listener);
	};
}

export function getThemeMode(): ThemeMode {
	try {
		const raw = localStorage.getItem(THEME_STORAGE_KEY);
		return raw === "dark" || raw === "light" ? raw : "system";
	} catch {
		return "system";
	}
}

export function systemPrefersDark(): boolean {
	return typeof window !== "undefined" && window.matchMedia(MEDIA_QUERY).matches;
}

export function getEffectiveTheme(): EffectiveTheme {
	const mode = getThemeMode();
	if (mode !== "system") return mode;
	return systemPrefersDark() ? "dark" : "light";
}

/** Keep <html data-theme> in sync — the CSS variable scheme keys off it. */
export function applyDataTheme(): void {
	document.documentElement.setAttribute("data-theme", getEffectiveTheme());
}

export function setThemeMode(mode: ThemeMode): void {
	try {
		if (mode === "system") localStorage.removeItem(THEME_STORAGE_KEY);
		else localStorage.setItem(THEME_STORAGE_KEY, mode);
	} catch {
		// private mode / storage disabled — session-only choice
	}
	applyDataTheme();
	emit();
}

/** One-time wiring: system preference changes and cross-tab storage events re-apply + notify. */
export function initTheme(): void {
	applyDataTheme();
	// 嵌入适配：主题跟随桌面桥接（默认浅色），独立站保持原逻辑
	if (isEmbed()) {
		onBridgeReady((b) => {
			if (b.theme === "dark" || b.theme === "light") setThemeMode(b.theme);
		});
	}
	window.matchMedia(MEDIA_QUERY).addEventListener("change", () => {
		if (getThemeMode() === "system") {
			applyDataTheme();
			emit();
		}
	});
	window.addEventListener("storage", (event) => {
		if (event.key === THEME_STORAGE_KEY) {
			applyDataTheme();
			emit();
		}
	});
}

/** Reactive binding for components: current choice, resolved effective theme, and the setter. */
export function useThemeMode(): { mode: ThemeMode; effective: EffectiveTheme; setMode: typeof setThemeMode } {
	const mode = useSyncExternalStore(subscribe, getThemeMode, (): ThemeMode => "system");
	const effective = useSyncExternalStore(subscribe, getEffectiveTheme, (): EffectiveTheme => "dark");
	return { mode, effective, setMode: setThemeMode };
}
