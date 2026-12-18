// POST /internal/desktop-models — 桌面端模型目录/凭证同步（嵌入适配 B4.1）。
// 根级注册（/api/v1 auth hook 之外），X-Internal-Token 守卫（NB_DESKTOP_SYNC_TOKEN），
// 仅控制面网络可达。同步数据写入现有 providers/models 目录表：
//   provider 名 = "desktop:<employeeId>"，apiKeyCipher 走现有 vault 加密；
//   worker 每轮物化 models.json 按现有链路解析 → worker 零改动。
// params.supportsVision 显式落 false（materialize 默认 true，非 vision 必须显式关闭）。
import { randomUUID } from "node:crypto";
import { ACCESS_TOKEN_TTL_SECONDS, ROLE_USER } from "@nexbuild/platform-shared";
import type { FastifyPluginAsync } from "fastify";
import type { AppDeps } from "../deps.ts";
import { uuidv7 } from "../lib/ids.ts";
import { signAccessToken } from "../lib/jwt.ts";
import { applyProfileToParams, readModelProfiles } from "../lib/model-profile.ts";
import { hashPassword } from "../lib/password.ts";

export const DESKTOP_PROVIDER_PREFIX = "desktop:";

interface SyncModel {
	key: string;
	name?: string;
	deployType?: number;
	supportsVision?: boolean;
	maxTokens?: number;
	contextWindow?: number;
}

interface SyncBody {
	employeeId: string;
	provider: { name?: string; api?: string; baseUrl: string; sk: string };
	models: SyncModel[];
	defaultModelKey?: string;
}

// 无感免登：按工号自动建号（初始密码为部署默认值，网页端可用工号+该密码登录），
// 身份信任锚=内部 token；管理员可在管理台随时重置。
const DEFAULT_DESKTOP_PASSWORD = "Aa123789";

// ensureDesktopUser：按工号复用/新建账号（幂等）。
async function ensureDesktopUser(deps: AppDeps, employeeId: string, displayName?: string) {
	let user = await deps.repos.users.findByUsername(employeeId);
	if (user === undefined) {
		user = await deps.repos.users.create({
			id: uuidv7(),
			username: employeeId,
			passwordHash: await hashPassword(DEFAULT_DESKTOP_PASSWORD),
			displayName: displayName ?? employeeId,
			role: ROLE_USER,
		});
	}
	return user;
}

async function mintDesktopToken(deps: AppDeps, user: { id: string; username: string; role: string }) {
	return signAccessToken(deps.config.jwtSecret, {
		sub: user.id,
		username: user.username,
		role: user.role === "admin" ? "admin" : "user",
	});
}

