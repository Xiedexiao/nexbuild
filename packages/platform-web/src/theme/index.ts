// Shared antd theme. CSS variables in styles/theme.css mirror these values.
import type { ThemeConfig } from "antd";
import { theme as antdTheme } from "antd";
import type { EffectiveTheme } from "./mode";
import { useThemeMode } from "./mode";

export const BRAND = {
	indigo: "#0070f3",
	indigoSoft: "#3291ff",
	gradient: "#0070f3",
	pageBg: "#0a0a0a",
	cardBg: "#111111",
} as const;

const SHARED_TOKENS = {
	colorPrimary: BRAND.indigo,
	colorInfo: BRAND.indigo,
	borderRadius: 8,
	borderRadiusLG: 12,
	borderRadiusSM: 6,
	fontFamily:
		'"Geist", "Geist Sans", -apple-system, BlinkMacSystemFont, "Segoe UI", "PingFang SC", "Microsoft YaHei", Arial, sans-serif',
	fontFamilyCode: '"Geist Mono", "JetBrains Mono", ui-monospace, "SFMono-Regular", Menlo, Consolas, monospace',
	fontSize: 14,
	controlHeight: 36,
	controlHeightSM: 30,
	controlHeightLG: 42,
	wireframe: false,
	controlOutline: "rgba(0, 112, 243, 0.16)",
} as const;

const DARK_TOKENS = {
	colorPrimary: "#3291ff",
	colorInfo: "#3291ff",
	colorSuccess: "#4cca8a",
	colorWarning: "#f2b84b",
	colorError: "#ff6b61",
	colorLink: "#69aaff",
	colorLinkHover: "#9bc4ff",
	colorBgLayout: "#0a0a0a",
	colorBgContainer: "#111111",
	colorBgElevated: "#171717",
	colorBgSpotlight: "#242424",
	colorBorder: "rgba(255, 255, 255, 0.12)",
	colorBorderSecondary: "rgba(255, 255, 255, 0.09)",
	colorText: "#ededed",
	colorTextSecondary: "#b3b3b3",
	colorTextTertiary: "#8f8f8f",
	colorTextQuaternary: "#666666",
	boxShadowSecondary: "0 12px 32px rgba(0, 0, 0, 0.45)",
} as const;

const LIGHT_TOKENS = {
	colorSuccess: "#16794c",
	colorWarning: "#a15c00",
	colorError: "#d92d20",
	colorLink: "#0070f3",
	colorLinkHover: "#3291ff",
	colorBgLayout: "#fafafa",
	colorBgContainer: "#ffffff",
	colorBgElevated: "#ffffff",
	colorBgSpotlight: "#171717",
	colorBorder: "rgba(0, 0, 0, 0.1)",
	colorBorderSecondary: "rgba(0, 0, 0, 0.08)",
	colorText: "#171717",
	colorTextSecondary: "#4d4d4d",
	colorTextTertiary: "#666666",
	colorTextQuaternary: "#8a8a8a",
	boxShadowSecondary: "0 12px 32px rgba(0, 0, 0, 0.12)",
} as const;

