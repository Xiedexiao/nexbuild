// F5 download capability tokens.
// The export download URL is a short-lived, signed capability so the browser can stream a ZIP
// without putting the platform JWT in a query string. HMAC-SHA256 over a context-prefixed body,
// keyed by JWT_SECRET: no new secret, no new dependency, and a token minted for one project cannot
// be replayed against another (projectId is inside the signed body and re-checked by the route).
import { createHmac, timingSafeEqual } from "node:crypto";

export const EXPORT_TOKEN_TTL_SECONDS = 300;
const SIGNING_CONTEXT = "nb-export-token-v1";

export interface ExportTokenClaims {
	projectId: string;
	/** User the capability was minted for (audit trail); the route still enforces project access. */
	userId: string;
	/** Expiry, epoch seconds. */
	exp: number;
}

export interface SignedExportToken {
	token: string;
	expiresAt: Date;
}

function signature(secret: string, body: string): string {
	return createHmac("sha256", secret).update(`${SIGNING_CONTEXT}.${body}`).digest("base64url");
}

export function signExportToken(
	secret: string,
	input: { projectId: string; userId: string; ttlSeconds?: number; now?: number },
): SignedExportToken {
	const now = input.now ?? Date.now();
	const ttlSeconds = input.ttlSeconds ?? EXPORT_TOKEN_TTL_SECONDS;
	const claims: ExportTokenClaims = {
		projectId: input.projectId,
		userId: input.userId,
		exp: Math.floor(now / 1000) + ttlSeconds,
	};
	const body = Buffer.from(JSON.stringify(claims), "utf8").toString("base64url");
	return { token: `${body}.${signature(secret, body)}`, expiresAt: new Date(claims.exp * 1000) };
}

/** Verify signature + expiry; returns null for anything malformed, forged, or expired. */
export function verifyExportToken(secret: string, token: string, now: number = Date.now()): ExportTokenClaims | null {
	const separator = token.lastIndexOf(".");
	if (separator <= 0 || separator === token.length - 1) return null;
	const body = token.slice(0, separator);
	const provided = Buffer.from(token.slice(separator + 1), "base64url");
	const expected = Buffer.from(signature(secret, body), "base64url");
	if (provided.length !== expected.length || !timingSafeEqual(provided, expected)) return null;
	let claims: ExportTokenClaims;
	try {
		const parsed = JSON.parse(Buffer.from(body, "base64url").toString("utf8")) as Partial<ExportTokenClaims>;
		if (typeof parsed.projectId !== "string" || typeof parsed.userId !== "string" || typeof parsed.exp !== "number") {
			return null;
		}
		claims = { projectId: parsed.projectId, userId: parsed.userId, exp: parsed.exp };
	} catch {
		return null;
	}
	if (!Number.isFinite(claims.exp) || claims.exp * 1000 <= now) return null;
	return claims;
}
