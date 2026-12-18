// Headless-Chromium smoke check for freshly-ready previews. The HTTP readiness probe
// (probeReady in processor.ts) only proves the dev server answers; this check opens the page in a
// real browser, collects page-level errors and asserts the SPA actually mounted. The judging
// criteria align with the diagnostic script the preview proxy injects into every preview page
// (platform-server/src/proxy/preview.ts): page JS errors, resource load failures, root mount.
//
// NEVER THROWS: every failure path resolves to "skipped" (environment trouble — browser missing or
// unlaunchable) or "failed" (the page misbehaved) with a readable reason, so a smoke hiccup can
// never take down a healthy preview. The result is informational only: it never changes the
// preview row's state (see runSmokeAfterReady in processor.ts).
import { constants as fsConstants } from "node:fs";
import { access } from "node:fs/promises";
import { type Browser, chromium, type Page } from "playwright";

export interface SmokeResult {
	status: "passed" | "failed" | "skipped";
	/**
	 * failed: page errors (each truncated to 200 chars, at most 20 entries).
	 * skipped: single-entry reason why the check could not run.
	 * passed: [].
	 */
	errors: string[];
	/** 0-5 deterministic UI heuristic score when layoutChecks enabled (eval only). */
	uiScore?: number;
	/** Deterministic UI/accessibility findings backing uiScore (eval only). */
	uiIssues?: string[];
	/** Desktop + mobile PNG screenshots base64 when captureScreenshots enabled (eval only). */
	screenshots?: string[];
}

export interface SmokeOptions {
	/** chromium.launch budget (ms). */
	launchTimeoutMs?: number;
	/** main-document navigation budget (ms). */
	gotoTimeoutMs?: number;
	/** root-mount settle budget after `load` (ms) — SPAs mount asynchronously after the load event. */
	mountTimeoutMs?: number;
	/** Override API connectivity prefix (default derived from /preview/{id}/ URLs). */
	apiPrefix?: string | null;
	/** Enable deterministic layout/accessibility checks and heuristic uiScore (eval only). */
	layoutChecks?: boolean;
	/** Capture desktop + narrow screenshots (requires layoutChecks). */
	captureScreenshots?: boolean;
}

/** Structural snapshot collected from the live page for deterministic UI/accessibility checks. */
export interface LayoutReport {
	viewportWidth: number;
	scrollWidth: number;
	bodyTextLength: number;
	unnamedInteractive: number;
	imagesMissingAlt: number;
}

/**
 * Page-context layout probe (runs inside Chromium; exported only for unit tests). Walks the DOM
 * structurally because the worker tsconfig has no DOM lib. Any unexpected DOM shape yields null
 * so callers can skip gracefully instead of failing on a probe bug.
 */
export function pageLayoutReport(): LayoutReport | null {
	type El = {
		textContent?: string | null;
		getAttribute(name: string): string | null;
		querySelector?(selector: string): unknown;
	};
	const scope = globalThis as unknown as {
		document?: {
			documentElement?: { scrollWidth?: number } | null;
			body?: { innerText?: string; querySelectorAll?(selector: string): ArrayLike<El> } | null;
		} | null;
		innerWidth?: number;
	};
	try {
		const doc = scope.document;
		const winWidth = typeof scope.innerWidth === "number" ? scope.innerWidth : 0;
		const scrollWidth = doc?.documentElement?.scrollWidth;
		if (doc === undefined || doc === null || typeof scrollWidth !== "number" || winWidth <= 0) return null;
		const body = doc.body;
		const bodyTextLength = (body?.innerText ?? "").trim().length;
		let unnamedInteractive = 0;
		const controls = body?.querySelectorAll?.("button, a[href], [role='button']");
		if (controls !== undefined) {
			for (let i = 0; i < controls.length; i += 1) {
				const el = controls[i];
				if (el === undefined) continue;
				if (el.getAttribute("aria-hidden") === "true") continue;
				const text = (el.textContent ?? "").trim();
				const aria = (el.getAttribute("aria-label") ?? "").trim();
				const title = (el.getAttribute("title") ?? "").trim();
				const descendantLabelled = el.querySelector !== undefined && el.querySelector("[aria-label]") !== null;
				if (text === "" && aria === "" && title === "" && !descendantLabelled) unnamedInteractive += 1;
			}
		}
		let imagesMissingAlt = 0;
		const images = body?.querySelectorAll?.("img");
		if (images !== undefined) {
			for (let i = 0; i < images.length; i += 1) {
				const img = images[i];
				if (img !== undefined && img.getAttribute("alt") === null) imagesMissingAlt += 1;
			}
		}
		return { viewportWidth: winWidth, scrollWidth, bodyTextLength, unnamedInteractive, imagesMissingAlt };
	} catch {
		return null;
	}
}

