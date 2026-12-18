// Minimal Prometheus text exposition (format 0.0.4), hand-rolled to match this repo's
// zero-dependency style (the ZIP writer, tar reader and Docker Engine client are hand-rolled too).
// Only the series needed to answer "is this replica healthy, and how loaded is it" are exposed:
// request counters, a latency histogram, live SSE streams, pg pool saturation, queue depths and the
// rate-limit rejections.
//
// Label cardinality is the one thing that can go wrong here, so the request route label is Fastify's
// registered route template (request.routeOptions.url), never the raw URL: using the raw path would
// create one time series per project id and eventually OOM the scraper.
export const HTTP_BUCKETS_SECONDS: readonly number[] = [0.005, 0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 10, 30];

interface CounterSeries {
	value: number;
}

interface HistogramSeries {
	buckets: number[];
	sum: number;
	count: number;
}

function labelKey(labels: Record<string, string>): string {
	return Object.keys(labels)
		.sort()
		.map((name) => `${name}=${labels[name]}`)
		.join(",");
}

function renderLabels(labels: Record<string, string>, extra?: [string, string]): string {
	const entries = Object.keys(labels)
		.sort()
		.map((name) => [name, labels[name]] as [string, string]);
	if (extra !== undefined) entries.push(extra);
	if (entries.length === 0) return "";
	const body = entries
		.map(([name, value]) => `${name}="${value.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`)
		.join(",");
	return `{${body}}`;
}

export interface PoolState {
	total: number;
	available: number;
	waiting: number;
}

export interface PlatformMetrics {
	/** One finished HTTP response. `route` MUST be the registered route template. */
	observeRequest(route: string, method: string, status: number, durationSeconds: number): void;
	observeRateLimited(scope: "login" | "api"): void;
	setSseConnections(count: number): void;
	setPool(state: PoolState): void;
	setQueueDepth(queue: string, state: string, depth: number): void;
	setReplicaInfo(version: string, runtimeMode: string): void;
	/** Prometheus text exposition of every series collected so far. */
	render(): string;
}

