// 发布状态变更 → 通知桌面 backend（市场条目/权限快照即时同步）。
// 桌面 backend 不可达时静默忽略（桌面侧仍有拉取式同步兜底）。
export function notifyDesktopAppsChanged(reason: string): void {
	const base = (process.env.NB_DESKTOP_BACKEND_URL ?? "").trim().replace(/\/+$/, "");
	if (base === "") return;
	const url = `${base.endsWith("/api") ? base : `${base}/api`}/nexbuild/apps-changed`;
	const token = process.env.NB_DESKTOP_SYNC_TOKEN ?? "";
	void fetch(url, {
		method: "POST",
		headers: { "content-type": "application/json", "X-Internal-Token": token },
		body: JSON.stringify({ reason }),
		signal: AbortSignal.timeout(8_000),
	}).catch(() => undefined);
}