function asLayoutReport(value: unknown): LayoutReport | null {
	if (typeof value !== "object" || value === null) return null;
	const record = value as Partial<LayoutReport>;
	if (typeof record.viewportWidth !== "number" || typeof record.scrollWidth !== "number") return null;
	return {
		viewportWidth: record.viewportWidth,
		scrollWidth: record.scrollWidth,
		bodyTextLength: typeof record.bodyTextLength === "number" ? record.bodyTextLength : 0,
		unnamedInteractive: typeof record.unnamedInteractive === "number" ? record.unnamedInteractive : 0,
		imagesMissingAlt: typeof record.imagesMissingAlt === "number" ? record.imagesMissingAlt : 0,
	};
}

/** Deterministic 0-5 UI heuristic score from collected layout/accessibility issue strings. */
export function heuristicUiScore(issues: readonly string[]): number {
	let score = 5;
	for (const issue of issues) {
		if (issue.includes("横向溢出")) score -= issue.includes("桌面视口") ? 1.2 : 1;
		else if (issue.includes("正文内容为空")) score -= 2;
		else if (issue.includes("可访问性错误")) score -= 0.8;
		else score -= 0.3;
	}
	return Math.max(0, Math.round(score * 10) / 10);
}

/** Sub-budgets sum to the ~60s overall smoke budget (launch + navigation + mount settle). */
const LAUNCH_TIMEOUT_MS = 15_000;
const GOTO_TIMEOUT_MS = 30_000;
const MOUNT_TIMEOUT_MS = 15_000;
/** Root-mount poll interval once the page is loaded. */
const MOUNT_POLL_INTERVAL_MS = 250;
/** Settle window after mount: lets SPAs fire their async /api/ fetches so connectivity is observed. */
const API_SETTLE_MS = 3_000;
/** Result list caps: a runaway console must not flood the row / DTO / timeline. */
const MAX_ERROR_LENGTH = 200;
const MAX_ERRORS = 20;

function clip(text: string): string {
	if (text.length <= MAX_ERROR_LENGTH) return text;
	return `${text.slice(0, MAX_ERROR_LENGTH - 1)}…`;
}

/** Collects page errors with dedupe, per-entry truncation and a hard cap (extras are dropped). */
class ErrorCollector {
	private seen: Set<string>;
	private items: string[];

	constructor() {
		this.seen = new Set<string>();
		this.items = [];
	}

	add(raw: string): void {
		const text = clip(raw);
		if (this.seen.has(text) || this.items.length >= MAX_ERRORS) return;
		this.seen.add(text);
		this.items.push(text);
	}

	list(): string[] {
		return [...this.items];
	}
}

/**
 * Ignore-list for known-noise failures so the error list stays actionable:
 * - favicon: templates routinely ship none; a missing favicon is never a functional failure
 *   (its 404 shows up both as a console error and as a request failure).
 * - net::ERR_ABORTED: the browser aborts in-flight requests during navigation/preload races;
 *   genuinely broken assets surface as console "Failed to load resource … 404/500" errors instead.
 */
function isIgnorableResourceFailure(url: string, errorText: string): boolean {
	if (/favicon/i.test(url)) return true;
	return errorText === "net::ERR_ABORTED";
}

/** Console-side twin of the favicon noise rule. */
function isIgnorableConsoleError(text: string): boolean {
	return /favicon/i.test(text);
}

/**
 * Root-mount assertion. Mirrors the injected diagnostic script's criteria (#root children > 0 or
 * body text length > 0), widened for SPAs whose mount point is not #root (#app, #__next, …): the
 * body's first <div> having children also counts. Runs in the PAGE context — DOM access goes
 * through a structural cast of globalThis because the worker tsconfig has no DOM lib. Exported
 * only for the mount-logic unit test (the predicate itself never runs in Node).
 */
export function pageMounts(): boolean {
	const scope = globalThis as {
		document?: {
			getElementById(id: string): { childElementCount: number } | null;
			body: { innerText?: string; querySelector(selector: string): { childElementCount: number } | null } | null;
		} | null;
	};
	const dom = scope.document;
	if (dom === undefined || dom === null) return false;
	const root = dom.getElementById("root");
	if (root !== null && root.childElementCount > 0) return true;
	const body = dom.body;
	if (body !== null && (body.innerText ?? "").trim().length > 0) return true;
	const firstDiv = body?.querySelector("div") ?? null;
	return firstDiv !== null && firstDiv.childElementCount > 0;
}

function reasonOf(error: unknown): string {
	return error instanceof Error ? error.message : String(error);
}

function skipped(reason: string): SmokeResult {
	return { status: "skipped", errors: [clip(reason)] };
}

