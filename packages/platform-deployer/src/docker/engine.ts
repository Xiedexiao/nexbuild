// Typed Docker Engine API client speaking HTTP over the mounted unix socket (node:http with
// `socketPath`). No docker CLI, no dockerode, no new dependencies (20-deployment.md §2).
//
// The API version is negotiated once via GET /version and every later call is prefixed with
// /v{ApiVersion} so the wire format is pinned instead of silently tracking the daemon default.
import { request as httpRequest, type IncomingMessage } from "node:http";
import type { Logger } from "../lib/log.ts";
import type {
	EngineBuildResult,
	EngineContainerCreateBody,
	EngineContainerCreated,
	EngineContainerInspect,
	EngineContainerSummary,
	EngineImageInspect,
	EngineNetworkInspect,
	EngineVersion,
	EngineVolumeInspect,
} from "./types.ts";

export class DockerApiError extends Error {
	readonly status: number;
	readonly method: string;
	readonly path: string;
	readonly body: string;

	constructor(method: string, path: string, status: number, body: string) {
		super(`docker ${method} ${path} -> ${status}: ${body.slice(0, 400)}`);
		this.name = "DockerApiError";
		this.status = status;
		this.method = method;
		this.path = path;
		this.body = body;
	}

	get notFound(): boolean {
		return this.status === 404;
	}
}

/**
 * Image reference -> Engine API path segment. `repository[:tag]` keeps its colon: the daemon parses
 * the path itself, and percent-encoding ":" makes it reject the reference ("invalid reference
 * format"). The reference is validated here instead, so a hostile slug can never inject path
 * segments.
 */
/**
 * Docker's reference grammar (distribution/reference), which is stricter than "no spaces": a
 * repository component is `alphanumeric (separator alphanumeric)*` with separator = `.` | `_` | `__`
 * | `-+`. A SINGLE `-` adjacent to `_` (e.g. `e2e-_v-m5-3y`, produced by the old slug normalizer) is
 * therefore invalid and the daemon answers 400 "invalid reference format" — validate here so the
 * deployer fails with a clear message instead of a daemon error, and so the defect cannot come back.
 */
const ALPHANUMERIC = "[a-z0-9]+";
const SEPARATOR = "(?:[._]|__|-+)";
const PATH_COMPONENT = `${ALPHANUMERIC}(?:${SEPARATOR}${ALPHANUMERIC})*`;
const NAME_PATTERN = new RegExp(`^${PATH_COMPONENT}(?:/${PATH_COMPONENT})*$`);
const TAG_PATTERN = /^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$/;
/**
 * Registry domain as the FIRST name component: `host[:port]` where host is lowercase alphanumeric
 * with single `.`/`-` separators. distribution/reference only reads the first component as a domain
 * when it contains `.`, contains `:` or is `localhost` — anything else stays a plain path component,
 * where a colon is illegal. That is what makes `registry.example.com:5000/team/app:r1` valid while
 * `nexbuild-app:demo:r1` stays rejected.
 */
const DOMAIN_PATTERN = /^(?:localhost|[a-z0-9]+(?:[.-][a-z0-9]+)*)(?::[0-9]+)?$/;

function isValidImageName(name: string): boolean {
	if (NAME_PATTERN.test(name)) return true;
	const slash = name.indexOf("/");
	if (slash <= 0) return false;
	const first = name.slice(0, slash);
	const isDomain = first === "localhost" || first.includes(".") || first.includes(":");
	return isDomain && DOMAIN_PATTERN.test(first) && NAME_PATTERN.test(name.slice(slash + 1));
}

export function dockerImagePath(ref: string): string {
	const colon = ref.lastIndexOf(":");
	const hasTag = colon > ref.lastIndexOf("/");
	const name = hasTag ? ref.slice(0, colon) : ref;
	const tag = hasTag ? ref.slice(colon + 1) : null;
	const valid = isValidImageName(name) && (tag === null || TAG_PATTERN.test(tag));
	if (!valid) {
		throw new DockerApiError("GET", `/images/${ref}/json`, 400, `invalid image reference: ${ref}`);
	}
	return ref;
}

