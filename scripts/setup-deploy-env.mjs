#!/usr/bin/env node
// Prepare deploy/.env for THIS machine so `docker compose up` works on any host that has Docker.
//
// Two host-specific facts worth checking:
//
// 1. The docker socket's location and group. The socket is `root:docker 0660` and its group id is
//    host-specific (989/999/1001 native Linux, 0 inside the Docker Desktop VM); rootless docker
//    also keeps the socket somewhere else entirely. The deployer container starts as root, reads
//    the mounted socket's gid and joins it itself (packages/platform-deployer/src/lib/privileges.ts),
//    so NOTHING needs to be written into deploy/.env for this — this script only reports the gid
//    for diagnostics and pins the socket PATH for non-standard installs.
// 2. Whether the pinned 172.31.240-242.0/24 subnets collide with a network that already exists.
//    Docker's own default address pool spans 172.17.0.0/16..172.31.255.0/24, so a machine with a
//    handful of existing networks can already own one of them — compose then fails with
//    "Pool overlaps with other one on this address space" before anything starts.
//
// This script reports (never silently rewrites) any subnet collision together with the variables
// to override.
//
// Usage:
//   node scripts/setup-deploy-env.mjs                  check, then create/patch deploy/.env
//   node scripts/setup-deploy-env.mjs --dry-run        print what would change, write nothing
//   node scripts/setup-deploy-env.mjs --socket /run/user/1000/docker.sock    rootless docker
//   node scripts/setup-deploy-env.mjs --image busybox:1.37   image used for the socket probe
import { execFileSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const REPO_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const DEPLOY_DIR = join(REPO_ROOT, "deploy");
const ENV_PATH = join(DEPLOY_DIR, ".env");
const ENV_EXAMPLE_PATH = join(DEPLOY_DIR, ".env.example");
const DEFAULT_SOCKET = "/var/run/docker.sock";
/** same image the compose `permissions` service uses, so it is normally already local */
const DEFAULT_PROBE_IMAGE = "busybox:1.37";
/** must stay in sync with deploy/docker-compose.yml and @nexbuild/platform-shared constants */
const DEFAULT_SUBNETS = {
	NB_INTERNAL_SUBNET: "172.31.240.0/24",
	NB_RUNTIME_SUBNET: "172.31.241.0/24",
	NB_EGRESS_SUBNET: "172.31.242.0/24",
};

function docker(args, options = {}) {
	return execFileSync("docker", args, { encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], ...options }).trim();
}

function parseArgs(argv) {
	const options = { socket: DEFAULT_SOCKET, image: DEFAULT_PROBE_IMAGE, dryRun: false };
	for (let i = 0; i < argv.length; i++) {
		const arg = argv[i];
		if (arg === "--dry-run") options.dryRun = true;
		else if (arg === "--socket") options.socket = argv[++i];
		else if (arg === "--image") options.image = argv[++i];
		else if (arg === "--help" || arg === "-h") options.help = true;
		else throw new Error(`unknown argument: ${arg} (see --help)`);
	}
	if (options.socket === undefined || options.socket === "") throw new Error("--socket needs a value");
	return options;
}

const USAGE = `Usage: node scripts/setup-deploy-env.mjs [--dry-run] [--socket PATH] [--image REF]

  --dry-run      print the detected values and the .env changes without writing
  --socket PATH  docker socket to mount and probe (default ${DEFAULT_SOCKET}; rootless docker
                 usually wants $XDG_RUNTIME_DIR/docker.sock)
  --image REF    image used for the socket probe (default ${DEFAULT_PROBE_IMAGE})
`;

/**
 * gid of the socket as seen from inside a container — diagnostics only. The deployer reads the
 * same gid itself at startup and joins the group, so this value is NOT written to deploy/.env.
 */
function detectSocketGid(socket, image) {
	const out = docker(["run", "--rm", "--entrypoint", "stat", "-v", `${socket}:${socket}`, image, "-c", "%g", socket]);
	const gid = Number.parseInt(out.split("\n").pop() ?? "", 10);
	if (!Number.isInteger(gid) || gid < 0) {
		throw new Error(`could not read the gid of ${socket} (stat printed ${JSON.stringify(out)})`);
	}
	return gid;
}

