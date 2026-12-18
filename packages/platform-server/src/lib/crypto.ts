// Provider api-key vault: AES-256-GCM at rest, key derived from JWT_SECRET via HKDF.
// Implementation lives in the frozen shared contract (platform-shared/crypto) so the worker
// can decrypt with the same derivation; this module only binds it to the configured secret.
import { decryptApiKey, encryptApiKey, maskApiKey } from "@nexbuild/platform-shared/crypto";

export interface ApiKeyVault {
	/** Encrypt a plaintext api key for storage in nb_providers.api_key_cipher. */
	encrypt(plaintext: string): string;
	/** Decrypt a stored cipher; null when absent, malformed, or the secret changed. */
	decrypt(stored: string | null): string | null;
	/** Display mask (first 3, last 4) derived from the stored cipher; null when unavailable. */
	mask(stored: string | null): string | null;
}

export function createApiKeyVault(masterSecret: string): ApiKeyVault {
	return {
		encrypt(plaintext: string): string {
			return encryptApiKey(masterSecret, plaintext);
		},
		decrypt(stored: string | null): string | null {
			if (stored === null || stored.length === 0) return null;
			return decryptApiKey(masterSecret, stored) ?? null;
		},
		mask(stored: string | null): string | null {
			const plaintext = this.decrypt(stored);
			if (plaintext === null) return null;
			return maskApiKey(plaintext);
		},
	};
}

export { maskApiKey };
