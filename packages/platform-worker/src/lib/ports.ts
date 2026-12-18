// Worker-side port allocation: previews 4100-4199, published node runtimes 4300-4399 (frozen
// platform-shared constants, overridable per node via explicit env vars or platform-wide via the
// admin-configured nb_settings port-range keys). The probe is injected so tests can mock bind
// results; the production probe binds a throwaway net server.
import { createServer } from "node:net";
import { PREVIEW_PORT_MAX, PREVIEW_PORT_MIN } from "@nexbuild/platform-shared";

export type PortProbe = (port: number) => Promise<boolean>;

/**
 * Effective port range for one lane: an explicitly set env value is the operator's per-node override
 * (HA node compose pins the host-published range); otherwise the admin-configured setting governs.
 */
export function resolvePortRange(
	envMin: number | null,
	envMax: number | null,
	settingsMin: number,
	settingsMax: number,
): { min: number; max: number } {
	return { min: envMin ?? settingsMin, max: envMax ?? settingsMax };
}

/** First bindable port in [min, max]; `probe(port) === true` means the port can be bound now. */
export async function choosePort(probe: PortProbe, min = PREVIEW_PORT_MIN, max = PREVIEW_PORT_MAX): Promise<number> {
	for (let port = min; port <= max; port++) {
		if (await probe(port)) return port;
	}
	throw new Error(`no free preview port available in range ${min}-${max}`);
}

/** Real probe: try to bind host:port, close immediately. */
export function netBindProbe(host = "0.0.0.0"): PortProbe {
	return (port: number) =>
		new Promise<boolean>((resolve) => {
			const server = createServer();
			let done = false;
			const finish = (ok: boolean): void => {
				if (done) return;
				done = true;
				resolve(ok);
			};
			server.once("error", () => finish(false));
			server.once("listening", () => {
				server.close(() => finish(true));
			});
			server.listen(port, host);
		});
}

/**
 * A port is only free until some child actually binds it. A preview allocates its web port and its
 * api port back-to-back (and runtimes allocate while previews are starting), so the raw bind probe
 * would happily hand out the same port twice; PortAllocator keeps an in-process reservation set and
 * releases a port when its child is gone.
 */
export class PortAllocator {
	private probe: PortProbe;
	private reserved = new Set<number>();

	constructor(probe: PortProbe) {
		this.probe = probe;
	}

	async allocate(min: number, max: number): Promise<number> {
		for (let port = min; port <= max; port++) {
			if (this.reserved.has(port)) continue;
			if (await this.probe(port)) {
				this.reserved.add(port);
				return port;
			}
		}
		throw new Error(`no free port available in range ${min}-${max}`);
	}

	release(port: number): void {
		this.reserved.delete(port);
	}

	isReserved(port: number): boolean {
		return this.reserved.has(port);
	}

	reservedPorts(): number[] {
		return [...this.reserved].sort((a, b) => a - b);
	}
}
