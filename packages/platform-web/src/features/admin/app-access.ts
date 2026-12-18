// B2（私有应用访问令牌）在管理台的统一入口：打开应用前先解析短时令牌链接。
// 端点缺失（旧服务端 404/405/501）时 resolveAppAccess 已回退静态 /apps/{slug}/，页面无需分支。
import { useCallback, useEffect, useState } from "react";
import type { ResolvedAppAccess } from "../../api/resources";
import { resolveAppAccess } from "../../api/resources";
import { relUrl } from "../../lib/rel-url";

export interface AppAccessState {
	/** 始终可用（slug 存在时），未解析完成前即回退静态链接。 */
	url: string | null;
	expiresAt: string | null;
	tokenized: boolean;
	loading: boolean;
	refresh: () => void;
}

/**
 * 预取某个项目的短时访问链接。enabled 为假（抽屉关闭 / 无项目）时不发请求。
 * 令牌短时有效，故仅在需要打开应用时启用，并可用 refresh() 重新铸取。
 */
export function useAppAccess(
	projectId: string | null | undefined,
	slug: string | null | undefined,
	enabled: boolean,
): AppAccessState {
	const [state, setState] = useState<ResolvedAppAccess | null>(null);
	const [loading, setLoading] = useState(false);
	const [nonce, setNonce] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: nonce 仅作重新铸取触发器，不在 effect 体内读取
	useEffect(() => {
		if (!enabled || projectId == null || slug == null || slug === "") {
			setState(null);
			return;
		}
		let cancelled = false;
		setLoading(true);
		resolveAppAccess(projectId, slug)
			.then((value) => {
				if (!cancelled) setState(value);
			})
			.catch(() => {
				if (!cancelled) setState({ url: relUrl(`/apps/${slug}/`), expiresAt: null, tokenized: false });
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [projectId, slug, enabled, nonce]);

	const refresh = useCallback(() => setNonce((value) => value + 1), []);

	return {
		// state?.url 来自 resolveAppAccess（已相对化）；兜底静态链接在此补 relUrl。
		url: state?.url ?? (slug != null && slug !== "" ? relUrl(`/apps/${slug}/`) : null),
		expiresAt: state?.expiresAt ?? null,
		tokenized: state?.tokenized ?? false,
		loading,
		refresh,
	};
}
