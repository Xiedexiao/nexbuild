import { Readable } from "node:stream";
import { describe, expect, test } from "vitest";
import { createObjectStore } from "../src/storage/index.ts";
import { MemoryObjectStore } from "../src/storage/memory.ts";
import { S3ObjectStore } from "../src/storage/s3.ts";
import { loadObjectStoreConfig, ObjectStoreError, releaseArtifactKey } from "../src/storage/types.ts";

/**
 * Object storage is OPTIONAL: with no endpoint/bucket the platform keeps using the local
 * RELEASES_DIR, which is what every single-host install runs today. These tests pin that "disabled"
 * contract as hard as the enabled one, so clustering can never silently change single-host behaviour.
 */
describe("loadObjectStoreConfig", () => {
	test("is disabled unless BOTH endpoint and bucket are set", () => {
		expect(loadObjectStoreConfig({})).toBeNull();
		expect(loadObjectStoreConfig({ NB_OBJECT_STORE_ENDPOINT: "http://seaweedfs:8333" })).toBeNull();
		expect(loadObjectStoreConfig({ NB_OBJECT_STORE_BUCKET: "nexbuild" })).toBeNull();
		expect(loadObjectStoreConfig({ NB_OBJECT_STORE_ENDPOINT: "", NB_OBJECT_STORE_BUCKET: "" })).toBeNull();
	});

	test("parses a SeaweedFS/RustFS-style config with safe defaults", () => {
		const config = loadObjectStoreConfig({
			NB_OBJECT_STORE_ENDPOINT: "http://seaweedfs:8333",
			NB_OBJECT_STORE_BUCKET: "nexbuild",
			NB_OBJECT_STORE_ACCESS_KEY: "ak",
			NB_OBJECT_STORE_SECRET_KEY: "sk",
		});
		expect(config).toEqual({
			endpoint: "http://seaweedfs:8333",
			bucket: "nexbuild",
			region: "us-east-1",
			accessKeyId: "ak",
			secretAccessKey: "sk",
			// path-style is the default: the non-AWS S3 implementations require it
			forcePathStyle: true,
			prefix: "nexbuild",
		});
	});

	test("credentials may stay empty so the SDK's own chain (IRSA/env) applies", () => {
		const config = loadObjectStoreConfig({
			NB_OBJECT_STORE_ENDPOINT: "https://s3.amazonaws.com",
			NB_OBJECT_STORE_BUCKET: "nexbuild",
		});
		expect(config?.accessKeyId).toBe("");
		expect(config?.secretAccessKey).toBe("");
	});

	test("honours an explicit region, prefix and virtual-host addressing", () => {
		const config = loadObjectStoreConfig({
			NB_OBJECT_STORE_ENDPOINT: "https://rustfs.internal",
			NB_OBJECT_STORE_BUCKET: "b",
			NB_OBJECT_STORE_REGION: "cn-north-1",
			NB_OBJECT_STORE_PREFIX: "/team-a/prod/",
			NB_OBJECT_STORE_PATH_STYLE: "0",
		});
		expect(config?.region).toBe("cn-north-1");
		expect(config?.prefix).toBe("team-a/prod");
		expect(config?.forcePathStyle).toBe(false);
	});

	test("an empty prefix falls back to the default instead of producing //releases keys", () => {
		const config = loadObjectStoreConfig({
			NB_OBJECT_STORE_ENDPOINT: "http://x",
			NB_OBJECT_STORE_BUCKET: "b",
			NB_OBJECT_STORE_PREFIX: "  /  ",
		});
		expect(config?.prefix).toBe("nexbuild");
	});
});

describe("releaseArtifactKey", () => {
	const config = {
		endpoint: "http://x",
		bucket: "b",
		region: "us-east-1",
		accessKeyId: "",
		secretAccessKey: "",
		forcePathStyle: true,
		prefix: "nexbuild",
	};

	test("addresses one release's artifact tar by project and sequence", () => {
		expect(releaseArtifactKey(config, "01a0d513-1233-7b05-b4df-15d8d21bdd04", 7)).toBe(
			"nexbuild/releases/01a0d513-1233-7b05-b4df-15d8d21bdd04/7/artifact.tar",
		);
	});

	test("different releases of one project never share a key", () => {
		const keys = [1, 2, 3].map((seq) => releaseArtifactKey(config, "p", seq));
		expect(new Set(keys).size).toBe(3);
	});
});

describe("MemoryObjectStore", () => {
	const key = "nexbuild/releases/p/1/artifact.tar";

	test("round-trips a buffer body", async () => {
		const store = new MemoryObjectStore();
		await store.put(key, Buffer.from("payload"), "application/x-tar");
		expect(store.contentTypeOf(key)).toBe("application/x-tar");
		const head = await store.head(key);
		expect(head).toEqual({ size: 7, lastModified: head?.lastModified });
		const stream = await store.get(key);
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(chunk as Buffer);
		expect(Buffer.concat(chunks).toString("utf8")).toBe("payload");
	});

	test("round-trips a stream body by draining it", async () => {
		const store = new MemoryObjectStore();
		await store.put(key, Readable.from([Buffer.from("ab"), Buffer.from("cd")]));
		expect((await store.head(key))?.size).toBe(4);
	});

	test("get on a missing key raises ObjectStoreError, head returns null", async () => {
		const store = new MemoryObjectStore();
		expect(await store.head("nope")).toBeNull();
		await expect(store.get("nope")).rejects.toBeInstanceOf(ObjectStoreError);
		await expect(store.get("nope")).rejects.toThrow(/no such key/);
	});

	test("delete is idempotent", async () => {
		const store = new MemoryObjectStore();
		await store.put(key, Buffer.from("x"));
		await store.delete(key);
		expect(store.has(key)).toBe(false);
		await expect(store.delete(key)).resolves.toBeUndefined();
	});
});

describe("createObjectStore", () => {
	test("builds an S3 store without touching the network", () => {
		const config = loadObjectStoreConfig({
			NB_OBJECT_STORE_ENDPOINT: "http://127.0.0.1:1",
			NB_OBJECT_STORE_BUCKET: "b",
		});
		expect(config).not.toBeNull();
		if (config === null) return;
		expect(createObjectStore(config)).toBeInstanceOf(S3ObjectStore);
	});
});