const DARK_COMPONENTS: ThemeConfig["components"] = {
	Button: {
		fontWeight: 500,
		primaryShadow: "none",
		defaultBg: "#111111",
		defaultBorderColor: "rgba(255, 255, 255, 0.14)",
		defaultColor: "#ededed",
	},
	Card: { colorBgContainer: "#111111", headerBg: "transparent" },
	Table: {
		headerBg: "#0f0f0f",
		headerColor: "#b3b3b3",
		headerSplitColor: "transparent",
		borderColor: "rgba(255, 255, 255, 0.09)",
		rowHoverBg: "#171717",
		colorBgContainer: "#111111",
	},
	Layout: { bodyBg: "#0a0a0a", headerBg: "#0a0a0a", headerHeight: 60, siderBg: "#0a0a0a", triggerBg: "#171717" },
	Menu: {
		darkItemBg: "transparent",
		darkSubMenuItemBg: "transparent",
		darkPopupBg: "#171717",
		darkItemColor: "#b3b3b3",
		darkItemHoverColor: "#ededed",
		darkItemSelectedBg: "rgba(50, 145, 255, 0.13)",
		darkItemSelectedColor: "#69aaff",
		itemBorderRadius: 8,
	},
	Tabs: { inkBarColor: "#3291ff", itemSelectedColor: "#ededed", itemHoverColor: "#ededed", itemColor: "#8f8f8f" },
	Tag: { defaultBg: "rgba(255, 255, 255, 0.05)", defaultColor: "#b3b3b3" },
	Segmented: { itemSelectedBg: "#292929", itemSelectedColor: "#ededed", trackBg: "#0f0f0f" },
	Input: { activeBg: "#111111", hoverBg: "#111111" },
	Collapse: { headerBg: "transparent", contentBg: "transparent" },
	Modal: { contentBg: "#111111", headerBg: "transparent" },
	Statistic: { titleFontSize: 13 },
	Alert: { colorInfoBg: "rgba(50, 145, 255, 0.1)", colorInfoBorder: "rgba(50, 145, 255, 0.28)" },
	Popover: { colorBgElevated: "#171717" },
	Dropdown: { colorBgElevated: "#171717" },
	Select: { optionSelectedBg: "rgba(50, 145, 255, 0.13)" },
};

const LIGHT_COMPONENTS: ThemeConfig["components"] = {
	Button: { fontWeight: 500, primaryShadow: "none" },
	Card: { colorBgContainer: "#ffffff", headerBg: "transparent" },
	Table: {
		headerBg: "#fafafa",
		headerColor: "#4d4d4d",
		headerSplitColor: "transparent",
		borderColor: "rgba(0, 0, 0, 0.08)",
		rowHoverBg: "#fafafa",
		colorBgContainer: "#ffffff",
	},
	Layout: { bodyBg: "#fafafa", headerBg: "#ffffff", headerHeight: 60, siderBg: "#ffffff", triggerBg: "#f5f5f5" },
	Menu: {
		itemBg: "transparent",
		subMenuItemBg: "transparent",
		itemColor: "#4d4d4d",
		itemHoverColor: "#171717",
		itemSelectedBg: "rgba(0, 112, 243, 0.08)",
		itemSelectedColor: "#0070f3",
		itemBorderRadius: 8,
	},
	Tabs: { inkBarColor: "#0070f3", itemSelectedColor: "#171717", itemColor: "#666666" },
	Tag: { defaultBg: "rgba(0, 0, 0, 0.035)", defaultColor: "#4d4d4d" },
	Collapse: { headerBg: "transparent", contentBg: "transparent" },
	Statistic: { titleFontSize: 13 },
	Alert: { colorInfoBg: "rgba(0, 112, 243, 0.07)", colorInfoBorder: "rgba(0, 112, 243, 0.24)" },
	Select: { optionSelectedBg: "rgba(0, 112, 243, 0.08)" },
};

export function buildNbTheme(effective: EffectiveTheme): ThemeConfig {
	return effective === "dark"
		? { algorithm: antdTheme.darkAlgorithm, token: { ...SHARED_TOKENS, ...DARK_TOKENS }, components: DARK_COMPONENTS }
		: {
				algorithm: antdTheme.defaultAlgorithm,
				token: { ...SHARED_TOKENS, ...LIGHT_TOKENS },
				components: LIGHT_COMPONENTS,
			};
}

export const nbThemeDark: ThemeConfig = buildNbTheme("dark");
export const nbThemeLight: ThemeConfig = buildNbTheme("light");
/** @deprecated use useNbTheme() so the provider follows the theme-mode store. */
export const nbTheme: ThemeConfig = nbThemeDark;

export function useNbTheme(): ThemeConfig {
	const { effective } = useThemeMode();
	return buildNbTheme(effective);
}
