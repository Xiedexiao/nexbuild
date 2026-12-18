// new-api 模型目录自动同步（桌面端「拿可用模型」流程的 server 侧移植）：
// 启动即同步 + 每小时刷新。GET {NB_NEWAPI_BASE_URL}/v1/models（Bearer 平台 sk）
// → 过滤非对话模型（与桌面同一关键词表）→ upsert provider "newapi-auto" + nb_models，
// 下线的模型直接删除。个人 desktop:<工号> 目录优先。
// 凭证策略：nexbuild 令牌优先（已有则复用、无则尝试创建），创建被拒时
// 兜底复用用户任意已有令牌（如桌面开户的 bzclaw-desktop）。
import { randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import type { AppDeps } from "../deps.ts";

const PROVIDER_NAME = "newapi-auto";
const SYNC_INTERVAL_MS = 60 * 60 * 1000;
// 与桌面端 chat_controller._NON_CHAT_MODEL_KEYWORDS 保持一致
const NON_CHAT_KEYWORDS = [
	"image",
	"video",
	"audio",
	"speech",
	"tts",
	"asr",
	"whisper",
	"embedding",
	"text-embedding",
	"nomic-embed",
	"jina-embed",
	"bge",
	"gte",
	"m3e",
	"rerank",
	"dall-e",
	"flux",
	"sora",
	"veo",
	"wanx",
	"wan2",
	"kling",
	"suno",
	"mj_",
	"stable-diffusion",
];

function isChatModel(key: string): boolean {
	const k = key.toLowerCase();
	return !NON_CHAT_KEYWORDS.some((kw) => k.includes(kw));
}

// per-user sk 获取（桌面 newapi_client.provision_direct 同协议，参数化用户名）：
// register → login(JWT) → PAT → 查/建令牌 → 取 sk 明文。幂等，可反复调用。
async function provisionSk(
	username: string,
	password: string,
	tokenName: string,
	log: FastifyInstance["log"],
): Promise<string> {
	const base = (process.env.NB_NEWAPI_BASE_URL ?? "").trim().replace(/\/+$/, "");
	if (base === "" || username === "" || password === "") return "";
	const sig = () => AbortSignal.timeout(15_000);
	const jsonOr = async (r: Response): Promise<Record<string, unknown>> => {
		try {
			return (await r.json()) as Record<string, unknown>;
		} catch {
			return {};
		}
	};
	try {
		await fetch(`${base}/api/user/register`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: JSON.stringify({ username, password }),
			signal: sig(),
		}).catch(() => undefined);
		const login = await jsonOr(
			await fetch(`${base}/api/user/login`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({ username, password }),
				signal: sig(),
			}),
		);
		const jwt = String(((login.data ?? {}) as Record<string, unknown>).access_token ?? "");
		if (jwt === "") {
			log.warn({ username }, "newapi provision: login failed");
			return "";
		}
		const patBody = await jsonOr(
			await fetch(`${base}/api/user/token`, {
				headers: { authorization: `Bearer ${jwt}` },
				signal: sig(),
			}),
		);
		let pat = patBody.data as unknown;
		if (pat !== null && typeof pat === "object") {
			pat = (pat as Record<string, unknown>).access_token;
		}
		const patStr = String(pat ?? "");
		if (patStr === "") {
			log.warn({ username }, "newapi provision: PAT failed");
			return "";
		}
		const auth = { authorization: `Bearer ${patStr}` };
		const listUrl = `${base}/api/token/`;
		const findToken = async (): Promise<Record<string, unknown> | undefined> => {
			const body = await jsonOr(await fetch(listUrl, { headers: auth, signal: sig() }));
			const d = body.data as unknown;
			let items: unknown = d;
			if (d !== null && typeof d === "object" && !Array.isArray(d)) {
				items = (d as Record<string, unknown>).items;
			}
			if (!Array.isArray(items)) return undefined;
			return (items as Array<Record<string, unknown>>).find((t) => t.name === tokenName);
		};
		const findAnyToken = async (): Promise<Record<string, unknown> | undefined> => {
			const body = await jsonOr(await fetch(listUrl, { headers: auth, signal: sig() }));
			const d = body.data as unknown;
			let items: unknown = d;
			if (d !== null && typeof d === "object" && !Array.isArray(d)) {
				items = (d as Record<string, unknown>).items;
			}
			if (!Array.isArray(items)) return undefined;
			return (items as Array<Record<string, unknown>>).find((t) => t.id !== undefined && t.id !== null);
		};
		// 令牌优先级链：已存在的目标令牌（nexbuild）→ 尝试创建 → 任意已有令牌兜底
		// （new-api 开启“仅管理员可建 Key”时创建失败，自动落到 bzclaw-desktop 等已有令牌）
		const wantGroup = (process.env.NB_NEWAPI_TOKEN_GROUP ?? "").trim();
		let tok = await findToken();
		if (tok !== undefined && wantGroup !== "" && String(tok.group ?? "") !== wantGroup) {
			// 分组不符：删除重建（new-api 对 group 变更存在缓存，PUT 不生效）
			await fetch(listUrl + String(tok.id), { method: "DELETE", headers: auth, signal: sig() });
			log.info(
				{ username, tokenName, wantGroup, oldGroup: tok.group },
				"newapi provision: token group mismatch, recreating",
			);
			tok = undefined;
		}
		if (tok === undefined) {
			const created = await jsonOr(
				await fetch(listUrl, {
					method: "POST",
					headers: { ...auth, "content-type": "application/json" },
					body: JSON.stringify({
						name: tokenName,
						group: (process.env.NB_NEWAPI_TOKEN_GROUP ?? "").trim(),
						remain_quota: 0,
						unlimited_quota: true,
						expired_time: -1,
					}),
					signal: sig(),
				}),
			);
			if (created.success === true) {
				log.info({ username, tokenName }, "newapi provision: token created");
				tok = await findToken();
			} else {
				log.warn(
					{ username, tokenName, message: String(created.message ?? "") },
					"newapi provision: create blocked, fallback to existing token",
				);
			}
		}
		if (tok === undefined) {
			tok = await findAnyToken(); // 兜底：桌面开户的 bzclaw-desktop 等任意已有令牌
		}
		if (tok === undefined) {
			log.info({ username, tokenName }, "newapi provision: no existing token, skip");
			return "";
		}
		const id = tok?.id;
		if (id === undefined || id === null) return "";
		const keyBody = await jsonOr(
			await fetch(`${base}/api/token/${String(id)}/key`, {
				method: "POST",
				headers: auth,
				signal: sig(),
			}),
		);
		let key = keyBody.data as unknown;
		if (key !== null && typeof key === "object") {
			key = (key as Record<string, unknown>).key;
		}
		return String(key ?? "");
	} catch (err) {
		log.warn({ username, err: String(err) }, "newapi provision failed");
		return "";
	}
}

