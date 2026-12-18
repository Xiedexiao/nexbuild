// 剪贴板写入（平台常以 HTTP+IP 形式部署在服务器上，如 http://172.x.x.x:3100）。
// navigator.clipboard 只存在于安全上下文（HTTPS 或 localhost）：HTTP+IP 下为 undefined，
// 直接调用必然抛错——这就是发布页"复制链接"在服务器上失败的原因。因此本工具先走
// Clipboard API，失败时退回隐藏 textarea + document.execCommand("copy") 的老式方案
//（所有浏览器仍支持，且按钮点击回调满足其"用户手势"要求）。

export async function copyToClipboard(text: string): Promise<boolean> {
	if (window.isSecureContext && navigator.clipboard !== undefined) {
		try {
			await navigator.clipboard.writeText(text);
			return true;
		} catch {
			// 权限被拒等场景：继续尝试 fallback
		}
	}
	try {
		const textarea = document.createElement("textarea");
		textarea.value = text;
		// readonly 防 iOS 弹键盘；fixed + 负 top 让它不闪烁但保持可选中（display:none 会导致选择失败）
		textarea.setAttribute("readonly", "");
		textarea.style.position = "fixed";
		textarea.style.top = "-9999px";
		document.body.appendChild(textarea);
		textarea.select();
		textarea.setSelectionRange(0, text.length); // iOS Safari 需要
		const ok = document.execCommand("copy");
		textarea.remove();
		return ok;
	} catch {
		return false;
	}
}
