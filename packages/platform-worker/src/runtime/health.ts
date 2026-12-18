// Readiness probe for generated apps (taskbook §2): GET /health/live must answer 2xx; when that
// endpoint does not exist (404/405) the app is accepted as soon as GET / answers <500. Everything
// is injectable (fetch/sleep/clock) so the fallback logic is unit-tested without a network.
import { HEALTH_FALLBACK_PATH, HEALTH_LIVE_PATH } from "../backend/layout.ts";

export interface HealthResult {
	ok: boolean;
	/** path that satisfied the probe, null when the app never became ready */
	path: string | null;
	status: number | null;
	error: string | null;
}

export interface HealthProbeOptions {
	timeoutMs?: number;
	intervalMs?: number;
	/** per-request timeout */
	requestTimeoutMs?: number;
	host?: string;
	fetchImpl?: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
}

export type RuntimeProbe = (port: number, options?: HealthProbeOptions) => Promise<HealthResult>;

export const HEALTH_PROBE_TIMEOUT_MS = 60_000;
export const HEALTH_PROBE_INTERVAL_MS = 750;
const REQUEST_TIMEOUT_MS = 3_000;

interface Attempt {
	status: number | null;
	error: string | null;
}

const defaultSleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

async function tryGet(base: string, path: string, options: HealthProbeOptions): Promise<Attempt> {
	const fetchImpl = options.fetchImpl ?? fetch;
	try {
		const response = await fetchImpl(`${base}${path}`, {
			signal: AbortSignal.timeout(options.requestTimeoutMs ?? REQUEST_TIMEOUT_MS),
			redirect: "manual",
		});
		return { status: response.status, error: null };
	} catch (error) {
		return { status: null, error: error instanceof Error ? error.message : String(error) };
	}
}

/**
 * Poll until the app is ready or the budget is spent. A 2xx on /health/live wins; a 404/405 there
 * marks the endpoint as absent and switches to the "/" fallback with a <500 acceptance. Any other
 * status (or a refused connection) keeps polling — the app is starting, not unhealthy.
 */
export async function probeHttpReady(port: number, options: HealthProbeOptions = {}): Promise<HealthResult> {
	const timeoutMs = options.timeoutMs ?? HEALTH_PROBE_TIMEOUT_MS;
	const intervalMs = options.intervalMs ?? HEALTH_PROBE_INTERVAL_MS;
	const sleep = options.sleep ?? defaultSleep;
	const now = options.now ?? Date.now;
	const base = `http://${options.host ?? "127.0.0.1"}:${port}`;
	const deadline = now() + timeoutMs;
	let healthAbsent = false;
	let lastStatus: number | null = null;
	let lastError: string | null = null;
	for (;;) {
		if (!healthAbsent) {
			const health = await tryGet(base, HEALTH_LIVE_PATH, options);
			if (health.status !== null) {
				lastStatus = health.status;
				if (health.status >= 200 && health.status < 300) {
					return { ok: true, path: HEALTH_LIVE_PATH, status: health.status, error: null };
				}
				if (health.status === 404 || health.status === 405) healthAbsent = true;
			} else {
				lastError = health.error;
			}
		}
		if (healthAbsent) {
			const root = await tryGet(base, HEALTH_FALLBACK_PATH, options);
			if (root.status !== null) {
				lastStatus = root.status;
				if (root.status < 500) {
					return { ok: true, path: HEALTH_FALLBACK_PATH, status: root.status, error: null };
				}
			} else {
				lastError = root.error;
			}
		}
		if (now() >= deadline) {
			const detail = lastStatus === null ? (lastError ?? "no response") : `HTTP ${lastStatus}`;
			const reason = healthAbsent
				? `${HEALTH_LIVE_PATH} 不存在，且 ${HEALTH_FALLBACK_PATH} 未就绪（${detail}）`
				: detail;
			return { ok: false, path: null, status: lastStatus, error: reason };
		}
		await sleep(Math.max(1, Math.min(intervalMs, deadline - now())));
	}
}