export interface DockerEngineOptions {
	socketPath: string;
	log?: Logger;
	/** per-request inactivity budget (builds/streams override it) */
	defaultTimeoutMs?: number;
}

interface RawResult {
	status: number;
	headers: IncomingMessage["headers"];
	body: string;
}

const BUILD_TIMEOUT_MS = 15 * 60_000;
/** Inactivity budget for registry pulls/pushes: layer transfers on slow links rival build times. */
const TRANSFER_TIMEOUT_MS = 15 * 60_000;

/**
 * Fail on in-band errors of an NDJSON stream endpoint (pull/push): the daemon reports a missing
 * manifest, auth failure or blob error as a 200 response whose stream lines carry {"error":...}.
 */
function assertNoStreamError(method: string, path: string, body: string): void {
	for (const line of body.split("\n")) {
		const trimmed = line.trim();
		if (trimmed === "") continue;
		let parsed: { error?: string; errorDetail?: { message?: string } };
		try {
			parsed = JSON.parse(trimmed) as typeof parsed;
		} catch {
			continue;
		}
		if (parsed.error !== undefined) {
			throw new DockerApiError(method, path, 500, parsed.errorDetail?.message ?? parsed.error);
		}
	}
}

export class DockerEngine {
	private readonly socketPath: string;
	private readonly log: Logger | undefined;
	private readonly defaultTimeoutMs: number;
	private prefix = "";
	private version: EngineVersion | null = null;

	constructor(options: DockerEngineOptions) {
		this.socketPath = options.socketPath;
		this.log = options.log;
		this.defaultTimeoutMs = options.defaultTimeoutMs ?? 60_000;
	}

	get apiVersion(): string {
		return this.version?.ApiVersion ?? "unknown";
	}

	/** GET /version — also usable as a liveness probe for the mounted socket. */
	async negotiate(): Promise<EngineVersion> {
		const result = await this.raw({ method: "GET", path: "/version", versioned: false });
		const parsed = JSON.parse(result.body) as EngineVersion;
		this.version = parsed;
		this.prefix = `/v${parsed.ApiVersion}`;
		return parsed;
	}

	async ping(): Promise<boolean> {
		try {
			const result = await this.raw({ method: "GET", path: "/_ping", versioned: false, timeoutMs: 5000 });
			return result.status === 200;
		} catch {
			return false;
		}
	}

	// --- images -------------------------------------------------------------------------------

	async inspectImage(ref: string): Promise<EngineImageInspect | null> {
		try {
			const result = await this.raw({ method: "GET", path: `/images/${dockerImagePath(ref)}/json` });
			return JSON.parse(result.body) as EngineImageInspect;
		} catch (error) {
			if (error instanceof DockerApiError && error.notFound) return null;
			throw error;
		}
	}

	async tagImage(source: string, repo: string, tag: string): Promise<void> {
		await this.raw({
			method: "POST",
			path: `/images/${dockerImagePath(source)}/tag?repo=${encodeURIComponent(repo)}&tag=${encodeURIComponent(tag)}`,
		});
	}

	/**
	 * POST /build with an in-memory tar context. The response is a newline-delimited JSON stream;
	 * `aux.ID` carries the resulting image id (BuildKit) and `stream` lines are kept as the build log.
	 */
	async buildImage(input: {
		tag: string;
		context: Buffer;
		dockerfile?: string;
		labels?: Record<string, string>;
		noCache?: boolean;
	}): Promise<EngineBuildResult> {
		const query = new URLSearchParams({
			t: input.tag,
			dockerfile: input.dockerfile ?? "Dockerfile",
			rm: "1",
			forcerm: "1",
		});
		if (input.noCache === true) query.set("nocache", "1");
		if (input.labels !== undefined) query.set("labels", JSON.stringify(input.labels));
		const result = await this.raw({
			method: "POST",
			path: `/build?${query.toString()}`,
			body: input.context,
			headers: { "content-type": "application/x-tar" },
			timeoutMs: BUILD_TIMEOUT_MS,
		});
		const lines = result.body.split("\n").filter((line) => line.trim() !== "");
		const stream: string[] = [];
		let imageId = "";
		for (const line of lines) {
			let parsed: { stream?: string; aux?: { ID?: string }; error?: string; errorDetail?: { message?: string } };
			try {
				parsed = JSON.parse(line) as typeof parsed;
			} catch {
				stream.push(line);
				continue;
			}
			if (parsed.error !== undefined) {
				throw new DockerApiError("POST", "/build", 500, parsed.errorDetail?.message ?? parsed.error);
			}
			if (parsed.aux?.ID !== undefined && parsed.aux.ID !== "") imageId = parsed.aux.ID;
			if (parsed.stream !== undefined) {
				const text = parsed.stream.trimEnd();
				if (text !== "") stream.push(text);
				const match = /^Successfully built ([0-9a-f]{12,})/.exec(text);
				if (match !== null) imageId = match[1];
			}
		}
		if (imageId === "") {
			throw new DockerApiError("POST", "/build", 500, `build produced no image id: ${stream.slice(-5).join(" | ")}`);
		}
		this.log?.info("image built", { tag: input.tag, imageId: imageId.slice(0, 19) });
		return { imageId, stream };
	}

