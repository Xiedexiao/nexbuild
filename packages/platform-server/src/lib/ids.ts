// ID and slug helpers: uuid v7 (time-ordered), nanoid-style slugs, workspace dir naming (§4).
import { createHash, randomBytes, randomInt } from "node:crypto";
import { ApiError } from "./errors.ts";

const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isUuid(value: string): boolean {
	return UUID_RE.test(value);
}

/** Validate a uuid route param/query; throws VALIDATION on malformed input. */
export function assertUuid(value: string, label = "id"): string {
	if (!isUuid(value)) {
		throw ApiError.validation(`invalid ${label}: expected uuid`);
	}
	return value;
}

/**
 * UUID v7: 48-bit unix-ms timestamp, version 7, RFC 4122 variant, remaining bits random.
 * Time-ordered ids keep btree indexes append-only (baseline §4 convention).
 */
export function uuidv7(now: number = Date.now()): string {
	const bytes = randomBytes(16);
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	view.setUint32(0, Math.floor(now / 0x10000));
	view.setUint16(4, now % 0x10000);
	bytes[6] = ((bytes[6] ?? 0) & 0x0f) | 0x70;
	bytes[8] = ((bytes[8] ?? 0) & 0x3f) | 0x80;
	const hex = bytes.toString("hex");
	return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}

/** nanoid-style URL-safe alphabet (64 chars, no bias with randomInt(64)). */
const SLUG_ALPHABET = "0123456789abcdefghijklmnopqrstuvwxyzABCDEFGHIJKLMNOPQRSTUVWXYZ_-";

export function generateSlug(size = 8): string {
	let slug = "";
	for (let i = 0; i < size; i++) {
		slug += SLUG_ALPHABET[randomInt(SLUG_ALPHABET.length)];
	}
	return slug;
}

/**
 * Project slug base: slugify(name) — lowercase ASCII alphanumerics joined by dashes.
 * Non-latin names (e.g. Chinese "应用") collapse to the fallback so slugs stay URL-safe.
 */
export function slugifyBase(name: string, fallback = "app"): string {
	const ascii = name
		.normalize("NFKD")
		.replace(/[\u0300-\u036f]/g, "")
		.toLowerCase()
		.replace(/[^a-z0-9]+/g, "-")
		.replace(/^-+|-+$/g, "")
		.slice(0, 32)
		.replace(/-+$/g, "");
	return ascii.length > 0 ? ascii : fallback;
}

/** Frozen convention: slug = slugify(name||"应用") + short random suffix; caller retries on 23505. */
export function projectSlug(name: string): string {
	return `${slugifyBase(name)}-${generateSlug(8)}`;
}

/** Per-project workspace directory name: sha256hex(projectId).slice(0, 24) (constants.ts convention). */
export function workspaceDirName(projectId: string): string {
	return createHash("sha256").update(projectId).digest("hex").slice(0, 24);
}
