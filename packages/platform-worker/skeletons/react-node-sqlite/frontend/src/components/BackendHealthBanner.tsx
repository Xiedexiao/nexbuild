import { Alert, Button } from "antd";
import { retryBackendHealthCheck, useBackendHealth } from "../hooks/useBackendHealth";

/**
 * 全局后端连通性横幅（App.tsx 挂载，全路由共享，连通性判定唯一来自 useBackendHealth）。
 * 平台层不可达 → warning（自动重试中，可手动立即重试）；接口异常 → error（展示具体状态码）。
 * 探测恢复后 hook 回到 ok，横幅自动消失；不提供关闭按钮，避免把"可恢复"变成"可忽略"。
 */
export default function BackendHealthBanner() {
	const { status, checking, detail, retryInSeconds } = useBackendHealth();
	if (status === "initial" || status === "ok") return null;
	const platformUnreachable = status === "unreachable";
	const countdown = retryInSeconds > 0 ? `，${retryInSeconds} 秒后自动重试` : "";
	const description = platformUnreachable
		? `平台层暂时不可达${detail === null ? "" : `（${detail}）`}，正在自动重试${countdown}；恢复后此提示自动消失。`
		: `后端接口异常${detail === null ? "" : `（${detail}）`}，请检查接口路由是否匹配 /api 前缀；系统仍在自动重试${countdown}。`;
	return (
		<Alert
			style={{ marginBottom: 16 }}
			type={platformUnreachable ? "warning" : "error"}
			showIcon
			message={platformUnreachable ? "后端服务暂不可达，正在自动重试" : "后端接口异常"}
			description={description}
			action={
				<Button size="small" danger={!platformUnreachable} loading={checking} onClick={retryBackendHealthCheck}>
					立即重试
				</Button>
			}
		/>
	);
}