export function createMetrics(): PlatformMetrics {
	const requests = new Map<string, CounterSeries>();
	const requestLabels = new Map<string, Record<string, string>>();
	const durations = new Map<string, HistogramSeries>();
	const durationLabels = new Map<string, Record<string, string>>();
	const rateLimited = new Map<string, number>();
	let sseConnections = 0;
	let pool: PoolState = { total: 0, available: 0, waiting: 0 };
	const queueDepths = new Map<string, number>();
	let replicaInfo: { version: string; runtimeMode: string } | null = null;

	return {
		observeRequest(route, method, status, durationSeconds) {
			const labels = { method, route, status: String(status) };
			const key = labelKey(labels);
			const existing = requests.get(key);
			if (existing === undefined) {
				requests.set(key, { value: 1 });
				requestLabels.set(key, labels);
			} else {
				existing.value += 1;
			}
			const series = durations.get(route);
			if (series === undefined) {
				durations.set(route, {
					buckets: HTTP_BUCKETS_SECONDS.map(() => 0),
					sum: durationSeconds,
					count: 1,
				});
				durationLabels.set(route, { route });
			} else {
				series.sum += durationSeconds;
				series.count += 1;
				HTTP_BUCKETS_SECONDS.forEach((bound, index) => {
					if (durationSeconds <= bound) series.buckets[index] = (series.buckets[index] ?? 0) + 1;
				});
			}
		},
		observeRateLimited(scope) {
			rateLimited.set(scope, (rateLimited.get(scope) ?? 0) + 1);
		},
		setSseConnections(count) {
			sseConnections = count;
		},
		setPool(state) {
			pool = state;
		},
		setQueueDepth(queue, state, depth) {
			queueDepths.set(`${queue}\u0000${state}`, depth);
		},
		setReplicaInfo(version, runtimeMode) {
			replicaInfo = { version, runtimeMode };
		},
		render() {
			const lines: string[] = [];
			if (replicaInfo !== null) {
				lines.push("# HELP nb_build_info Build and mode of this replica (value is always 1).");
				lines.push("# TYPE nb_build_info gauge");
				lines.push(
					`nb_build_info${renderLabels({
						version: replicaInfo.version,
						runtime_mode: replicaInfo.runtimeMode,
					})} 1`,
				);
			}
			lines.push("# HELP nb_http_requests_total HTTP responses by method, route template and status.");
			lines.push("# TYPE nb_http_requests_total counter");
			for (const [key, series] of requests) {
				lines.push(`nb_http_requests_total${renderLabels(requestLabels.get(key) ?? {})} ${series.value}`);
			}
			lines.push("# HELP nb_http_request_duration_seconds HTTP response latency by route template.");
			lines.push("# TYPE nb_http_request_duration_seconds histogram");
			for (const [route, series] of durations) {
				const labels = durationLabels.get(route) ?? { route };
				HTTP_BUCKETS_SECONDS.forEach((bound, index) => {
					lines.push(
						`nb_http_request_duration_seconds_bucket${renderLabels(labels, ["le", String(bound)])} ${
							series.buckets[index] ?? 0
						}`,
					);
				});
				lines.push(
					`nb_http_request_duration_seconds_bucket${renderLabels(labels, ["le", "+Inf"])} ${series.count}`,
				);
				lines.push(`nb_http_request_duration_seconds_sum${renderLabels(labels)} ${series.sum}`);
				lines.push(`nb_http_request_duration_seconds_count${renderLabels(labels)} ${series.count}`);
			}
			lines.push("# HELP nb_rate_limited_total Requests rejected by a rate-limit budget, by scope.");
			lines.push("# TYPE nb_rate_limited_total counter");
			for (const [scope, count] of rateLimited) {
				lines.push(`nb_rate_limited_total${renderLabels({ scope })} ${count}`);
			}
			lines.push("# HELP nb_sse_connections Live SSE streams on this replica.");
			lines.push("# TYPE nb_sse_connections gauge");
			lines.push(`nb_sse_connections ${sseConnections}`);
			lines.push("# HELP nb_pg_pool Postgres pool saturation of this replica.");
			lines.push("# TYPE nb_pg_pool gauge");
			lines.push(`nb_pg_pool${renderLabels({ state: "total" })} ${pool.total}`);
			lines.push(`nb_pg_pool${renderLabels({ state: "available" })} ${pool.available}`);
			lines.push(`nb_pg_pool${renderLabels({ state: "waiting" })} ${pool.waiting}`);
			// BullMQ has no separate dead-letter queue: the per-queue `failed` set IS the DLQ, and jobs
			// stay in it for 7 days (QUEUE_JOB_OPTIONS.removeOnFail). Alert on state="failed" growing.
			lines.push("# HELP nb_queue_depth BullMQ job counts per queue and state.");
			lines.push("# TYPE nb_queue_depth gauge");
			for (const [composite, depth] of queueDepths) {
				const separator = composite.indexOf("\u0000");
				lines.push(
					`nb_queue_depth${renderLabels({
						queue: composite.slice(0, separator),
						state: composite.slice(separator + 1),
					})} ${depth}`,
				);
			}
			lines.push("# HELP nb_process_uptime_seconds Seconds since this replica started.");
			lines.push("# TYPE nb_process_uptime_seconds gauge");
			lines.push(`nb_process_uptime_seconds ${process.uptime().toFixed(3)}`);
			lines.push("# HELP nb_process_resident_memory_bytes Resident set size of this replica.");
			lines.push("# TYPE nb_process_resident_memory_bytes gauge");
			lines.push(`nb_process_resident_memory_bytes ${process.memoryUsage.rss()}`);
			return `${lines.join("\n")}\n`;
		},
	};
}