async function collectFrom(
	page: Page,
	url: string,
	options: SmokeOptions,
	errors: ErrorCollector,
	apiPrefix: string | null,
): Promise<boolean> {
	// 口径 1：console 类型为 error 的消息（favicon 噪音除外）。
	page.on("console", (message) => {
		if (message.type() !== "error") return;
		const text = message.text();
		if (isIgnorableConsoleError(text)) return;
		errors.add(`控制台错误：${text}`);
	});
	// 口径 2：未捕获异常（pageerror = window.onerror 层面）。
	page.on("pageerror", (error) => {
		errors.add(`未捕获异常：${reasonOf(error)}`);
	});
	// 口径 3：网络层资源加载失败（404/500 类响应会以 console error 形式到达，口径 1 已覆盖）。
	page.on("requestfailed", (request) => {
		const failure = request.failure();
		if (failure === null) return;
		if (isIgnorableResourceFailure(request.url(), failure.errorText)) return;
		const kind = apiPrefix !== null && request.url().includes(apiPrefix) ? "前后端接口请求失败" : "资源加载失败";
		errors.add(`${kind} ${request.url()}：${failure.errorText}`);
	});
	// 口径 5（前后端连通性，仅全栈预览）：页面发出的 /api/ 请求任何 5xx 都是后端不通的直接证据。
	// 404 不算（可选接口缺失是功能问题而非连通问题）；requestfailed 已由口径 3 以接口文案覆盖。
	if (apiPrefix !== null) {
		page.on("response", (response) => {
			const requestUrl = response.url();
			if (!requestUrl.includes(apiPrefix)) return;
			if (response.status() < 500) return;
			let path = requestUrl;
			try {
				path = new URL(requestUrl).pathname;
			} catch {
				// keep the full url
			}
			errors.add(`前后端接口连通失败 ${response.status()}：${path}`);
		});
	}

	try {
		const response = await page.goto(url, {
			waitUntil: "load",
			timeout: options.gotoTimeoutMs ?? GOTO_TIMEOUT_MS,
		});
		// Main document 4xx also fails: the HTTP readiness probe passes anything <500 (a 404 index
		// slips through), so the smoke check is deliberately stricter here — a broken SPA fallback
		// would otherwise pass both gates.
		if (response !== null && response.status() >= 400) {
			errors.add(`页面响应 ${response.status()}：${url}`);
		}
	} catch (error) {
		errors.add(`页面加载失败：${reasonOf(error)}`);
	}

	// 口径 4：根节点挂载（load 之后 SPA 异步挂载，轮询到一个有界的 settle 预算）。
	const mountTimeoutMs = options.mountTimeoutMs ?? MOUNT_TIMEOUT_MS;
	const deadline = Date.now() + mountTimeoutMs;
	let mounted = false;
	for (;;) {
		try {
			mounted = await page.evaluate(pageMounts);
		} catch (error) {
			errors.add(`根节点挂载检查失败：${reasonOf(error)}`);
			return false;
		}
		if (mounted || Date.now() >= deadline) break;
		await new Promise((resolve) => setTimeout(resolve, MOUNT_POLL_INTERVAL_MS));
	}
	if (!mounted) {
		errors.add(`根节点未挂载（等待 ${Math.round(mountTimeoutMs / 1000)}s 后页面仍无渲染内容）`);
	}
	// Settle window: SPA data fetches fire AFTER the root mounts; without this pause the smoke
	// check would finish before any /api/ response exists to judge (口径 5 would never fire).
	await new Promise((resolve) => setTimeout(resolve, API_SETTLE_MS));
	return mounted;
}

const SETTLE_AFTER_RESIZE_MS = 400;

