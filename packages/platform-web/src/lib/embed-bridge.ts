// 桌面桥接客户端（QWebChannel，跨侧契约 3）。
// 桌面注入 qwebchannel.js + bootstrap，就绪后 window.__BZCLAW__ 为 QWebChannel
// 暴露的控制器对象并派发 bzclaw-ready。独立站（无桥接）全部 no-op/fallback。
import { isEmbed } from "./embed";

export interface DesktopBridge {
	employeeId: string;
	theme: string;
	locale: string;
	modelsJson: string;
	currentModelKey: string;
	openExternal(url: string): void;
	/** 嵌入态在桌面内部打开 NexBuild 应用（物化工作台页签） */
	openApp(slug: string): void;
	notify(level: string, text: string): void;
	title(text: string): void;
	authExpired(): void;
	/** 当前会话 JWT（属性读取=同步 RPC，页面加载后立即可用，避免信号时序丢失） */
	sessionToken: string;
	pageReady(): void;
	appChanged(): void;
	modelsUpdated: { connect(cb: (json: string) => void): void };
	authToken: { connect(cb: (token: string) => void): void };
}

export function getBridge(): DesktopBridge | null {
	if (typeof window === "undefined") return null;
	return (window as unknown as { __BZCLAW__?: DesktopBridge }).__BZCLAW__ ?? null;
}

export function onBridgeReady(cb: (b: DesktopBridge) => void): () => void {
	const existing = getBridge();
	if (existing !== null) {
		cb(existing);
		return () => undefined;
	}
	const handler = (): void => {
		const b = getBridge();
		if (b !== null) cb(b);
	};
	window.addEventListener("bzclaw-ready", handler);
	return () => window.removeEventListener("bzclaw-ready", handler);
}

// 跨侧契约 4：embed 内新窗口语义=系统浏览器；独立站保留 window.open。
export function openExternal(url: string): void {
	const b = getBridge();
	if (b !== null && isEmbed()) b.openExternal(url);
	else window.open(url, "_blank", "noopener");
}

// 发布/审核成功 → 通知桌面立即同步技能列表（独立站 no-op）。
export function notifyAppChanged(): void {
	getBridge()?.appChanged();
}

/** 嵌入态在桌面内部打开 NexBuild 应用（桌面物化工作台页签）；成功返回 true。
 *  非嵌入态 / 无桥接 / 桌面未物化（openApp 返回 false）时返回 false，由调用方回退。 */
export function openAppInDesktop(slug: string): boolean {
	const b = getBridge();
	if (b !== null && isEmbed() && typeof b.openApp === "function") {
		try {
			b.openApp(slug);
			return true;
		} catch {
			return false;
		}
	}
	return false;
}
