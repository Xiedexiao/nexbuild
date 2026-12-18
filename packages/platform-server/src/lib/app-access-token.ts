// B2 app-access capability tokens: private published apps are gated behind a short-lived,
// signed URL parameter that is exchanged for a path-scoped cookie.
//
// The browser opens `/apps/{slug}/?nb_access=<token>` (a plain navigation, so it cannot carry the
// bearer token). The token is HMAC-SHA256 over a context-prefixed body keyed by JWT_SECRET — same
// construction as the F5 export tokens, different signing context — and binds {slug, userId, exp}:
// a token minted for one app cannot be replayed against another, and the gate re-checks that the
// user still exists, is active, and owns the project (or is an admin).
import { createHmac, timingSafeEqual } from "node:crypto";

/** 15 minutes: long enough to open the app, short enough to be a real capability. */
export const APP_ACCESS_TOKEN_TTL_SECONDS = 15 * 60;
/** Cookie carrying the same token after the first query-parameter exchange. */
export const APP_ACCESS_COOKIE = "nb_app_access";

/**
 * Cookie Path for the exchanged capability: 恒为 "/".
 *
 * 前缀无关优先（取舍说明）：平台以 hash 路由 + 全站相对地址实现任意前缀零配置反代，
 * 服务端对挂载前缀完全无知（外部 nginx 剥前缀后平台只看到根路径）。若把 Path 收窄到
 * "/apps/"，则子路径部署时浏览器侧路径为 /xxx/apps/*，不匹配 "/apps/" 前缀，cookie 不会
 * 回传，私有应用登录态失效；而服务端无从得知 /xxx 前缀。因此 Path 恒为 "/"。
 * 放弃 Path 收窄的安全纵深风险可控：token 仍为同域 HttpOnly + SameSite=Lax，JS 无法读取、
 * 跨站不携带，且短时（~15 分钟）过期；Path=/ 仅意味着同域其他路径也会携带该 cookie，
 * 而该 cookie 只在 /apps 门卡处被校验，对其他端点无授权作用。
 */
export const APP_ACCESS_COOKIE_PATH = "/";

const SIGNING_CONTEXT = "nb-app-access-token-v1";

export interface AppAccessClaims {
	/** App the capability was minted for; re-checked by the /apps gate. */
	slug: string;
	/** User the capability was minted for (owner or admin); re-validated per request. */
	userId: string;
	/** Expiry, epoch seconds. */
	exp: number;
}

export interface SignedAppAccessToken {
	token: string;
	expiresAt: Date;
}

function signature(secret: string, body: string): string {
	return createHmac("sha256", secret).update(`${SIGNING_CONTEXT}.${body}`).digest("base64url");
}

export function signAppAccessToken(
	secret: string,
	input: { slug: string; userId: string; ttlSeconds?: number; now?: number },
): SignedAppAccessToken {
	const now = input.now ?? Date.now();
	const ttlSeconds = input.ttlSeconds ?? APP_ACCESS_TOKEN_TTL_SECONDS;
	const claims: AppAccessClaims = {
		slug: input.slug,
		userId: input.userId,
		exp: Math.floor(now / 1000) + ttlSeconds,
	};
	const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
	return { token: `${body}.${signature(secret, body)}`, expiresAt: new Date(claims.exp * 1000) };
}

/** Verify signature + expiry; returns null for anything malformed, forged, or expired. */
export function verifyAppAccessToken(secret: string, token: string, now: number = Date.now()): AppAccessClaims | null {
	const separator = token.lastIndexOf(".");
	if (separator <= 0 || separator === token.length - 1) return null;
	const body = token.slice(0, separator);
	const provided = Buffer.from(token.slice(separator + 1), "base64url");
	const expected = Buffer.from(signature(secret, body), "base64url");
	if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
	let claims: AppAccessClaims;
	try {
		const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<AppAccessClaims>;
		if (typeof parsed.slug !== "string" || typeof parsed.userId !== "string" || typeof parsed.exp !== "number") {
			return null;
		}
		claims = { slug: parsed.slug, userId: parsed.userId, exp: parsed.exp };
	} catch {
		return null;
	}
	if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return null;
	return claims;
}

/** Set-Cookie value for the exchanged capability (HttpOnly: the app never needs to read it). */
export function appAccessCookieHeader(token: string, ttlSeconds: number, secure: boolean): string {
	const parts = [
		`${APP_ACCESS_COOKIE}=${token}`,
		`Path=${APP_ACCESS_COOKIE_PATH}`,
		"HttpOnly",
		"SameSite=Lax",
		`Max-Age=${ttlSeconds}`,
	];
	if (secure) parts.push("Secure");
	return parts.join("; ");
}

/** Read one cookie value out of a raw Cookie header. */
export function readCookie(cookieHeader: string | undefined, name: string): string | null {
	if (cookieHeader === undefined || cookieHeader.length === 0) return null;
	for (const part of cookieHeader.split(";")) {
		const separator = part.indexOf("=");
		if (separator <= 0) continue;
		if (part.slice(0, separator).trim() !== name) continue;
		return part.slice(separator + 1).trim();
	}
	return null;
}
