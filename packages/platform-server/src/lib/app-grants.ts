// 桌面权限中枢 → nexbuild 的应用可见性快照（网页/嵌入共用同一判定）。
// 桌面审核通过/权限变更/定时同步时全量推送；快照缺失（未推送过）按“默认全员可见”放行。
export interface AppGrant {
	projectId: string;
	slug: string;
	name: string;
	isPublic: boolean;
	allowUsernames?: string[];
}

let snapshot: AppGrant[] | null = null;

export function setAppGrants(apps: AppGrant[] | null): void {
	snapshot = apps;
}

export function appGrantsSnapshot(): AppGrant[] | null {
	return snapshot;
}

/** 快照缺省放行；存在但未备案（已下架）→ false；公开 → true */
export function isAppGrantedPublic(slug: string): boolean {
	if (snapshot === null) return true;
	const grant = snapshot.find((g) => g.slug === slug);
	return grant?.isPublic === true;
}

/** 列表过滤：快照缺省全放行；否则只保留公开（或指定用户名）条目 */
/** 指定用户是否可用该应用：公开，或命中 allowUsernames（无快照时按授权=否）。 */
export function isAppGrantedToUser(slug: string, username: string): boolean {
	if (snapshot === null) return false;
	const grant = snapshot.find((g) => g.slug === slug);
	if (grant === undefined) return false;
	if (grant.isPublic) return true;
	return (grant.allowUsernames ?? []).includes(username);
}

export function filterVisibleGrants<T extends { slug: string }>(items: T[], username: string): T[] {
	if (snapshot === null) return items;
	const current = snapshot;
	return items.filter((item) => {
		const grant = current.find((g) => g.slug === item.slug);
		if (grant === undefined) return false;
		return grant.isPublic || (grant.allowUsernames ?? []).includes(username);
	});
}
