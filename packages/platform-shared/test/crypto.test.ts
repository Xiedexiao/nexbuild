import { describe, expect, it } from "vitest";
import { decryptApiKey, encryptApiKey, hashPassword, maskApiKey, verifyPassword } from "../src/crypto.ts";

const MASTER = "test-master-secret";

describe("password hashing", () => {
	it("round-trips scrypt hashes with the documented format", async () => {
		const stored = await hashPassword("correct-horse-battery");
		expect(stored.startsWith("scrypt$16384$8$1$")).toBe(true);
		expect(stored.split("$")).toHaveLength(6);
		await expect(verifyPassword("correct-horse-battery", stored)).resolves.toBe(true);
		await expect(verifyPassword("wrong-password", stored)).resolves.toBe(false);
	});

	it("produces distinct salts per hash", async () => {
		expect(await hashPassword("same-input")).not.toBe(await hashPassword("same-input"));
	});

	it("rejects malformed stored hashes without throwing", async () => {
		await expect(verifyPassword("x", "")).resolves.toBe(false);
		await expect(verifyPassword("x", "bcrypt$1$2$3$4$5")).resolves.toBe(false);
		await expect(verifyPassword("x", "scrypt$a$b$c$d$e")).resolves.toBe(false);
		await expect(verifyPassword("x", "scrypt$16384$8$1$!!not-base64!!$AAAA")).resolves.toBe(false);
	});
});

describe("api key encryption", () => {
	it("round-trips AES-256-GCM ciphertext", () => {
		const sealed = encryptApiKey(MASTER, "sk-upstream-value");
		expect(sealed.startsWith("v1.")).toBe(true);
		expect(decryptApiKey(MASTER, sealed)).toBe("sk-upstream-value");
	});

	it("fails closed on wrong secret, tampering, and malformed input", () => {
		const sealed = encryptApiKey(MASTER, "sk-upstream-value");
		expect(decryptApiKey("other-secret", sealed)).toBeUndefined();
		const parts = sealed.split(".");
		expect(decryptApiKey(MASTER, `${parts[0]}.${parts[1]}.deadbeef`)).toBeUndefined();
		expect(decryptApiKey(MASTER, "garbage")).toBeUndefined();
		expect(decryptApiKey(MASTER, "v1.onlytwoparts")).toBeUndefined();
	});

	it("produces distinct ciphertexts per encryption (random IV)", () => {
		expect(encryptApiKey(MASTER, "same")).not.toBe(encryptApiKey(MASTER, "same"));
	});
});

describe("maskApiKey", () => {
	it("keeps only a short prefix and suffix", () => {
		expect(maskApiKey("sk-upstream-1234567890")).toBe("sk-…7890");
		expect(maskApiKey("short")).toBe("…");
		expect(maskApiKey("12345678")).toBe("…");
	});
});
