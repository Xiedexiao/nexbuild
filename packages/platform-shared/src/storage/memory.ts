// In-memory ObjectStore for tests: same contract, no network, no bucket to provision. Buffer-backed,
// so it suits fixtures and small artifacts only — never a real 100 MB server tar.
import { Readable } from "node:stream";
import { type ObjectStat, type ObjectStore, ObjectStoreError } from "./types.ts";

interface Stored {
	bytes: Uint8Array;
	contentType: string | null;
	lastModified: Date;
}

async function readAll(stream: Readable): Promise<Uint8Array> {
	const chunks: Uint8Array[] = [];
	for await (const chunk of stream) {
		chunks.push(typeof chunk === "string" ? Buffer.from(chunk, "utf8") : (chunk as Uint8Array));
	}
	return Buffer.concat(chunks);
}

export class MemoryObjectStore implements ObjectStore {
	private readonly objects = new Map<string, Stored>();

	async put(key: string, body: Readable | Uint8Array, contentType?: string): Promise<void> {
		const bytes = body instanceof Uint8Array ? body : await readAll(body);
		this.objects.set(key, { bytes, contentType: contentType ?? null, lastModified: new Date() });
	}

	async get(key: string): Promise<Readable> {
		const found = this.objects.get(key);
		if (found === undefined) throw new ObjectStoreError("get", key, "no such key");
		return Readable.from(Buffer.from(found.bytes));
	}

	async head(key: string): Promise<ObjectStat | null> {
		const found = this.objects.get(key);
		if (found === undefined) return null;
		return { size: found.bytes.byteLength, lastModified: found.lastModified };
	}

	async delete(key: string): Promise<void> {
		this.objects.delete(key);
	}

	/** test helpers */
	has(key: string): boolean {
		return this.objects.has(key);
	}

	contentTypeOf(key: string): string | null {
		return this.objects.get(key)?.contentType ?? null;
	}

	keys(): string[] {
		return [...this.objects.keys()];
	}
}