	/**
	 * POST /images/create — pull `ref` from its registry. The daemon answers 200 with an NDJSON
	 * progress stream and reports failures INSIDE that stream ({"error":...} lines) as often as it
	 * fails the request itself, so every line is scanned. `registryAuth` is the base64
	 * X-Registry-Auth header value (docker/registry.ts builds it); omitted = the daemon's own
	 * credentials (config.json) or anonymous.
	 */
	async pullImage(ref: string, options: { registryAuth?: string } = {}): Promise<void> {
		dockerImagePath(ref);
		const headers: Record<string, string> = {};
		if (options.registryAuth !== undefined) headers["x-registry-auth"] = options.registryAuth;
		const result = await this.raw({
			method: "POST",
			path: `/images/create?fromImage=${encodeURIComponent(ref)}`,
			headers,
			timeoutMs: TRANSFER_TIMEOUT_MS,
		});
		assertNoStreamError("POST", "/images/create", result.body);
		this.log?.info("image pulled", { ref });
	}

	/**
	 * POST /images/{name}/push — push one tag of a local image. `name` is the full remote
	 * repository (registry host[:port]/path) and `tag` the single tag to push; the same NDJSON
	 * in-band error convention as pull applies.
	 */
	async pushImage(name: string, tag: string, options: { registryAuth?: string } = {}): Promise<void> {
		// Validate the composed reference (name alone cannot express the tag grammar), push by name.
		dockerImagePath(`${name}:${tag}`);
		const headers: Record<string, string> = {};
		if (options.registryAuth !== undefined) headers["x-registry-auth"] = options.registryAuth;
		const result = await this.raw({
			method: "POST",
			path: `/images/${name}/push?tag=${encodeURIComponent(tag)}`,
			headers,
			timeoutMs: TRANSFER_TIMEOUT_MS,
		});
		assertNoStreamError("POST", `/images/${name}/push`, result.body);
		this.log?.info("image pushed", { name, tag });
	}

	// --- containers ---------------------------------------------------------------------------

	async createContainer(body: EngineContainerCreateBody, name: string): Promise<EngineContainerCreated> {
		const result = await this.raw({
			method: "POST",
			path: `/containers/create?name=${encodeURIComponent(name)}`,
			body: Buffer.from(JSON.stringify(body), "utf8"),
			headers: { "content-type": "application/json" },
		});
		return JSON.parse(result.body) as EngineContainerCreated;
	}

	async inspectContainer(idOrName: string): Promise<EngineContainerInspect | null> {
		try {
			const result = await this.raw({ method: "GET", path: `/containers/${encodeURIComponent(idOrName)}/json` });
			return JSON.parse(result.body) as EngineContainerInspect;
		} catch (error) {
			if (error instanceof DockerApiError && error.notFound) return null;
			throw error;
		}
	}

	async listContainers(filters: { label?: string[]; all?: boolean } = {}): Promise<EngineContainerSummary[]> {
		const query = new URLSearchParams({ all: filters.all === false ? "0" : "1" });
		if (filters.label !== undefined) {
			const map: Record<string, string[]> = { label: filters.label };
			query.set("filters", JSON.stringify(map));
		}
		const result = await this.raw({ method: "GET", path: `/containers/json?${query.toString()}` });
		return JSON.parse(result.body) as EngineContainerSummary[];
	}