async function syncOnce(deps: AppDeps, log: FastifyInstance["log"]): Promise<void> {
	const base = (process.env.NB_NEWAPI_BASE_URL ?? "").trim().replace(/\/+$/, "");
	if (base === "") return;
	const envSk = (process.env.NB_NEWAPI_PLATFORM_SK ?? "").trim();
	let sk = envSk;
	if (sk === "") {
		const pUser = (process.env.NB_NEWAPI_PROVISION_USERNAME ?? "").trim();
		const pPass = (process.env.NB_NEWAPI_PROVISION_PASSWORD ?? "").trim();
		const pToken = (process.env.NB_NEWAPI_PROVISION_TOKEN_NAME ?? "nexbuild").trim();
		if (pUser === "" || pPass === "") return;
		sk = await provisionSk(pUser, pPass, pToken, log);
	}
	if (sk === "") return;
	const resp = await fetch(`${base}/v1/models`, {
		headers: { authorization: `Bearer ${sk}` },
		signal: AbortSignal.timeout(15_000),
	});
	if (!resp.ok) {
		log.warn({ status: resp.status }, "newapi auto-sync: model list request failed");
		return;
	}
	const body = (await resp.json()) as { data?: Array<{ id?: unknown }> };
	const wanted = Array.from(
		new Set(
			(body.data ?? [])
				.map((m) => m.id)
				.filter((id): id is string => typeof id === "string" && id.length > 0 && isChatModel(id)),
		),
	);
	if (wanted.length === 0) return;
	const cipher = deps.vault.encrypt(sk);
	let provider = (await deps.repos.providers.list()).find((p) => p.name === PROVIDER_NAME);
	if (provider === undefined) {
		provider = await deps.repos.providers.create({
			id: randomUUID(),
			name: PROVIDER_NAME,
			api: "openai-completions",
			baseUrl: `${base}/v1`,
			apiKeyCipher: cipher,
			enabled: true,
		});
	} else {
		provider = await deps.repos.providers.update(provider.id, {
			baseUrl: `${base}/v1`,
			apiKeyCipher: cipher,
			enabled: true,
		});
	}
	if (provider === undefined) return;
	const all = await deps.repos.models.listAllWithProvider();
	const mine = all.filter((row) => row.providerName === PROVIDER_NAME);
	for (const row of mine) {
		if (!wanted.includes(row.model.modelId)) {
			await deps.repos.models.delete(row.model.id);
		}
	}
	for (const id of wanted) {
		const existing = mine.find((row) => row.model.modelId === id);
		if (existing !== undefined) {
			await deps.repos.models.updateWithDefault(existing.model.id, {
				displayName: id,
				enabled: true,
			});
		} else {
			await deps.repos.models.createWithDefault({
				id: randomUUID(),
				providerId: provider.id,
				modelId: id,
				displayName: id,
				contextWindow: 131072,
				params: { supportsVision: false },
				enabled: true,
				isDefault: false,
			});
		}
	}
	log.info({ provider: PROVIDER_NAME, models: wanted.length }, "new-api models auto-synced");
}

// ---- per-user 目录：工号+统一密码 自助开户 → 本人工号令牌 → desktop:<工号> 目录
const USER_SYNC_TTL_MS = 10 * 60 * 1000;
const lastUserSync = new Map<string, number>();

