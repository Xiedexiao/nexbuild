import { Button } from "@heroui/react";
import { RotateCcw } from "lucide-react";
import { retryBackendHealthCheck, useBackendHealth } from "@/hooks/useBackendHealth";

/**
 * 全局后端连通性横幅（App.tsx 挂载，全路由共享，连通性判定唯一来自 useBackendHealth）。
 * 平台层不可达 → warning（自动重试中，可手动立即重试）；接口异常 → error（展示具体状态码）。
 * 探测恢复后 hook 回到 ok，横幅自动消失；不提供关闭按钮，避免把“可恢复”变成“可忽略”。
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
		<div
			role="alert"
			className={
				"mb-4 flex flex-col gap-3 rounded-2xl border px-4 py-3 text-sm shadow-sm sm:flex-row sm:items-center sm:justify-between " +
				(platformUnreachable
					? "border-amber-200 bg-amber-50 text-amber-900"
					: "border-red-200 bg-red-50 text-red-900")
			}
		>
			<div className="min-w-0">
				<div className="font-semibold">{platformUnreachable ? "后端服务暂不可达，正在自动重试" : "后端接口异常"}</div>
				<div className="mt-0.5 opacity-80">{description}</div>
			</div>
			<Button
				size="sm"
				variant="bordered"
				isLoading={checking}
				startContent={checking ? undefined : <RotateCcw className="h-3.5 w-3.5" />}
				onPress={retryBackendHealthCheck}
			>
				{checking ? "重试中…" : "立即重试"}
			</Button>
		</div>
	);
}
