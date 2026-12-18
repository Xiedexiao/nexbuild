// 发布主动上报 + 审核结果轮询（与桌面客户端上报技能同构：全部由 nexbuild 出站发起，
// 不依赖 backend 反向访问 nexbuild，适配“backend 在服务器、nexbuild 在内网/本机”的拓扑）。
import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../deps.ts";
import { setAppGrants } from "./app-grants.ts";

const SYNC_MS = 30_000;
const reviewed = new Set<string>();

function backendBase(): string {
	return (process.env.NB_DESKTOP_BACKEND_URL ?? "").trim().replace(/\/+$/, "");
}

/** 兼容 base 带/不带 /api 后缀（http://host:13131/ai_assistant 或 .../ai_assistant/api）。 */
function backendUrl(path: string): string {
	const base = backendBase();
	if (base === "") return "";
	return (base.endsWith("/api") ? base : `${base}/api`) + path;
}

function internalToken(): string {
	return process.env.NB_DESKTOP_SYNC_TOKEN ?? "";
}

/** 把本地 pending_review 的发布上报到桌面 backend 审核队列（幂等）。 */
async function reportPending(deps: AppDeps): Promise<void> {
	const base = backendBase();
	const tok = internalToken();
	if (base === "" || tok === "") return;
	const page = await deps.repos.releases.listAll(20, 0, "pending_review");
	for (const row of page.rows) {
		const proj = await deps.repos.projects.findById(row.release.projectId);
		await fetch(backendUrl("/nexbuild/publications"), {
			method: "POST",
			headers: { "content-type": "application/json", "x-internal-token": tok },
			body: JSON.stringify({
				releaseId: row.release.id,
				projectId: row.release.projectId,
				projectName: row.projectName,
				slug: row.projectSlug,
				version: row.release.version,
				description: proj?.description ?? "",
				logoData: proj?.logoData ?? "",
				employeeId: row.release.createdBy,
				employeeName: row.createdByUsername ?? row.release.createdBy,
				state: row.release.state,
			}),
			signal: AbortSignal.timeout(8_000),
		}).catch(() => undefined);
	}
}

/** 轮询 backend 已决审核结果，对本地仍待审的 release 补执行 review。 */
async function pollDecisions(_deps: AppDeps, log: FastifyInstance["log"]): Promise<void> {
	const base = backendBase();
	const tok = internalToken();
	if (base === "" || tok === "") return;
	const resp = await fetch(backendUrl("/nexbuild/publications/decisions"), {
		headers: { "x-internal-token": tok },
		signal: AbortSignal.timeout(8_000),
	}).catch(() => undefined);
	if (resp === undefined || !resp.ok) return;
	const data = (await resp.json()) as {
		items?: Array<{ releaseId?: string; status?: string; reviewRemark?: string }>;
	};
	const items = data.items ?? [];
	if (items.length === 0) return;
	// 本机 admin JWT（经信任通道换发），用于调用自身 review 路由
	const self = `http://127.0.0.1:${process.env.PORT ?? "8080"}`;
	const s = await fetch(`${self}/internal/desktop-admin-session`, {
		method: "POST",
		headers: { "x-internal-token": tok },
		signal: AbortSignal.timeout(8_000),
	}).catch(() => undefined);
	if (s === undefined || !s.ok) return;
	const jwt = ((await s.json()) as { accessToken?: string }).accessToken ?? "";
	if (jwt === "") return;
	for (const item of items) {
		const rid = item.releaseId ?? "";
		if (rid === "" || reviewed.has(rid)) continue;
		if (item.status !== "approved" && item.status !== "rejected") continue;
		const r = await fetch(`${self}/api/v1/admin/releases/${rid}/review`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				authorization: `Bearer ${jwt}`,
				"idempotency-key": `${rid}-${item.status}`,
			},
			body: JSON.stringify({
				action: item.status === "approved" ? "approve" : "reject",
				note: item.reviewRemark ?? "",
			}),
			signal: AbortSignal.timeout(10_000),
		}).catch(() => undefined);
		if (r?.ok) {
			reviewed.add(rid);
			log.info({ releaseId: rid, status: item.status }, "desktop decision applied");
		}
	}
}