	async startContainer(id: string): Promise<void> {
		await this.raw({ method: "POST", path: `/containers/${encodeURIComponent(id)}/start`, timeoutMs: 120_000 });
	}

	async stopContainer(id: string, graceSeconds: number): Promise<void> {
		await this.raw({
			method: "POST",
			path: `/containers/${encodeURIComponent(id)}/stop?t=${graceSeconds}`,
			timeoutMs: (graceSeconds + 30) * 1000,
		});
	}

	async restartContainer(id: string, graceSeconds: number): Promise<void> {
		await this.raw({
			method: "POST",
			path: `/containers/${encodeURIComponent(id)}/restart?t=${graceSeconds}`,
			timeoutMs: (graceSeconds + 30) * 1000,
		});
	}

	async removeContainer(id: string, options: { force?: boolean; volumes?: boolean } = {}): Promise<void> {
		const query = new URLSearchParams({
			force: options.force === false ? "0" : "1",
			v: options.volumes === true ? "1" : "0",
		});
		await this.raw({ method: "DELETE", path: `/containers/${encodeURIComponent(id)}?${query.toString()}` });
	}

	// --- networks -----------------------------------------------------------------------------

	async inspectNetwork(nameOrId: string): Promise<EngineNetworkInspect | null> {
		try {
			const result = await this.raw({ method: "GET", path: `/networks/${encodeURIComponent(nameOrId)}` });
			return JSON.parse(result.body) as EngineNetworkInspect;
		} catch (error) {
			if (error instanceof DockerApiError && error.notFound) return null;
			throw error;
		}
	}

	async connectNetwork(
		network: string,
		containerId: string,
		endpoint: { aliases?: string[]; ipv4Address?: string },
	): Promise<void> {
		const body: Record<string, unknown> = { Container: containerId };
		const endpointConfig: Record<string, unknown> = {};
		if (endpoint.aliases !== undefined) endpointConfig.Aliases = endpoint.aliases;
		if (endpoint.ipv4Address !== undefined) endpointConfig.IPAMConfig = { IPv4Address: endpoint.ipv4Address };
		if (Object.keys(endpointConfig).length > 0) body.EndpointConfig = endpointConfig;
		await this.raw({
			method: "POST",
			path: `/networks/${encodeURIComponent(network)}/connect`,
			body: Buffer.from(JSON.stringify(body), "utf8"),
			headers: { "content-type": "application/json" },
		});
	}

	async disconnectNetwork(network: string, containerId: string, force = true): Promise<void> {
		await this.raw({
			method: "POST",
			path: `/networks/${encodeURIComponent(network)}/disconnect`,
			body: Buffer.from(JSON.stringify({ Container: containerId, Force: force }), "utf8"),
			headers: { "content-type": "application/json" },
		});
	}

	// --- volumes ------------------------------------------------------------------------------

	async inspectVolume(name: string): Promise<EngineVolumeInspect | null> {
		try {
			const result = await this.raw({ method: "GET", path: `/volumes/${encodeURIComponent(name)}` });
			return JSON.parse(result.body) as EngineVolumeInspect;
		} catch (error) {
			if (error instanceof DockerApiError && error.notFound) return null;
			throw error;
		}
	}

	async createVolume(name: string, labels: Record<string, string> = {}): Promise<EngineVolumeInspect> {
		const result = await this.raw({
			method: "POST",
			path: "/volumes/create",
			body: Buffer.from(JSON.stringify({ Name: name, Labels: labels }), "utf8"),
			headers: { "content-type": "application/json" },
		});
		return JSON.parse(result.body) as EngineVolumeInspect;
	}

	async removeVolume(name: string, force = false): Promise<void> {
		await this.raw({ method: "DELETE", path: `/volumes/${encodeURIComponent(name)}?force=${force ? "1" : "0"}` });
	}

	// --- streams: logs + archive ---------------------------------------------------------------

