// 项目发布图标：<img> 无法携带鉴权头，这里用 fetch 拿 blob → objectURL 展示。
// 认证失效/无图标时返回 null（调用方保留原占位）。
import { useEffect, useState } from "react";
import { getAccessToken } from "../../api/client";
import { relUrl } from "../../lib/rel-url";

const cache = new Map<string, string | null>();

export function ProjectLogo({
	projectId,
	hasLogo,
	size = 20,
	radius = 6,
}: {
	projectId: string;
	hasLogo: boolean | undefined;
	size?: number;
	radius?: number;
}) {
	const [url, setUrl] = useState<string | null>(cache.get(projectId) ?? null);

	useEffect(() => {
		if (!hasLogo) return;
		if (cache.has(projectId)) {
			setUrl(cache.get(projectId) ?? null);
			return;
		}
		let cancelled = false;
		const token = getAccessToken();
		const logoUrl = new URL(relUrl(`/api/v1/projects/${projectId}/logo`), document.baseURI).href;
		void fetch(logoUrl, { headers: token ? { authorization: `Bearer ${token}` } : {} })
			.then((resp) => (resp.ok ? resp.blob() : null))
			.then((blob) => {
				const objectUrl = blob ? URL.createObjectURL(blob) : null;
				cache.set(projectId, objectUrl);
				if (!cancelled) setUrl(objectUrl);
			})
			.catch(() => {
				cache.set(projectId, null);
			});
		return () => {
			cancelled = true;
		};
	}, [projectId, hasLogo]);

	if (url === null) return null;
	return <img src={url} alt="" style={{ width: size, height: size, borderRadius: radius, objectFit: "cover" }} />;
}
