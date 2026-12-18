// Shared display helpers for the user web (WS4).
import { ApiError } from "../../api/client";

/** 项目状态 → 中文 + antd Tag 颜色。 */
export function projectStatusTag(status: string): { label: string; color: string } {
	switch (status) {
		case "draft":
			return { label: "草稿", color: "default" };
		case "generating":
			return { label: "生成中", color: "processing" };
		case "preview_ready":
			return { label: "可预览", color: "cyan" };
		case "published":
			return { label: "已发布", color: "success" };
		case "failed":
			return { label: "失败", color: "error" };
		case "archived":
			return { label: "已归档", color: "default" };
		default:
			return { label: status, color: "default" };
	}
}

/** 发布状态 → 中文 + antd Tag 颜色。 */
export function releaseStatusTag(state: string): { label: string; color: string } {
	switch (state) {
		case "building":
			return { label: "构建中", color: "processing" };
		case "pending_review":
			return { label: "待审核", color: "warning" };
		case "rejected":
			return { label: "已驳回", color: "error" };
		case "active":
			return { label: "线上", color: "success" };
		case "failed":
			return { label: "失败", color: "error" };
		case "superseded":
			return { label: "历史版本", color: "default" };
		case "offline":
			return { label: "已下线", color: "warning" };
		default:
			return { label: state, color: "default" };
	}
}

/** 可见性 → 中文 + antd Tag 颜色。 */
export function visibilityTag(visibility: string | null | undefined): { label: string; color: string } {
	return visibility === "public" ? { label: "公开", color: "green" } : { label: "私有", color: "default" };
}

/** node 制品运行时监管状态（F7）→ 中文 + antd Tag 颜色。 */
export function runtimeStateTag(state: string | null | undefined): { label: string; color: string } {
	switch (state) {
		case "running":
			return { label: "运行中", color: "success" };
		case "starting":
			return { label: "启动中", color: "processing" };
		case "failed":
			return { label: "运行失败", color: "error" };
		case "stopped":
			return { label: "已停止", color: "default" };
		default:
			return { label: "未托管", color: "default" };
	}
}

/** 制品类型 → 中文。 */
export function artifactKindLabel(kind: string | null | undefined): string {
	return kind === "node" ? "全栈应用" : "静态站";
}

/** 运行状态（run.state.changed / conversation.status 派生）→ 中文。 */
export function runStateLabel(state: string | null): string {
	switch (state) {
		case "queued":
			return "排队中";
		case "starting":
			return "正在启动";
		case "running":
			return "生成中";
		case "waiting_user":
			return "等待你的回复";
		case "preview_ready":
			return "预览就绪";
		case "succeeded":
			return "已完成";
		case "failed":
			return "失败";
		case "cancelled":
			return "已取消";
		default:
			return "空闲";
	}
}

/** 会话状态 → 中文。 */
export function conversationStatusLabel(status: string): string {
	switch (status) {
		case "idle":
			return "空闲";
		case "queued":
			return "排队中";
		case "running":
			return "生成中";
		case "waiting_user":
			return "等待交互";
		case "failed":
			return "失败";
		case "cancelled":
			return "已取消";
		default:
			return status;
	}
}

/** 从名称派生稳定的封面色相（0-359），用于卡片渐变封面占位。 */
export function coverHue(name: string): number {
	let hash = 0;
	for (let i = 0; i < name.length; i++) hash = (hash * 31 + name.charCodeAt(i)) % 359;
	return hash;
}

/** 相对时间：刚刚 / N 分钟前 / N 小时前 / N 天前 / 日期。 */
export function relativeTime(iso: string | null | undefined, now = Date.now()): string {
	if (!iso) return "—";
	const t = Date.parse(iso);
	if (Number.isNaN(t)) return "—";
	const diff = Math.max(0, now - t);
	const minute = 60_000;
	const hour = 60 * minute;
	const day = 24 * hour;
	if (diff < minute) return "刚刚";
	if (diff < hour) return `${Math.floor(diff / minute)} 分钟前`;
	if (diff < day) return `${Math.floor(diff / hour)} 小时前`;
	if (diff < 30 * day) return `${Math.floor(diff / day)} 天前`;
	return formatDateTime(iso);
}

/** 完整日期时间（本地时区）。 */
export function formatDateTime(iso: string | null | undefined): string {
	if (!iso) return "—";
	const d = new Date(iso);
	if (Number.isNaN(d.getTime())) return "—";
	const pad = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

/** 用时格式化：1.2s / 3分05秒。 */
export function formatDuration(ms: number | undefined | null): string {
	if (ms === undefined || ms === null || Number.isNaN(ms)) return "—";
	if (ms < 1000) return `${ms}ms`;
	const seconds = Math.round(ms / 1000);
	if (seconds < 60) return `${(ms / 1000).toFixed(1)}s`;
	const minutes = Math.floor(seconds / 60);
	return `${minutes}分${String(seconds % 60).padStart(2, "0")}秒`;
}

/** 从任意异常提取可展示的中文错误信息。 */
export function errorText(err: unknown): string {
	if (err instanceof ApiError) {
		// 服务端校验错误（400 VALIDATION）的 details 里带具体字段与原因，拼进提示才可定位。
		const detail =
			Array.isArray(err.details) && err.details.length > 0
				? `（${err.details
						.map((item) =>
							typeof item === "object" && item !== null
								? [item.path, item.message].filter(Boolean).join(": ")
								: String(item),
						)
						.join("；")}）`
				: "";
		return `${err.message}${detail}`;
	}
	if (err instanceof Error) {
		if (err.name === "AbortError") return "请求超时或已中断";
		return err.message || String(err);
	}
	return String(err);
}

/** 后端不可达时的统一提示（fetch failed / 502 等）。 */
export function isNetworkError(err: unknown): boolean {
	if (err instanceof ApiError) return err.status === 0 || err.status >= 500;
	return err instanceof TypeError; // fetch network failure
}
