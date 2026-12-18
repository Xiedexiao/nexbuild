// S3 implementation of ObjectStore. One client covers SeaweedFS, RustFS, MinIO and AWS S3 — they all
// speak the same API, and the only knob that differs in practice is path-style addressing (the
// non-AWS stores require it, which is why forcePathStyle defaults to on).

import { Readable } from "node:stream";
import {
	DeleteObjectCommand,
	GetObjectCommand,
	HeadObjectCommand,
	PutObjectCommand,
	S3Client,
} from "@aws-sdk/client-s3";
import { type ObjectStat, type ObjectStore, type ObjectStoreConfig, ObjectStoreError } from "./types.ts";

function describe(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

/** HEAD/GET on a missing key must read as "absent", not as a failure. */
function isNotFound(error: unknown): boolean {
	if (typeof error !== "object" || error === null) return false;
	const name = (error as { name?: unknown }).name;
	const status = (error as { $metadata?: { httpStatusCode?: unknown } }).$metadata?.httpStatusCode;
	return name === "NotFound" || name === "NoSuchKey" || status === 404;
}

export class S3ObjectStore implements ObjectStore {
	private readonly client: S3Client;
	private readonly bucket: string;

	constructor(config: ObjectStoreConfig) {
		this.bucket = config.bucket;
		this.client = new S3Client({
			endpoint: config.endpoint,
			region: config.region,
			forcePathStyle: config.forcePathStyle,
			// omit credentials entirely when unset so the SDK falls back to its own chain
			// (IRSA / ECS task role / ~/.aws/credentials), which is how AWS deployments run
			credentials:
				config.accessKeyId === "" || config.secretAccessKey === ""
					? undefined
					: { accessKeyId: config.accessKeyId, secretAccessKey: config.secretAccessKey },
		});
	}

	async put(key: string, body: Readable | Uint8Array, contentType?: string): Promise<void> {
		try {
			await this.client.send(
				new PutObjectCommand({ Bucket: this.bucket, Key: key, Body: body, ContentType: contentType }),
			);
		} catch (error) {
			throw new ObjectStoreError("put", key, describe(error));
		}
	}

	async get(key: string): Promise<Readable> {
		let body: unknown;
		try {
			const response = await this.client.send(new GetObjectCommand({ Bucket: this.bucket, Key: key }));
			body = response.Body;
		} catch (error) {
			throw new ObjectStoreError("get", key, describe(error));
		}
		// Node's HTTP handler yields an IncomingMessage (a Readable); a web stream would mean the
		// client was built for a non-Node runtime and must not be silently piped into fs writes
		if (body instanceof Readable) return body;
		throw new ObjectStoreError("get", key, "the store returned a non-stream body");
	}

	async head(key: string): Promise<ObjectStat | null> {
		try {
			const response = await this.client.send(new HeadObjectCommand({ Bucket: this.bucket, Key: key }));
			return { size: response.ContentLength ?? 0, lastModified: response.LastModified ?? null };
		} catch (error) {
			if (isNotFound(error)) return null;
			throw new ObjectStoreError("head", key, describe(error));
		}
	}

	async delete(key: string): Promise<void> {
		try {
			await this.client.send(new DeleteObjectCommand({ Bucket: this.bucket, Key: key }));
		} catch (error) {
			// S3 DELETE is idempotent: a missing key is already the desired end state
			if (isNotFound(error)) return;
			throw new ObjectStoreError("delete", key, describe(error));
		}
	}
}