async function upsertUserCatalog(
	deps: AppDeps,
	username: string,
	sk: string,
	log: FastifyInstance["log"],
): Promise<boolean> {
	const base = (process.env.NB_NEWAPI_BASE_URL ?? "").trim().replace(/\/+$/, "");
	if (base === "") return false;
	const resp = await fetch(`${base}/v1/models`, {
		headers: { authorization: `Bearer ${sk}` },
		signal: AbortSignal.timeout(15_000),
	});
	if (!resp.ok) {
		log.warn({ username, status: resp.status }, "newapi user catalog: model list failed");
		return false;
	}
	const body = (await resp.json()) as { data?: Array<{ id?: unknown }> };
	const wanted = Array.from(
		new Set(
			(body.data ?? [])
				.map((m) => m.id)
				.filter((id): id is string => typeof id === "string" && id.length > 0 && isChatModel(id)),
		),
	);
	if (wanted.length === 0) return true;
	const name = `desktop:${username}`;
	const cipher = deps.vault.encrypt(sk);
	let provider = (await deps.repos.providers.list()).find((p) => p.name === name);
	if (provider === undefined) {
		provider = await deps.repos.providers.create({
			id: randomUUID(),
			name,
			api: "openai-completions",
			baseUrl: `${base}/v1`,
			apiKeyCipher: cipher,
			enabled: true,
		});
	} else {
		provider = await deps.repos.providers.update(provider.id, {
			baseUrl: `${base}/v1`,
			apiKeyCipher: cipher,
			enabled: true,
		});
	}
	if (provider === undefined) return false;
	const all = await deps.repos.models.listAllWithProvider();
	const mine = all.filter((row) => row.providerName === name);
	for (const row of mine) {
		if (!wanted.includes(row.model.modelId)) {
			await deps.repos.models.delete(row.model.id);
		}
	}
	for (const id of wanted) {
		const existing = mine.find((row) => row.model.modelId === id);
		if (existing !== undefined) {
			await deps.repos.models.updateWithDefault(existing.model.id, {
				displayName: id,
				enabled: true,
			});
		} else {
			await deps.repos.models.createWithDefault({
				id: randomUUID(),
				providerId: provider.id,
				modelId: id,
				displayName: id,
				contextWindow: 131072,
				params: { supportsVision: false },
				enabled: true,
				isDefault: false,
			});
		}
	}
	log.info({ username, models: wanted.length }, "newapi user catalog synced");
	return true;
}

// 令牌名就用 nexbuild（每个用户在自己的 new-api 账号下各自持有，同名不冲突）；
// provisionSk 内部按名称查重，已存在同名令牌只取 key，不会重复创建。
export async function syncUserDesktopCatalog(
	deps: AppDeps,
	log: FastifyInstance["log"],
	username: string,
): Promise<void> {
	const name = `desktop:${username}`;
	const existing = (await deps.repos.providers.list()).find((p) => p.name === name);
	const cipher = existing?.apiKeyCipher ?? "";
	if (cipher !== "") {
		try {
			const sk = deps.vault.decrypt(cipher);
			if (sk !== undefined && sk !== null && sk !== "" && (await upsertUserCatalog(deps, username, sk, log))) {
				return; // 复用成功：未重新开户
			}
		} catch {
			// 解密失败（密钥轮换等）→ 继续走重新开户
		}
	}
	const pass = (process.env.NB_NEWAPI_USER_PASSWORD ?? "Aa123789").trim();
	if (pass === "") return;
	// 优先 nexbuild 令牌（已有则复用，无则尝试创建）；创建失败兜底任意已有令牌
	const sk = await provisionSk(username, pass, "nexbuild", log);
	if (sk === "") return;
	await upsertUserCatalog(deps, username, sk, log);
}

// 请求时懒触发（TTL 节流，失败静默——不影响 /models 响应）
export async function maybeSyncUserCatalog(
	deps: AppDeps,
	log: FastifyInstance["log"],
	username: string,
): Promise<void> {
	if ((process.env.NB_NEWAPI_USER_AUTO_SYNC ?? "1") === "0") return;
	if ((process.env.NB_NEWAPI_BASE_URL ?? "").trim() === "") return;
	const now = Date.now();
	if (now - (lastUserSync.get(username) ?? 0) < USER_SYNC_TTL_MS) return;
	lastUserSync.set(username, now);
	try {
		await syncUserDesktopCatalog(deps, log, username);
	} catch (err) {
		log.warn({ username, err: String(err) }, "newapi user catalog sync failed");
	}
}

export function registerNewapiAutoSync(app: FastifyInstance, deps: AppDeps): void {
	if ((process.env.NB_NEWAPI_AUTO_SYNC ?? "1") === "0") return;
	const run = (): void => {
		void syncOnce(deps, app.log).catch((err: unknown) => {
			app.log.warn({ err: String(err) }, "newapi auto-sync failed");
		});
	};
	app.addHook("onReady", async () => {
		run();
		const timer = setInterval(run, SYNC_INTERVAL_MS);
		timer.unref();
	});
}
