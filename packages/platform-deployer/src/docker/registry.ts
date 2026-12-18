// Optional image registry support (NB_REGISTRY_URL).
//
// Without a registry every image the deployer builds — the base runtime and each release's
// `nexbuild-app/{slug}:r{seq}` — exists ONLY on the daemon that built it. A replacement node must
// then re-fetch the artifact from the object store and rebuild (minutes per release), and platform
// images must be rebuilt from source on every host. With a registry configured:
//
//   - after a successful build the image is tagged `{url}/{ref}` and pushed (best effort: a push
//     failure never fails the deploy — the image is already local and servable — it only means no
//     disaster-recovery copy exists, so it is logged and recorded in the operation result);
//   - when an image is missing locally it is pulled BEFORE falling back to the artifact+build path
//     (a pull failure likewise falls through, so a registry outage degrades to the slow path).
//
// Auth: when NB_REGISTRY_USERNAME is set, every pull/push carries the X-Registry-Auth header
// (base64 of {username,password,serveraddress}); otherwise the daemon's own credentials
// (~/.docker/config.json, e.g. mounted into the container) or anonymous access apply.
import type { Logger } from "../lib/log.ts";
import type { DockerEngine } from "./engine.ts";

export interface RegistryConfig {
	/** Registry host[:port][/namespace] — no scheme, no trailing slash; refs are `{url}/{imageRef}`. */
	url: string;
	/** Empty username = no X-Registry-Auth header (daemon credentials / anonymous). */
	username: string;
	password: string;
}

/**
 * Parse NB_REGISTRY_*. Unset/empty URL = feature off (null), which is the single-host default and
 * keeps that stack byte-identical in behaviour.
 */
export function loadRegistryConfig(env: NodeJS.ProcessEnv): RegistryConfig | null {
	const raw = (env.NB_REGISTRY_URL ?? "").trim();
	if (raw === "") return null;
	// Tolerate a pasted login URL: docker references carry no scheme, and `https://host/v2` would
	// produce an image name the reference grammar rejects (or worse, silently misparses).
	const url = raw.replace(/^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//, "").replace(/\/+$/, "");
	if (url === "") return null;
	return { url, username: (env.NB_REGISTRY_USERNAME ?? "").trim(), password: env.NB_REGISTRY_PASSWORD ?? "" };
}

/** The remote reference of a local image ref: `nexbuild-app/demo:r1` -> `{url}/nexbuild-app/demo:r1`. */
export function registryImageRef(config: RegistryConfig, imageRef: string): string {
	return `${config.url}/${imageRef}`;
}

/**
 * Split `repo[:tag]` for the push endpoint. The colon only separates a tag when it appears after
 * the last slash — `registry.example.com:5000/team/app` has no tag (docker defaults it to
 * `latest`), `registry.example.com:5000/team/app:r1` has tag `r1`.
 */
export function splitImageRef(ref: string): { name: string; tag: string } {
	const colon = ref.lastIndexOf(":");
	if (colon > ref.lastIndexOf("/")) return { name: ref.slice(0, colon), tag: ref.slice(colon + 1) };
	return { name: ref, tag: "latest" };
}

/** base64 X-Registry-Auth header value, or undefined when no credentials are configured. */
export function registryAuthHeader(config: RegistryConfig): string | undefined {
	if (config.username === "") return undefined;
	const payload = JSON.stringify({
		username: config.username,
		password: config.password,
		serveraddress: config.url,
	});
	return Buffer.from(payload, "utf8").toString("base64");
}

/**
 * Pull `{registry}/{imageRef}` and re-tag it onto the local ref. Returns false on ANY failure
 * (image not in the registry, auth, network) after a warn log — callers fall back to building, so
 * this never surfaces as a failed deployment by itself.
 */
export async function pullImageFromRegistry(
	engine: DockerEngine,
	config: RegistryConfig,
	imageRef: string,
	log: Logger,
): Promise<boolean> {
	const remoteRef = registryImageRef(config, imageRef);
	try {
		await engine.pullImage(remoteRef, { registryAuth: registryAuthHeader(config) });
		const { name, tag } = splitImageRef(imageRef);
		await engine.tagImage(remoteRef, name, tag);
		log.info("image restored from registry", { imageRef, remoteRef });
		return true;
	} catch (error) {
		log.warn("registry pull failed; falling back to the local build path", {
			remoteRef,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}

/**
 * Tag + push one local image to the registry, best effort (see the header comment for why a push
 * failure must not fail the deploy). Returns whether the registry now holds the image; the caller
 * records it in the operation result so operators can see missing DR copies.
 */
export async function pushImageToRegistry(
	engine: DockerEngine,
	config: RegistryConfig,
	imageRef: string,
	log: Logger,
): Promise<boolean> {
	const remoteRef = registryImageRef(config, imageRef);
	const { name, tag } = splitImageRef(remoteRef);
	try {
		await engine.tagImage(imageRef, name, tag);
		await engine.pushImage(name, tag, { registryAuth: registryAuthHeader(config) });
		log.info("image pushed to registry", { imageRef, remoteRef });
		return true;
	} catch (error) {
		log.warn("registry push failed; the image only exists on this daemon", {
			remoteRef,
			error: error instanceof Error ? error.message : String(error),
		});
		return false;
	}
}
