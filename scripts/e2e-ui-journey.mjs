#!/usr/bin/env node
// NexBuild UI journey e2e（方向 B：浏览器自动化冒烟纳入门禁，先跑 nightly）。
// Playwright headless Chromium 驱动关键 UI 旅程：
//   登录 → 创建应用（首页 composer）→ 等待首轮生成完成 → 预览（打开面板 + iframe 渲染）
//   → 发布（发布弹窗 → pending_review → 管理员审核通过）→ 访问（/apps/{slug} 200）。
// 与 scripts/e2e-local.mjs（API 级）互补：本脚本验证"用户真实点到的 UI"。
//
// 前提：一个已运行的 stack（web + api + worker，worker 配 mock provider 供生成）。
//   docker compose 栈：E2E_UI_BASE=http://127.0.0.1:3100（默认）；API 默认走同一 web 入口。
//   本机自建栈：可用 E2E_UI_BASE=http://127.0.0.1:5173 E2E_API_BASE=http://127.0.0.1:18090。
// Chromium 二进制：npx playwright install chromium（worker 预览冒烟同款依赖）。
//
// 环境变量：
//   E2E_UI_BASE        web 入口（默认 http://127.0.0.1:3100）
//   E2E_API_BASE       api 入口（默认 = E2E_UI_BASE；直连 api 时传 http://127.0.0.1:18090）
//   E2E_UI_USER/PASS   登录账号（默认 e2eadmin / E2E-Admin-Pass-123，需为 admin 以便审核）
//   E2E_UI_PROJECT_ID  复用既有项目（配合 E2E_UI_SKIP_GENERATE=1）
//   E2E_UI_SKIP_GENERATE=1   跳过创建/生成等待（复用 E2E_UI_PROJECT_ID）
//   E2E_UI_SKIP_PUBLISH=1    跳过发布/审核/访问段
//   E2E_UI_TIMEOUT_MS        生成等待超时（默认 600000）
// 退出码：0 = 全部通过；1 = 有失败（同时收集 console 错误 / JS 异常 / /api 5xx）。
import { chromium } from "playwright";

const UI = process.env.E2E_UI_BASE ?? "http://127.0.0.1:3100";
const API = process.env.E2E_API_BASE ?? UI;
const USER = process.env.E2E_UI_USER ?? process.env.E2E_ADMIN_USER ?? "e2eadmin";
const PASS = process.env.E2E_UI_PASS ?? process.env.E2E_ADMIN_PASS ?? "E2E-Admin-Pass-123";
const SKIP_GENERATE = process.env.E2E_UI_SKIP_GENERATE === "1";
const SKIP_PUBLISH = process.env.E2E_UI_SKIP_PUBLISH === "1";
const GENERATE_TIMEOUT_MS = Number(process.env.E2E_UI_TIMEOUT_MS ?? 600_000);

let failures = 0;
let stepNo = 0;
function step(name) {
    stepNo += 1;
    console.log(`\n== [${stepNo}] ${name}`);
}
function ok(msg) {
    console.log(`  PASS: ${msg}`);
}
function fail(msg) {
    failures += 1;
    console.error(`  FAIL: ${msg}`);
}
function assert(cond, msg) {
    if (cond) ok(msg);
    else fail(msg);
    return cond;
}
const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// ---------- api helpers（状态轮询走 API，UI 只负责"点到"） ----------

async function apiLogin(username, password) {
    const res = await fetch(`${API}/api/v1/auth/login`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ username, password }),
        signal: AbortSignal.timeout(10_000),
    });
    if (!res.ok) throw new Error(`login failed: ${res.status} ${await res.text()}`);
    const body = await res.json();
    return body.accessToken;
}

async function req(method, path, token, body) {
    const res = await fetch(`${API}/api/v1${path}`, {
        method,
        headers: {
            ...(token !== null ? { authorization: `Bearer ${token}` } : {}),
            ...(body !== undefined ? { "content-type": "application/json" } : {}),
            ...(method !== "GET" ? { "idempotency-key": `ui-journey-${Date.now()}-${Math.random().toString(36).slice(2)}` } : {}),
        },
        body: body !== undefined ? JSON.stringify(body) : undefined,
        signal: AbortSignal.timeout(20_000),
    });
    let parsed = null;
    try {
        parsed = await res.json();
    } catch {
        parsed = null;
    }
    return { status: res.status, body: parsed };
}

