// 嵌入模式识别（桌面 BZClaw WebEngineView 嵌入，跨侧契约 2）。
// 双信号：① 桌面在入口 URL 追加 ?embed=1（HashRouter 下 SPA 导航只改 hash，
// query 全程保留）；② 桥接对象存在（query 意外丢失时的兜底信号）。
// 独立站访问两信号皆无 → false，全部适配不生效，零回归。
export function isEmbed(): boolean {
	if (typeof window === "undefined") return false;
	if (new URLSearchParams(window.location.search).get("embed") === "1") return true;
	return (window as unknown as { __BZCLAW__?: unknown }).__BZCLAW__ !== undefined;
}