/** compose project name (the `name:` at the top of deploy/docker-compose.yml) = owner of our networks */
function composeProjectName() {
	const compose = readFileSync(join(DEPLOY_DIR, "docker-compose.yml"), "utf8");
	return /^name:\s*(\S+)\s*$/m.exec(compose)?.[1] ?? "";
}

function cidrToRange(cidr) {
	const [address, bits] = cidr.split("/");
	const octets = (address ?? "").split(".").map((part) => Number.parseInt(part, 10));
	if (octets.length !== 4 || octets.some((octet) => !Number.isInteger(octet) || octet < 0 || octet > 255)) {
		return null;
	}
	const start = octets.reduce((acc, octet) => acc * 256 + octet, 0);
	const prefix = Number.parseInt(bits ?? "32", 10);
	const size = prefix >= 0 && prefix <= 32 ? 2 ** (32 - prefix) : 1;
	return { start, end: start + size - 1, cidr };
}

/** Subnets of every network that already exists on this daemon, minus this stack's own. */
function existingSubnets(ownProject) {
	const ids = docker(["network", "ls", "-q", "--no-trunc"]).split("\n").filter((id) => id !== "");
	if (ids.length === 0) return [];
	// the project label identifies networks a previous `docker compose up` of THIS stack created;
	// reporting them as collisions would tell every existing install to renumber itself
	const format = '{{.Name}}|{{if .Labels}}{{index .Labels "com.docker.compose.project"}}{{end}}|{{range .IPAM.Config}}{{.Subnet}} {{end}}';
	const lines = docker(["network", "inspect", ...ids, "--format", format]).split("\n");
	const found = [];
	for (const line of lines) {
		const [name, project, subnets] = line.trim().split("|");
		if (project !== undefined && project !== "" && project === ownProject) continue;
		for (const cidr of (subnets ?? "").trim().split(/\s+/)) {
			const range = cidr === "" ? null : cidrToRange(cidr);
			if (range !== null) found.push({ name: name ?? "?", ...range });
		}
	}
	return found;
}

/** Which of the configured subnets an already-existing network would collide with. */
function findSubnetCollisions(existing, subnets) {
	const collisions = [];
	for (const [variable, cidr] of Object.entries(subnets)) {
		const wanted = cidrToRange(cidr);
		if (wanted === null) continue;
		for (const found of existing) {
			if (found.start <= wanted.end && wanted.start <= found.end) {
				collisions.push({ variable, cidr, network: found.name, other: found.cidr });
			}
		}
	}
	return collisions;
}

/**
 * How many app containers a subnet can hold. App containers take a dynamic address from docker's
 * IPAM on nexbuild_runtime, so this number IS the ceiling on concurrently published apps:
 * network address + broadcast + gateway are not assignable.
 */
function subnetCapacity(cidr) {
	const range = cidrToRange(cidr);
	if (range === null) return null;
	const total = range.end - range.start + 1;
	return total > 4 ? total - 3 : total;
}

/** Replace `KEY=...` in place (keeping comments) or append it; returns the new content. */
function upsertEnvKey(content, key, value, comment) {
	const pattern = new RegExp(`^${key}=.*$`, "m");
	if (pattern.test(content)) return content.replace(pattern, `${key}=${value}`);
	const block = comment === undefined ? `${key}=${value}\n` : `${comment}\n${key}=${value}\n`;
	return content.endsWith("\n") || content === "" ? `${content}${block}` : `${content}\n${block}`;
}

function readOrCreateEnv(dryRun) {
	if (existsSync(ENV_PATH)) return { content: readFileSync(ENV_PATH, "utf8"), created: false };
	if (!existsSync(ENV_EXAMPLE_PATH)) throw new Error(`neither ${ENV_PATH} nor ${ENV_EXAMPLE_PATH} exists`);
	let content = readFileSync(ENV_EXAMPLE_PATH, "utf8");
	// the example secret is committed to the repo, so a copy of it must never be used as-is
	content = upsertEnvKey(content, "JWT_SECRET", randomBytes(32).toString("hex"));
	if (!dryRun) writeFileSync(ENV_PATH, content);
	return { content, created: true };
}