/** 拉取桌面管理台的下架/上架命令并执行（拓扑无关：全部由 nexbuild 出站）。 */
async function pollCommands(deps: AppDeps, log: FastifyInstance["log"]): Promise<void> {
	const base = backendBase();
	const tok = internalToken();
	if (base === "" || tok === "") return;
	const resp = await fetch(backendUrl("/nexbuild/commands"), {
		headers: { "x-internal-token": tok },
		signal: AbortSignal.timeout(8_000),
	}).catch(() => undefined);
	if (resp === undefined || !resp.ok) return;
	const data = (await resp.json()) as { items?: Array<{ id?: string; action?: string; projectId?: string }> };
	const items = data.items ?? [];
	if (items.length === 0) return;
	const self = `http://127.0.0.1:${process.env.PORT ?? "8080"}`;
	const s = await fetch(`${self}/internal/desktop-admin-session`, {
		method: "POST",
		headers: { "x-internal-token": tok },
		signal: AbortSignal.timeout(8_000),
	}).catch(() => undefined);
	if (s === undefined || !s.ok) return;
	const jwt = ((await s.json()) as { accessToken?: string }).accessToken ?? "";
	if (jwt === "") return;
	for (const cmd of items) {
		const id = cmd.id ?? "";
		const pid = cmd.projectId ?? "";
		if (id === "" || pid === "") continue;
		let done = false;
		let result = "";
		const headers = {
			"content-type": "application/json",
			authorization: `Bearer ${jwt}`,
			"idempotency-key": `cmd-${id}`,
		};
		try {
			if (cmd.action === "offline") {
				const page = await deps.repos.releases.listAll(200, 0, "active");
				const hit = page.rows.find((r) => r.release.projectId === pid && r.release.state === "active");
				if (hit !== undefined) {
					const r = await fetch(`${self}/api/v1/releases/${hit.release.id}/offline`, {
						method: "POST",
						headers,
						body: "{}",
						signal: AbortSignal.timeout(10_000),
					});
					done = r.ok;
					if (!r.ok) result = `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`;
				} else {
					result = "no active release";
				}
			} else if (cmd.action === "online") {
				const page = await deps.repos.releases.listAll(200, 0, "offline");
				const hit = page.rows.find((r) => r.release.projectId === pid);
				if (hit !== undefined) {
					const r = await fetch(`${self}/api/v1/releases/${hit.release.id}/rollback`, {
						method: "POST",
						headers,
						body: "{}",
						signal: AbortSignal.timeout(10_000),
					});
					done = r.ok;
					if (!r.ok) result = `HTTP ${r.status}: ${(await r.text()).slice(0, 200)}`;
				} else {
					result = "no offline release to rollback";
				}
			} else {
				result = `unknown action: ${String(cmd.action)}`;
			}
		} catch (e) {
			result = String(e).slice(0, 200);
		}
		await fetch(backendUrl(`/nexbuild/commands/${id}/result`), {
			method: "POST",
			headers: { "content-type": "application/json", "x-internal-token": tok },
			body: JSON.stringify({ status: done ? "done" : "failed", result }),
			signal: AbortSignal.timeout(8_000),
		}).catch(() => undefined);
		log.info({ command: id, action: cmd.action, done }, "desktop command handled");
	}
}

/** 拉取应用可见性快照（替代 backend 推送，拓扑无关）。 */
async function pollGrants(): Promise<void> {
	const base = backendBase();
	const tok = internalToken();
	if (base === "" || tok === "") return;
	const resp = await fetch(backendUrl("/nexbuild/app-grants"), {
		headers: { "x-internal-token": tok },
		signal: AbortSignal.timeout(8_000),
	}).catch(() => undefined);
	if (resp === undefined || !resp.ok) return;
	const data = (await resp.json()) as {
		apps?: Array<{ projectId?: string; slug?: string; name?: string; isPublic?: boolean }>;
	};
	if (!Array.isArray(data.apps)) return;
	setAppGrants(
		data.apps.map((a) => ({
			projectId: a.projectId ?? "",
			slug: a.slug ?? "",
			name: a.name ?? "",
			isPublic: a.isPublic === true,
		})),
	);
}

export function registerDesktopPublishSync(app: FastifyInstance, deps: AppDeps): void {
	const run = (): void => {
		void reportPending(deps).catch(() => undefined);
		void pollDecisions(deps, app.log).catch(() => undefined);
		// 桌面管理台的命令（下架/上架）与可见性快照（拓扑无关出站）
		void pollCommands(deps, app.log).catch(() => undefined);
		void pollGrants().catch(() => undefined);
	};
	app.addHook("onReady", async () => {
		run();
		const timer = setInterval(run, SYNC_MS);
		timer.unref();
	});
}