	/** GET /containers/{id}/logs (non-TTY => 8-byte multiplexed frames), demultiplexed to text lines. */
	async containerLogs(id: string, options: { tail?: number; timestamps?: boolean } = {}): Promise<string> {
		const query = new URLSearchParams({
			stdout: "1",
			stderr: "1",
			timestamps: options.timestamps === true ? "1" : "0",
			tail: String(options.tail ?? 200),
		});
		const stream = await this.openStream({
			method: "GET",
			path: `/containers/${encodeURIComponent(id)}/logs?${query.toString()}`,
			timeoutMs: 60_000,
		});
		const chunks: Buffer[] = [];
		for await (const chunk of stream) chunks.push(Buffer.from(chunk as Buffer));
		return demultiplexDockerStream(Buffer.concat(chunks));
	}

	/**
	 * GET /containers/{id}/archive?path=… — the Engine streams the path as a tar archive. Used to
	 * read an app data volume without mounting it into the deployer (read-only, size-capped by the
	 * caller). Works for running containers and for stopped/created ones.
	 */
	async archive(containerId: string, path: string): Promise<IncomingMessage> {
		return this.openStream({
			method: "GET",
			path: `/containers/${encodeURIComponent(containerId)}/archive?path=${encodeURIComponent(path)}`,
			timeoutMs: 120_000,
		});
	}

	// --- internals ----------------------------------------------------------------------------

	private async raw(options: {
		method: string;
		path: string;
		body?: Buffer | string;
		headers?: Record<string, string>;
		timeoutMs?: number;
		/** false for the unversioned /version and /_ping endpoints */
		versioned?: boolean;
	}): Promise<RawResult> {
		const response = await this.openStream(options);
		const chunks: Buffer[] = [];
		for await (const chunk of response) chunks.push(Buffer.from(chunk as Buffer));
		const body = Buffer.concat(chunks).toString("utf8");
		const status = response.statusCode ?? 0;
		if (status < 200 || status >= 300) {
			throw new DockerApiError(options.method, options.path, status, body);
		}
		return { status, headers: response.headers, body };
	}

	private openStream(options: {
		method: string;
		path: string;
		body?: Buffer | string;
		headers?: Record<string, string>;
		timeoutMs?: number;
		versioned?: boolean;
	}): Promise<IncomingMessage> {
		const path = options.versioned === false ? options.path : `${this.prefix}${options.path}`;
		const headers: Record<string, string> = { host: "docker", ...(options.headers ?? {}) };
		if (options.body !== undefined) {
			headers["content-length"] = String(Buffer.byteLength(options.body));
		}
		return new Promise<IncomingMessage>((resolve, reject) => {
			const req = httpRequest({ socketPath: this.socketPath, path, method: options.method, headers }, (response) =>
				resolve(response),
			);
			req.setTimeout(options.timeoutMs ?? this.defaultTimeoutMs, () => {
				req.destroy(new Error(`docker ${options.method} ${path} timed out`));
			});
			req.on("error", (error) => reject(error));
			if (options.body !== undefined) req.write(options.body);
			req.end();
		});
	}
}

export interface DemuxFrame {
	stream: 1 | 2;
	text: string;
}

/**
 * Docker multiplexes non-TTY log/attach streams as [stream(1) 000 size(4 BE)] frames. A stream that
 * does not start with a valid header (TTY containers, plain text) is returned as-is on stdout.
 */
export function demultiplexDockerStream(buffer: Buffer): string {
	let offset = 0;
	let out = "";
	let sawFrame = false;
	while (offset + 8 <= buffer.length) {
		const streamType = buffer[offset];
		if (
			(streamType !== 1 && streamType !== 2) ||
			buffer[offset + 1] !== 0 ||
			buffer[offset + 2] !== 0 ||
			buffer[offset + 3] !== 0
		) {
			break;
		}
		const size = buffer.readUInt32BE(offset + 4);
		if (size > buffer.length - offset - 8) break;
		sawFrame = true;
		out += buffer.subarray(offset + 8, offset + 8 + size).toString("utf8");
		offset += 8 + size;
	}
	if (!sawFrame) return buffer.toString("utf8");
	return out + buffer.subarray(offset).toString("utf8");
}

/** Split raw docker log text into lines, dropping the trailing empty line. */
export function splitLogLines(text: string): string[] {
	return text.split("\n").filter((line, index, all) => !(index === all.length - 1 && line === ""));
}