function envValue(content, key) {
	const match = new RegExp(`^${key}=(.*)$`, "m").exec(content);
	return match?.[1]?.trim() ?? "";
}

function main() {
	const argv = process.argv.slice(2);
	const options = parseArgs(argv);
	if (options.help === true) {
		process.stdout.write(USAGE);
		return;
	}

	let serverVersion;
	try {
		serverVersion = docker(["version", "--format", "{{.Server.Version}}"]);
	} catch (error) {
		throw new Error(`cannot reach the Docker daemon: ${String(error).split("\n")[0]}`);
	}

	let gid = null;
	let gidProbeError = null;
	try {
		gid = detectSocketGid(options.socket, options.image);
	} catch (error) {
		// non-fatal: the deployer probes the gid itself at startup; this is diagnostics only
		gidProbeError = String(error).split("\n")[0];
	}

	const { content, created } = readOrCreateEnv(options.dryRun);
	// the subnets that will actually take effect: deploy/.env wins over the compose defaults
	const subnets = Object.fromEntries(
		Object.entries(DEFAULT_SUBNETS).map(([key, fallback]) => {
			const configured = envValue(content, key);
			return [key, configured === "" ? fallback : configured];
		}),
	);
	const collisions = findSubnetCollisions(existingSubnets(composeProjectName()), subnets);
	let next = content;
	// only pin the socket path when it is not the default, so a plain Linux host keeps a clean .env
	if (options.socket !== DEFAULT_SOCKET) {
		next = upsertEnvKey(next, "DOCKER_SOCKET_HOST", options.socket, "# non-default docker socket (probed by scripts/setup-deploy-env.mjs)");
		next = upsertEnvKey(next, "DOCKER_SOCKET", options.socket);
	}
	const changed = next !== content;
	if (changed && !options.dryRun) writeFileSync(ENV_PATH, next);

	const lines = [
		`docker engine ${serverVersion}`,
		created ? `created ${ENV_PATH} from .env.example with a fresh JWT_SECRET` : `checked ${ENV_PATH}`,
		gid === null
			? `socket ${options.socket}: gid probe failed (${gidProbeError}); the deployer will probe again at startup`
			: `socket ${options.socket} -> gid ${gid} (deployer joins it automatically at startup)`,
	];
	if (options.socket !== DEFAULT_SOCKET) lines.push(`DOCKER_SOCKET_HOST=${options.socket} written`);
	if (options.dryRun) lines.push("--dry-run: no file was written");
	if (envValue(next, "BOOTSTRAP_ADMIN_PASSWORD") === "") {
		lines.push("WARNING: BOOTSTRAP_ADMIN_PASSWORD is empty; the admin account cannot be created on first start");
	}
	const capacity = subnetCapacity(subnets.NB_RUNTIME_SUBNET ?? "");
	lines.push(
		capacity === null
			? `runtime subnet ${subnets.NB_RUNTIME_SUBNET} is not a parseable IPv4 CIDR`
			: `runtime subnet ${subnets.NB_RUNTIME_SUBNET} -> at most ~${capacity} concurrently published apps` +
			" (widen NB_RUNTIME_SUBNET in deploy/.env to raise it, e.g. 172.30.0.0/16 = 65533)",
	);
	if (collisions.length > 0) {
		lines.push("");
		lines.push("SUBNET COLLISION — `docker compose up` will fail until these are overridden in deploy/.env:");
		for (const collision of collisions) {
			lines.push(
				`  ${collision.variable}=${collision.cidr} overlaps network "${collision.network}" (${collision.other})`,
			);
		}
		lines.push(
			"  Pick a free range, e.g. NB_INTERNAL_SUBNET=172.30.240.0/24 " +
			"NB_RUNTIME_SUBNET=172.30.0.0/16 NB_EGRESS_SUBNET=172.30.242.0/24",
		);
	} else {
		lines.push(`subnets ${Object.values(subnets).join(", ")} are free on this daemon`);
	}
	process.stdout.write(`${lines.join("\n")}\n`);
}

try {
	main();
} catch (error) {
	process.stderr.write(`setup-deploy-env: ${error instanceof Error ? error.message : String(error)}\n`);
	process.exitCode = 1;
}
