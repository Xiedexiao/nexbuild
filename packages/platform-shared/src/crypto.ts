// Node-only crypto helpers. FROZEN CONTRACT additions — used by platform-server (password hashing,
// api_key encryption at write time) and platform-worker (api_key decryption when materializing
// agent config). Both sides MUST share this implementation; do not fork it into a workflow package.
// Subpath export "@nexbuild/platform-shared/crypto"; never import from the browser-safe root entry.
import { createCipheriv, createDecipheriv, hkdfSync, randomBytes, scrypt, timingSafeEqual } from "node:crypto";

// ---------- passwords (baseline §10: node:crypto scrypt, salt16, keylen64) ----------

const SCRYPT_N = 16384;
const SCRYPT_R = 8;
const SCRYPT_P = 1;
const SCRYPT_KEYLEN = 64;
const SCRYPT_SALT_BYTES = 16;
const SCRYPT_MAXMEM = 512 * 1024 * 1024;

/**
 * Async scrypt. The synchronous form cost ~50-100 ms of pure CPU per call ON the event loop, so ten
 * concurrent logins froze the whole api replica for about a second — health probe and SSE heartbeats
 * included. The async form runs on libuv's threadpool; the stored hash format is unchanged, so
 * existing nb_users rows keep verifying.
 */
function deriveScrypt(
	password: string,
	salt: Buffer,
	keylen: number,
	n: number,
	r: number,
	p: number,
): Promise<Buffer> {
	return new Promise((resolve, reject) => {
		scrypt(password, salt, keylen, { N: n, r, p, maxmem: SCRYPT_MAXMEM }, (error, derived) => {
			if (error !== null) reject(error);
			else resolve(derived);
		});
	});
}

/** Hash a plaintext password: `scrypt$N$r$p$<b64url salt>$<b64url digest>`. */
export async function hashPassword(password: string): Promise<string> {
	const salt = randomBytes(SCRYPT_SALT_BYTES);
	const digest = await deriveScrypt(password, salt, SCRYPT_KEYLEN, SCRYPT_N, SCRYPT_R, SCRYPT_P);
	return `scrypt$${SCRYPT_N}$${SCRYPT_R}$${SCRYPT_P}$${salt.toString("base64url")}$${digest.toString("base64url")}`;
}

/** Constant-time verify against a stored hash; malformed hashes always return false. */
export async function verifyPassword(password: string, stored: string): Promise<boolean> {
	const parts = stored.split("$");
	if (parts.length !== 6 || parts[0] !== "scrypt") return false;
	const n = Number.parseInt(parts[1] ?? "", 10);
	const r = Number.parseInt(parts[2] ?? "", 10);
	const p = Number.parseInt(parts[3] ?? "", 10);
	if (!Number.isInteger(n) || n <= 0 || !Number.isInteger(r) || r <= 0 || !Number.isInteger(p) || p <= 0) {
		return false;
	}
	let salt: Buffer;
	let expected: Buffer;
	try {
		salt = Buffer.from(parts[4] ?? "", "base64url");
		expected = Buffer.from(parts[5] ?? "", "base64url");
	} catch (_malformedBase64) {
		return false;
	}
	if (expected.length === 0) return false;
	const digest = await deriveScrypt(password, salt, expected.length, n, r, p);
	return digest.length === expected.length && timingSafeEqual(digest, expected);
}

// ---------- provider api_key encryption (baseline §10: AES-256-GCM, key = HKDF(JWT_SECRET)) ----------

const CIPHER_PREFIX = "v1.";
const HKDF_INFO = "nexbuild-provider-api-key/v1";
const GCM_IV_BYTES = 12;

function deriveAesKey(masterSecret: string): Buffer {
	return Buffer.from(
		hkdfSync("sha256", Buffer.from(masterSecret, "utf8"), Buffer.alloc(0), Buffer.from(HKDF_INFO, "utf8"), 32),
	);
}

/** Encrypt a provider api key for at-rest storage: `v1.<b64url iv>.<b64url ciphertext||tag>`. */
export function encryptApiKey(masterSecret: string, plaintext: string): string {
	const iv = randomBytes(GCM_IV_BYTES);
	const cipher = createCipheriv("aes-256-gcm", deriveAesKey(masterSecret), iv);
	const sealed = Buffer.concat([cipher.update(plaintext, "utf8"), cipher.final(), cipher.getAuthTag()]);
	return `${CIPHER_PREFIX}${iv.toString("base64url")}.${sealed.toString("base64url")}`;
}

/** Decrypt a stored api key; returns undefined on malformed input or auth-tag mismatch (fail-closed). */
export function decryptApiKey(masterSecret: string, stored: string): string | undefined {
	if (!stored.startsWith(CIPHER_PREFIX)) return undefined;
	const parts = stored.slice(CIPHER_PREFIX.length).split(".");
	if (parts.length !== 2) return undefined;
	let iv: Buffer;
	let sealed: Buffer;
	try {
		iv = Buffer.from(parts[0] ?? "", "base64url");
		sealed = Buffer.from(parts[1] ?? "", "base64url");
	} catch (_malformedBase64) {
		return undefined;
	}
	if (iv.length !== GCM_IV_BYTES || sealed.length <= 16) return undefined;
	try {
		const decipher = createDecipheriv("aes-256-gcm", deriveAesKey(masterSecret), iv);
		decipher.setAuthTag(sealed.subarray(sealed.length - 16));
		return Buffer.concat([decipher.update(sealed.subarray(0, sealed.length - 16)), decipher.final()]).toString(
			"utf8",
		);
	} catch (_authTagMismatch) {
		return undefined;
	}
}

/** Display mask for admin DTOs: keep a short prefix/suffix hint, never the full key. */
export function maskApiKey(plaintext: string): string {
	if (plaintext.length <= 8) return "…";
	return `${plaintext.slice(0, 3)}…${plaintext.slice(-4)}`;
}
