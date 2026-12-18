import { useSyncExternalStore } from "react";
import { API_BASE } from "../api/client";

/**
 * 后端连通性探测 hook（全应用唯一的连通性判定来源，禁止在页面里再做一次性探测）。
 *
 * 设计目标（平台规则 15：探测必须可恢复，禁止一次性失败横幅永久固化）：
 * - 探测无鉴权 GET {API_BASE}/health（backend/src/server.ts 提供，返回 {ok:true}）；
 * - 失败自动指数退避重试：2s/4s/8s/16s…上限 30s；任一次成功即恢复 ok 并重置退避；
 * - 失败文案区分两类：unreachable=平台层不可达（网络错误/超时、HTTP 409/502/503），
 *   error=接口异常（404/其他 4xx/5xx，横幅展示具体状态码）；
 * - window online 与页面重新可见时立即补测；业务请求失败时可调用 requestBackendHealthCheck() 立即探测；
 * - 单例 store：多处 useBackendHealth() 共享同一条探测循环，不会重复轮询。
 */

export type BackendHealthStatus = "initial" | "ok" | "unreachable" | "error";

export interface BackendHealthState {
	/** initial：尚未得到首个探测结论；ok：可达；unreachable：平台层不可达；error：接口异常 */
	status: BackendHealthStatus;
	/** 是否有探测请求在途 */
	checking: boolean;
	/** 最近一次失败细节（"HTTP 502"、"网络错误或超时"）；ok 时为 null */
	detail: string | null;
	/** 距下一次自动探测的秒数（失败态供横幅展示倒计时；ok 时为健康慢轮询间隔，无需展示） */
	retryInSeconds: number;
}

/** 平台层不可达特征：预览代理 409（后端实例未就绪）、运行时 502/503（转发失败/后端未就绪）。 */
const PLATFORM_UNREACHABLE_STATUSES: ReadonlySet<number> = new Set([409, 502, 503]);

const BASE_BACKOFF_SECONDS = 2;
const MAX_BACKOFF_SECONDS = 30;
/** 健康状态下的慢速轮询间隔（秒）：后端在用户停留期间死掉时，横幅能主动发现。 */
const HEALTHY_POLL_SECONDS = 30;
const REQUEST_TIMEOUT_MS = 5_000;
/** requestBackendHealthCheck 的节流窗口（毫秒），防止业务请求风暴触发探测风暴。 */
const TRIGGER_THROTTLE_MS = 1_500;

let status: BackendHealthStatus = "initial";
let detail: string | null = null;
let checking = false;
let retryInSeconds = 0;
let backoffSeconds = BASE_BACKOFF_SECONDS;
let inflight = false;
let ticker: ReturnType<typeof setInterval> | null = null;
let lastCheckAt = 0;
let started = false;

let snapshot: BackendHealthState = { status, checking, detail, retryInSeconds };
const listeners = new Set<() => void>();

function emit(): void {
	snapshot = { status, checking, detail, retryInSeconds };
	for (const notify of listeners) notify();
}

function subscribe(listener: () => void): () => void {
	listeners.add(listener);
	ensureStarted();
	return () => {
		listeners.delete(listener);
	};
}

function getSnapshot(): BackendHealthState {
	return snapshot;
}

function startTicker(): void {
	if (ticker !== null) return;
	ticker = setInterval(() => {
		if (inflight) return;
		if (retryInSeconds > 1) {
			retryInSeconds -= 1;
			emit();
			return;
		}
		retryInSeconds = 0;
		emit();
		void check();
	}, 1000);
}

function stopTicker(): void {
	if (ticker === null) return;
	clearInterval(ticker);
	ticker = null;
}

async function check(): Promise<void> {
	if (inflight) return;
	inflight = true;
	checking = true;
	retryInSeconds = 0;
	lastCheckAt = Date.now();
	emit();
	const controller = new AbortController();
	const timeout = setTimeout(() => controller.abort(), REQUEST_TIMEOUT_MS);
	try {
		const response = await fetch(`${API_BASE}/health`, {
			headers: { accept: "application/json" },
			cache: "no-store",
			signal: controller.signal,
		});
		if (response.ok) {
			status = "ok";
			detail = null;
			backoffSeconds = BASE_BACKOFF_SECONDS;
			retryInSeconds = HEALTHY_POLL_SECONDS;
		} else {
			fail(PLATFORM_UNREACHABLE_STATUSES.has(response.status) ? "unreachable" : "error", `HTTP ${response.status}`);
		}
	} catch {
		fail("unreachable", "网络错误或超时");
	} finally {
		clearTimeout(timeout);
		inflight = false;
		checking = false;
		startTicker();
		emit();
	}
}

/** 失败收尾：更新失败态并按指数退避安排下一次自动探测（2s/4s/8s/16s/30s…）。 */
function fail(nextStatus: "unreachable" | "error", nextDetail: string): void {
	status = nextStatus;
	detail = nextDetail;
	retryInSeconds = backoffSeconds;
	backoffSeconds = Math.min(backoffSeconds * 2, MAX_BACKOFF_SECONDS);
}

/** 清空当前退避计划并立即探测一次。 */
function checkNow(): void {
	stopTicker();
	retryInSeconds = 0;
	void check();
}

function ensureStarted(): void {
	if (started) return;
	started = true;
	window.addEventListener("online", checkNow);
	document.addEventListener("visibilitychange", () => {
		// 后台标签页的定时器会被浏览器节流；用户切回页面时立即补测，缩短恢复横幅的延迟。
		if (document.visibilityState === "visible" && status !== "ok") checkNow();
	});
	void check();
}

/**
 * 业务请求失败时调用：立即探测一次（带节流）。连通性结论统一由 useBackendHealth 的横幅展示，
 * 页面自身只提示业务错误，不要再自行判断后端是否可达。
 */
export function requestBackendHealthCheck(): void {
	ensureStarted();
	if (inflight || Date.now() - lastCheckAt < TRIGGER_THROTTLE_MS) return;
	checkNow();
}

/** 手动重试：重置退避并立即探测（横幅"立即重试"按钮调用）。 */
export function retryBackendHealthCheck(): void {
	ensureStarted();
	if (inflight) return;
	backoffSeconds = BASE_BACKOFF_SECONDS;
	checkNow();
}

export function useBackendHealth(): BackendHealthState {
	return useSyncExternalStore(subscribe, getSnapshot);
}