async function poll(path, token, predicate, { timeoutMs = 120_000, intervalMs = 3000, describe = "" } = {}) {
    const deadline = Date.now() + timeoutMs;
    let last = null;
    while (Date.now() < deadline) {
        const res = await req("GET", path, token);
        if (res.status < 400) last = res.body;
        if (last !== null && predicate(last)) return last;
        await sleep(intervalMs);
    }
    return last;
}

// ---------- run ----------

const consoleErrors = [];
const pageErrors = [];
const apiFailures = [];

const browser = await chromium.launch({ headless: true });
const context = await browser.newContext({ viewport: { width: 1440, height: 900 } });
const page = await context.newPage();

try {
    // 冒烟口径五：静态证据之外必须监听 API 响应 —— SPA 异步请求失败页面照样"看起来正常"。
    page.on("console", (msg) => {
        if (msg.type() === "error") consoleErrors.push(msg.text());
    });
    page.on("pageerror", (error) => pageErrors.push(String(error)));
    page.on("response", (res) => {
        if (res.url().includes("/api/") && res.status() >= 500) {
            apiFailures.push(`${res.status()} ${res.request().method()} ${new URL(res.url()).pathname}`);
        }
    });
    page.on("requestfailed", (request) => {
        if (request.url().includes("/api/")) {
            apiFailures.push(`network ${request.method()} ${new URL(request.url()).pathname}: ${request.failure()?.errorText ?? ""}`);
        }
    });

    step("api login (state polling identity)");
    const token = await apiLogin(USER, PASS);
    ok(`logged in via api as ${USER}`);

    step("UI 登录");
    await page.goto(`${UI}/`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    await page.waitForTimeout(2_000); // SPA 挂载 + 重定向
    const usernameInput = page.getByPlaceholder("用户名");
    if (await usernameInput.isVisible().catch(() => false)) {
        await usernameInput.fill(USER);
        await page.getByPlaceholder("密码").fill(PASS);
        await page.getByRole("button", { name: "登录", exact: true }).click();
        await page.waitForURL((url) => !String(url).includes("login"), { timeout: 20_000 });
        ok("登录成功并跳转首页");
    } else {
        ok("已有登录态，跳过登录表单");
    }

    let projectId = process.env.E2E_UI_PROJECT_ID ?? null;

    if (!SKIP_GENERATE) {
        step("UI 创建应用");
        const composer = page.getByPlaceholder(/描述你想构建的应用/);
        await composer.fill("做一个极简待办清单：可添加待办、勾选完成、按完成状态筛选。");
        await page.getByRole("button", { name: "生成应用" }).click();
        await page.waitForURL(/\/p\/[0-9a-f-]{36}/, { timeout: 60_000 });
        projectId = /\/p\/([0-9a-f-]{36})/.exec(page.url())?.[1] ?? null;
        if (!assert(projectId !== null, `进入工作台（url=${page.url()}）`)) throw new Error("no project id in url");
        ok(`进入工作台 projectId=${projectId}`);
    } else {
        step("跳过创建（E2E_UI_SKIP_GENERATE=1），复用项目");
        if (projectId === null) {
            console.error("FATAL: E2E_UI_SKIP_GENERATE=1 需要 E2E_UI_PROJECT_ID");
            process.exit(2);
        }
        // HashRouter：工作台路由是 /#/p/<uuid>。
        await page.goto(`${UI}/#/p/${projectId}`, { waitUntil: "domcontentloaded", timeout: 30_000 });
    }

    step("等待首轮生成完成（API 轮询项目状态）");
    const project = await poll(
        `/projects/${projectId}`,
        token,
        (row) => ["preview_ready", "published", "failed", "archived"].includes(row.status),
        { timeoutMs: GENERATE_TIMEOUT_MS, intervalMs: 5_000 },
    );
    if (!assert(project !== null && ["preview_ready", "published"].includes(project?.status ?? ""), `生成完成（status=${project?.status ?? "timeout"}）`)) {
        throw new Error("generation did not settle");
    }
    ok(`项目状态 ${project.status}`);

    step("UI 预览：打开预览面板并等待 iframe 渲染");
    // 侧栏「打开预览」：同时负责拉起预览（非 ready 时启动）。
    const openPreview = page.getByRole("button", { name: /打开预览|预览/ }).first();
    await openPreview.click({ timeout: 20_000 });
    const preview = await poll(`/projects/${projectId}/preview`, token, (row) => row.state === "ready", {
        timeoutMs: 300_000,
    });
    assert(preview?.state === "ready", `预览就绪（state=${preview?.state ?? "none"}）`);
    // 预览 UI 证据：iframe 真实挂载（ready 后 PreviewTab 渲染沙箱 iframe）。
    await page.locator("iframe").first().waitFor({ state: "visible", timeout: 30_000 });
    ok("预览 iframe 已渲染");

    if (!SKIP_PUBLISH) {
        step("UI 发布：发布弹窗提交新版本");
        const topPublish = page.getByRole("button", { name: "发布", exact: true }).first();
        if (await topPublish.isVisible().catch(() => false)) await topPublish.click();
        const createRelease = page.getByRole("button", { name: "发布新版本" });
        await createRelease.waitFor({ state: "visible", timeout: 15_000 });
        await createRelease.click();
        // Modal okText=发布（与顶部入口同名，取 Modal 内的 primary 按钮兜底：.ant-modal 的确定键）。
        const modalOk = page.locator(".ant-modal .ant-btn-primary", { hasText: "发布" }).last();
        await modalOk.click({ timeout: 15_000 });
        ok("已提交发布");

        step("等待构建 → pending_review → 管理员审核通过");
        const releases = await poll(
            `/projects/${projectId}/releases`,
            token,
            (rows) => {
                const newest = Array.isArray(rows) ? rows[0] : rows?.items?.[0];
                return newest !== undefined && ["pending_review", "active", "failed"].includes(newest.state);
            },
            { timeoutMs: 300_000 },
        );
        const newest = Array.isArray(releases) ? releases[0] : releases?.items?.[0];
        if (!assert(newest?.state === "pending_review", `构建完成待审核（state=${newest?.state ?? "timeout"}）`)) {
            throw new Error("release did not reach pending_review");
        }
        const review = await req("POST", `/admin/releases/${newest.id}/review`, token, { action: "approve" });
        assert(review.status < 300, `管理员审核通过（${review.status}）`);

        const settled = await poll(`/releases/${newest.id}`, token, (row) => ["active", "failed"].includes(row.state), {
            timeoutMs: 300_000,
        });
        if (!assert(settled?.state === "active", `发布激活（state=${settled?.state ?? "timeout"}）`)) {
            throw new Error("release did not activate");
        }

        step("上线访问：切公开 + /apps/{slug} 匿名 200");
        await req("PATCH", `/projects/${projectId}/visibility`, token, { visibility: "public" });
        const appUrl = `${UI}/apps/${project.slug}/`;
        let served = { status: 0, text: "" };
        const deadline = Date.now() + 120_000;
        while (Date.now() < deadline) {
            try {
                const res = await fetch(appUrl, { signal: AbortSignal.timeout(10_000) });
                served = { status: res.status, text: await res.text() };
            } catch {
                served = { status: 0, text: "" };
            }
            if (served.status === 200) break;
            await sleep(3_000);
        }
        assert(served.status === 200, `/apps/${project.slug}/ 返回 200（got ${served.status}）`);
        assert(served.text.includes("<!DOCTYPE html") || served.text.includes("<html"), "应用返回 HTML 页面");
    }

    step("浏览器侧证据汇总");
    assert(consoleErrors.length === 0, `console 无错误（${consoleErrors.length}）`);
    assert(pageErrors.length === 0, `无未捕获 JS 异常（${pageErrors.length}）`);
    assert(apiFailures.length === 0, `无 /api 5xx 或网络失败（${apiFailures.length}）`);
} catch (error) {
    fail(`journey aborted: ${String(error?.message ?? error)}`);
} finally {
    // 失败证据先落地再退出，便于 nightly 日志排查。
    if (consoleErrors.length > 0) console.error("\nconsole errors:\n" + consoleErrors.slice(0, 20).map((line) => `  - ${line}`).join("\n"));
    if (pageErrors.length > 0) console.error("\npage errors:\n" + pageErrors.slice(0, 20).map((line) => `  - ${line}`).join("\n"));
    if (apiFailures.length > 0) console.error("\napi failures:\n" + apiFailures.slice(0, 20).map((line) => `  - ${line}`).join("\n"));
    await browser.close();
}

console.log(`\n== UI journey finished: ${failures === 0 ? "ALL PASS" : `${failures} failure(s)`}`);
process.exit(failures === 0 ? 0 : 1);
