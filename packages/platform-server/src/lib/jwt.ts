// JWT issuing/verification: jose HS256, iss=nexbuild, aud=nexbuild-web, 12h (§10).
import {
	ACCESS_TOKEN_TTL_SECONDS,
	JWT_AUDIENCE,
	JWT_ISSUER,
	ROLE_ADMIN,
	ROLE_USER,
	type UserRole,
} from "@nexbuild/platform-shared";
import { jwtVerify, SignJWT } from "jose";
import { ApiError } from "./errors.ts";

export interface AccessTokenClaims {
	sub: string;
	username: string;
	role: UserRole;
}

function encodeSecret(secret: string): Uint8Array {
	return new TextEncoder().encode(secret);
}

export async function signAccessToken(secret: string, claims: AccessTokenClaims): Promise<string> {
	const nowSeconds = Math.floor(Date.now() / 1000);
	return await new SignJWT({ username: claims.username, role: claims.role })
		.setProtectedHeader({ alg: "HS256", typ: "JWT" })
		.setSubject(claims.sub)
		.setIssuer(JWT_ISSUER)
		.setAudience(JWT_AUDIENCE)
		.setIssuedAt(nowSeconds)
		.setExpirationTime(nowSeconds + ACCESS_TOKEN_TTL_SECONDS)
		.sign(encodeSecret(secret));
}

export async function verifyAccessToken(secret: string, token: string): Promise<AccessTokenClaims> {
	let payload: { sub?: unknown; username?: unknown; role?: unknown };
	try {
		const verified = await jwtVerify(token, encodeSecret(secret), {
			issuer: JWT_ISSUER,
			audience: JWT_AUDIENCE,
			algorithms: ["HS256"],
			clockTolerance: 30,
		});
		payload = verified.payload;
	} catch (error) {
		const message =
			error instanceof Error && error.name === "JWTExpired" ? "access token expired" : "invalid access token";
		throw ApiError.unauthorized(message);
	}
	const { sub, username, role } = payload;
	if (typeof sub !== "string" || sub.length === 0) {
		throw ApiError.unauthorized("invalid access token: missing subject");
	}
	if (typeof username !== "string" || username.length === 0) {
		throw ApiError.unauthorized("invalid access token: missing username");
	}
	if (role !== ROLE_ADMIN && role !== ROLE_USER) {
		throw ApiError.unauthorized("invalid access token: bad role");
	}
	return { sub, username, role };
}
