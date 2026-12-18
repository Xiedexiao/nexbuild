export type PreviewCapability = "microphone" | "camera" | "geolocation";

export interface PreviewPermissionNotice {
	type: "info" | "warning";
	title: string;
	description: string;
}

const CAPABILITY_LABELS: Record<PreviewCapability, string> = {
	microphone: "麦克风",
	camera: "摄像头",
	geolocation: "定位",
};

export function previewCapability(value: unknown): PreviewCapability | null {
	return value === "microphone" || value === "camera" || value === "geolocation" ? value : null;
}

export function previewPermissionNotice(
	secureContext: boolean,
	capability: PreviewCapability | null,
): PreviewPermissionNotice | null {
	if (!secureContext) {
		return {
			type: "warning",
			title: "当前连接无法申请麦克风、摄像头或定位权限",
			description:
				"内网 HTTP 地址不是安全连接。请通过浏览器信任的 HTTPS 地址访问平台，再独立打开预览并授权；仅在当前 HTTP 地址打开新窗口不能解除限制。文字输入和文件上传仍可使用。",
		};
	}
	if (capability === null) return null;
	return {
		type: "info",
		title: `${CAPABILITY_LABELS[capability]}在内嵌预览中受限`,
		description:
			"内嵌预览使用隔离沙箱，不能直接申请该权限。请独立打开预览，并在浏览器提示时授权；若仍被拒绝，请检查站点权限和系统权限。这不表示应用生成失败。",
	};
}