async function collectLayoutChecks(
	page: Page,
	options: SmokeOptions,
	errors: ErrorCollector,
): Promise<Pick<SmokeResult, "uiScore" | "uiIssues" | "screenshots">> {
	if (options.layoutChecks !== true) return {};
	const issues: string[] = [];
	const screenshots: string[] = [];
	const addIssue = (issue: string): void => {
		issues.push(issue);
		errors.add(issue);
	};
	const capture = async (): Promise<void> => {
		if (options.captureScreenshots !== true || typeof page.screenshot !== "function") return;
		try {
			const shot = await page.screenshot({ type: "png" });
			if (shot !== undefined) screenshots.push(Buffer.from(shot).toString("base64"));
		} catch {
			// screenshot capture is best-effort; layout findings still stand on their own
		}
	};
	const inspect = async (label: string, includeAccessibility: boolean): Promise<boolean> => {
		let raw: unknown;
		try {
			raw = await page.evaluate(pageLayoutReport);
		} catch (error) {
			issues.push(`界面布局检查失败：${reasonOf(error)}`);
			return false;
		}
		const report = asLayoutReport(raw);
		if (report === null) return false;
		if (report.scrollWidth > report.viewportWidth + 2) {
			addIssue(`布局错误：${label}出现横向溢出（页面宽 ${report.scrollWidth}px > 视口 ${report.viewportWidth}px）`);
		}
		if (includeAccessibility) {
			if (report.unnamedInteractive > 0) {
				addIssue(
					`可访问性错误：${report.unnamedInteractive} 个按钮/链接缺少可访问名称（请使用可见文本或 aria-label）`,
				);
			}
			if (report.imagesMissingAlt > 0) {
				addIssue(`可访问性错误：${report.imagesMissingAlt} 张图片缺少 alt 文本`);
			}
			if (report.bodyTextLength < 2) addIssue("布局错误：页面正文内容为空");
		}
		return true;
	};
	const desktop = await inspect("桌面视口", true);
	if (!desktop) return { ...(issues.length > 0 ? { uiIssues: [...new Set(issues)] } : {}) };
	await capture();
	if (typeof page.setViewportSize === "function") {
		try {
			await page.setViewportSize({ width: 375, height: 812 });
			await new Promise((resolve) => setTimeout(resolve, SETTLE_AFTER_RESIZE_MS));
			await inspect("窄屏 375px", false);
			await capture();
		} catch {
			// viewport probe is best-effort; desktop checks already ran
		}
	}
	const unique = [...new Set(issues)];
	return {
		uiScore: heuristicUiScore(unique),
		uiIssues: unique,
		...(screenshots.length > 0 ? { screenshots } : {}),
	};
}

/**
 * Run the smoke check against one preview URL (worker-local, same shape as probeReady:
 * http://127.0.0.1:{web_port}/preview/{previewId}/). Never throws; browser availability or launch
 * trouble yields "skipped" so local dev environments without the browser keep working.
 */
export async function runPreviewSmoke(url: string, options: SmokeOptions = {}): Promise<SmokeResult> {
	// 1) Browser availability: a dev machine without `npx playwright install chromium` (or any
	// environment where the executable cannot be resolved) skips instead of failing the preview.
	let executable: string;
	try {
		executable = chromium.executablePath();
	} catch (error) {
		return skipped(`无法定位 Chromium：${reasonOf(error)}`);
	}
	if (executable === "") return skipped("Chromium 可执行文件不可用");
	try {
		await access(executable, fsConstants.F_OK);
	} catch {
		return skipped(
			`Chromium 未安装（${executable}）；容器镜像应预装，本地开发可运行 npx playwright install chromium`,
		);
	}

	// 2) Launch failure is an environment problem, not an app problem → skip, never fail the preview.
	let browser: Browser;
	try {
		browser = await chromium.launch({
			headless: true,
			timeout: options.launchTimeoutMs ?? LAUNCH_TIMEOUT_MS,
			// worker containers run the browser as a non-root user without user namespaces; the
			// chromium sandbox is unusable there
			args: ["--no-sandbox"],
		});
	} catch (error) {
		return skipped(`浏览器启动失败：${reasonOf(error)}`);
	}

	// 3) Page checks: everything collected here is a finding about the app itself → failed.
	const errors = new ErrorCollector();
	// Full-stack connectivity (口径 5): derive the reverse-proxy api prefix from the page url —
	// runSmokeAfterReady dials /preview/{id}/, so the app's own fetches go to /preview/{id}/api/*.
	let apiPrefix: string | null = null;
	if (options.apiPrefix !== undefined) {
		apiPrefix = options.apiPrefix;
	} else {
		const previewMatch = /\/preview\/[^/]+\//.exec(new URL(url).pathname);
		if (previewMatch !== null) apiPrefix = `${previewMatch[0]}api/`;
	}
	try {
		const page = await browser.newPage();
		const mounted = await collectFrom(page, url, options, errors, apiPrefix);
		const layout = await collectLayoutChecks(page, options, errors);
		await browser.close().catch(() => {});
		const issues = errors.list();
		return {
			status: issues.length === 0 && mounted ? "passed" : "failed",
			errors: issues,
			...(layout.uiScore !== undefined ? { uiScore: layout.uiScore } : {}),
			...(layout.uiIssues !== undefined ? { uiIssues: layout.uiIssues } : {}),
			...(layout.screenshots !== undefined ? { screenshots: layout.screenshots } : {}),
		};
	} catch (error) {
		// newPage() itself blew up (browser crashed / killed): environment trouble again → skip.
		await browser.close().catch(() => {});
		return skipped(`无法创建页面：${reasonOf(error)}`);
	}
}