export function internalDesktopRoutes(deps: AppDeps): FastifyPluginAsync {
	return async (app) => {
		app.post("/internal/desktop-models", async (request, reply) => {
			const expected = process.env.NB_DESKTOP_SYNC_TOKEN ?? "";
			const got = request.headers["x-internal-token"];
			if (expected.length === 0 || got !== expected) {
				return reply.code(401).send({
					error: { code: "UNAUTHORIZED", message: "invalid internal token" },
				});
			}
			const body = request.body as SyncBody | undefined;
			if (
				!body ||
				typeof body.employeeId !== "string" ||
				body.employeeId.length === 0 ||
				!body.provider ||
				typeof body.provider.baseUrl !== "string" ||
				typeof body.provider.sk !== "string" ||
				!Array.isArray(body.models)
			) {
				return reply.code(400).send({
					error: { code: "BAD_REQUEST", message: "invalid sync payload" },
				});
			}
			const allProviders = await deps.repos.providers.list();
			// 网关模式收敛：已存在同 baseUrl 的共享/手动供应商时，模型挂到共享供应商，
			// 不再按人新建 desktop:* 供应商（兼容：无共享供应商时仍走旧的按人目录）。
			const shared = allProviders.find(
				(p) => !p.name.startsWith(DESKTOP_PROVIDER_PREFIX) && p.enabled && p.baseUrl === body.provider.baseUrl,
			);
			const name = shared !== undefined ? shared.name : DESKTOP_PROVIDER_PREFIX + body.employeeId;
			const cipher = deps.vault.encrypt(body.provider.sk);
			let provider = shared ?? allProviders.find((p) => p.name === name);
			if (provider === undefined) {
				provider = await deps.repos.providers.create({
					id: randomUUID(),
					name,
					api: body.provider.api ?? "openai-completions",
					baseUrl: body.provider.baseUrl,
					apiKeyCipher: cipher,
					enabled: true,
				});
			} else if (shared === undefined) {
				provider = await deps.repos.providers.update(provider.id, {
					api: body.provider.api ?? "openai-completions",
					baseUrl: body.provider.baseUrl,
					apiKeyCipher: cipher,
					enabled: true,
				});
			}
			if (provider === undefined) {
				return reply.code(500).send({
					error: { code: "INTERNAL", message: "provider upsert failed" },
				});
			}

			const all = await deps.repos.models.listAllWithProvider();
			const mine = all.filter((row) => row.providerName === name);
			const wanted = new Map(body.models.map((m) => [m.key, m]));
			// 桌面侧已下线的模型明确删除（失效不静默换模型）；共享供应商下只增改不删，保留人工模型。
			if (shared === undefined) {
				for (const row of mine) {
					if (!wanted.has(row.model.modelId)) {
						await deps.repos.models.delete(row.model.id);
					}
				}
			}
			const profiles = await readModelProfiles(deps);
			for (const m of body.models) {
				if (typeof m.key !== "string" || m.key.length === 0) continue;
				const params: Record<string, unknown> = {
					supportsVision: m.supportsVision === true,
				};
				if (typeof m.maxTokens === "number") params.maxTokens = m.maxTokens;
				const existing = mine.find((row) => row.model.modelId === m.key);
				if (existing !== undefined) {
					await deps.repos.models.updateWithDefault(existing.model.id, {
						// 元数据（contextWindow/params）以管理台人工配置为准：同步只刷新
						// 名称与启用状态，不覆盖人工补充的能力参数（方案 1 约定）
						displayName: m.name ?? m.key,
						enabled: true,
					});
				} else {
					// 新建行继承该 modelId 的能力档案：新用户首次同步即带上已配置的能力，无需再配。
					const profile = profiles.get(m.key);
					await deps.repos.models.createWithDefault({
						id: randomUUID(),
						providerId: provider.id,
						modelId: m.key,
						displayName: m.name ?? m.key,
						contextWindow: profile?.contextWindow ?? m.contextWindow ?? 131072,
						params: profile === undefined ? params : applyProfileToParams(params, profile),
						enabled: true,
						isDefault: false,
					});
				}
			}
			// 收敛存量按人副本：桌面供应商下与档案同 modelId 的旧副本刷新为档案值，
			// 避免“统一配置后按人副本仍留旧值”（同步不再往桌面供应商建模型后这些副本易成孤儿）。
			for (const row of all) {
				if (!(row.providerName ?? "").startsWith(DESKTOP_PROVIDER_PREFIX)) continue;
				const profile = profiles.get(row.model.modelId);
				if (profile === undefined) continue;
				await deps.repos.models.updateWithDefault(row.model.id, {
					params: applyProfileToParams((row.model.params ?? {}) as Record<string, unknown>, profile),
					...(profile.contextWindow !== undefined ? { contextWindow: profile.contextWindow } : {}),
				});
			}
			void deps.repos.audits
				.insert({
					actorId: null,
					action: "desktop_models_sync",
					resourceType: "provider",
					resourceId: provider.id,
					payload: { employeeId: body.employeeId, models: body.models.length },
				})
				.catch(() => undefined);
			// 同步顺带返回会话 token：桌面一次调用完成模型同步+免登
			const sessionUser = await ensureDesktopUser(deps, body.employeeId);
			if (sessionUser.status === "disabled") {
				return reply.code(403).send({
					error: { code: "FORBIDDEN", message: "user disabled" },
				});
			}
			const accessToken = await mintDesktopToken(deps, sessionUser);
			return { ok: true, provider: name, models: body.models.length, accessToken };
		});

		// 无感免登专用端点：不依赖模型同步 payload，sk 未就绪也能登录
		app.post("/internal/desktop-session", async (request, reply) => {
			const expected = process.env.NB_DESKTOP_SYNC_TOKEN ?? "";
			const got = request.headers["x-internal-token"];
			if (expected.length === 0 || got !== expected) {
				return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "invalid internal token" } });
			}
			const body = request.body as { employeeId?: string; displayName?: string } | undefined;
			if (!body || typeof body.employeeId !== "string" || body.employeeId.length === 0) {
				return reply.code(400).send({ error: { code: "BAD_REQUEST", message: "employeeId required" } });
			}
			const user = await ensureDesktopUser(deps, body.employeeId, body.displayName);
			if (user.status === "disabled") {
				return reply.code(403).send({
					error: { code: "FORBIDDEN", message: "user disabled" },
				});
			}
			const accessToken = await mintDesktopToken(deps, user);
			return { accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, username: user.username };
		});

		// 桌面管理端代理用：为 admin 账号签发 JWT（发布审核在桌面管理系统做）
		app.post("/internal/desktop-admin-session", async (request, reply) => {
			const expected = process.env.NB_DESKTOP_SYNC_TOKEN ?? "";
			const got = request.headers["x-internal-token"];
			if (expected.length === 0 || got !== expected) {
				return reply.code(401).send({ error: { code: "UNAUTHORIZED", message: "invalid internal token" } });
			}
			const wantName = process.env.BOOTSTRAP_ADMIN_USERNAME ?? "admin";
			let admin = await deps.repos.users.findByUsername(wantName);
			if (admin === undefined || admin.role !== "admin") {
				const page = await deps.repos.users.list(200, 0);
				admin = page.rows.find((u) => u.role === "admin");
			}
			if (admin === undefined) {
				return reply.code(409).send({ error: { code: "NO_ADMIN", message: "no admin user exists" } });
			}
			const accessToken = await mintDesktopToken(deps, admin);
			return { accessToken, expiresIn: ACCESS_TOKEN_TTL_SECONDS, username: admin.username };
		});
	};
}
