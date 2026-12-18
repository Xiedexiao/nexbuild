// Skeleton seeding + first-turn preamble (40-fullstack-template §3.1/§3.2).
//
// Seeding: a template with skeletonKey gets the platform-maintained skeleton tree copied into a
// pristine workspace before the engine spawns, so the engine writes business code on a frozen,
// working full-stack scaffold ("固定脚手架 + Agent 补业务"). The skeleton sources ship inside this
// package (skeletons/{key}/, never node_modules) and resolve from src/ and dist/ alike: both
// src/engine and dist/engine sit two levels below the package root (same convention as the
// bundled static-server asset).
//
// Prompt: the FIRST turn's prompt gets a concise Chinese preamble (structure map, where business
// code goes, hard rules). Later turns never repeat it — seeding is once-per-workspace and the
// preamble rides the scaffold prompt only.
import { createHash } from "node:crypto";
import type { Stats } from "node:fs";
import { cp, lstat, mkdir, readFile, rm, symlink, writeFile } from "node:fs/promises";
import { join, resolve } from "node:path";
import {
	SKELETON_REACT_NODE_SQLITE,
	SKELETON_REACT_NODE_SQLITE_HEROUI,
	SKELETON_REACT_NODE_SQLITE_SHADCN,
} from "@nexbuild/platform-shared";
import { templates } from "@nexbuild/platform-shared/schema";
import { eq } from "drizzle-orm";
import type { Db } from "../lib/db.ts";
import { killGroup, onExit, spawnGroup } from "../lib/proc.ts";
import { copyTreeHardlinked, existsPath, listDir } from "../lib/workspace.ts";

/** Template facts the turn pipeline needs; skeletonKey tolerates pre-0004 databases (null). */
export interface ResolvedTemplate {
	systemPrompt: string;
	scaffoldPrompt: string;
	enabled: boolean;
	skeletonKey: string | null;
	/** nb_templates.version，写入 outcome 归因；旧库/旧测试可缺省。 */
	version?: number | null;
}

/** Workspace paths whose presence means an app already exists — seeding must not run then. */
const NON_EMPTY_MARKERS: readonly string[] = ["frontend", "backend", "index.html", "package.json"];

/** package.json name that marks a workspace as seeded with the react-node-sqlite skeleton. */
export const SKELETON_MARKER_PACKAGE_NAME = "nexbuild-skeleton-frontend";

/** Skeleton keys are directory names under skeletons/; block any traversal-looking value from the DB. */
const SAFE_SKELETON_KEY = /^[a-z0-9][a-z0-9._-]*$/i;

export function isSafeSkeletonKey(skeletonKey: string): boolean {
	return SAFE_SKELETON_KEY.test(skeletonKey);
}

/** This package's root directory: src/engine (dev/tests) and dist/engine (image) are both two levels down. */
export function packageRootDir(): string {
	return join(import.meta.dirname, "..", "..");
}

/** Absolute source dir of one skeleton: {packageRoot}/skeletons/{key}/. */
export function skeletonSourceDir(skeletonKey: string): string {
	return join(packageRootDir(), "skeletons", skeletonKey);
}

/** True when the workspace holds no app at all yet (platform-managed files like AGENTS.md don't count). */
export async function workspaceNeedsSkeleton(ws: string): Promise<boolean> {
	for (const name of NON_EMPTY_MARKERS) {
		if (await existsPath(join(ws, name))) return false;
	}
	return true;
}

/**
 * Recursively copy skeletons/{key}/ into the workspace. Throws with a readable Chinese message on
 * any failure (missing/empty skeleton dir, copy error) — the caller turns it into a TurnFailure.
 */
export async function seedSkeleton(ws: string, skeletonKey: string): Promise<void> {
	if (!isSafeSkeletonKey(skeletonKey)) {
		throw new Error(`非法的骨架 key：${JSON.stringify(skeletonKey)}`);
	}
	const source = skeletonSourceDir(skeletonKey);
	if (!(await existsPath(source))) {
		throw new Error(`骨架模板目录不存在：skeletons/${skeletonKey}/`);
	}
	if ((await listDir(source)).length === 0) {
		throw new Error(`骨架模板目录为空：skeletons/${skeletonKey}/`);
	}
	try {
		await cp(source, ws, { recursive: true, errorOnExist: false, force: false, dereference: false });
	} catch (error) {
		throw new Error(`拷贝骨架失败：${error instanceof Error ? error.message : String(error)}`);
	}
}

/**
 * Project-level npm switches for generated workspaces: the platform-configured registry (a CN
 * mirror by default, overridable via NB_NPM_REGISTRY) plus prefer-offline so the persistent warm
 * cache (NPM_CONFIG_CACHE=/npm-cache in compose) serves packuments and tarballs from disk — that
 * is what turns `npm install` from minutes of registry round-trips into seconds. npm walks up from
 * any subdir, so one root .npmrc covers frontend/ and backend/ too.
 */
function workspaceNpmrc(): string {
	const registry = process.env.NB_NPM_REGISTRY?.trim() || "https://registry.npmmirror.com";
	return `registry=${registry}\nprefer-offline=true\naudit=false\nfund=false\n`;
}

/** Directories that may carry a skeleton package.json (react-node-sqlite: frontend/ + backend/; single-page: root). */
const SKELETON_PACKAGE_DIRS: readonly string[] = ["frontend", "backend", "."];

const SKELETON_INSTALL_TIMEOUT_MS = 8 * 60_000;
// Generous on purpose: on slow metadata mounts (Docker Desktop virtiofs) hardlinking ~40k files can
// take many minutes; a user cancel kills the copy via shouldAbort long before this fires.

/**
 * Golden prebuilt node_modules trees on the workspaces bind mount (hidden sibling dir of the
 * project dirs), fingerprinted by the skeleton package.json content. Workspaces expose it through
 * a symlink (zero copy, instant): copying tens of thousands of files per workspace is exactly the
 * metadata-heavy work that costs minutes on Docker Desktop virtiofs binds, and a shared tree also
 * removes the race window in which the model and the platform write node_modules concurrently.
 * A model that adds dependencies reifies into the shared tree (a harmless superset for later
 * workspaces); rules and the tool guard forbid deleting or reinstalling it.
 */
function goldenBaseDir(ws: string): string {
	return join(ws, "..", ".nb-skeleton-deps");
}

/**
 * Per-project golden trees: caches of node_modules trees produced inside THIS project's workspace
 * (the model may npm-install itself, mutating or replacing the shared skeleton golden). Published
 * by hardlink copy at the preinstall settle point and reused through a symlink whenever the
 * manifest fingerprint matches. Sibling of .nb-skeleton-deps on the same workspaces bind mount.
 */
function projectGoldenDir(ws: string, projectId: string, fingerprint: string): string {
	return join(ws, "..", ".nb-project-deps", projectId, fingerprint);
}

/** lstat or null (absent/unreadable); distinguishes a symlinked node_modules from a real directory. */
async function lstatSafe(path: string): Promise<Stats | null> {
	try {
		return await lstat(path);
	} catch {
		return null;
	}
}

function goldenDirName(dir: string): string {
	return dir === "." ? "_root" : dir;
}

/**
 * Cache fingerprint for a package dir: package-lock.json content when present (it pins the exact
 * resolved tree a node_modules cache must match), falling back to package.json. The same value
 * keys the skeleton golden and the per-project golden lookups and publishes.
 */
async function packageFingerprint(absDir: string): Promise<string | null> {
	for (const name of ["package-lock.json", "package.json"]) {
		try {
			const raw = await readFile(join(absDir, name), "utf8");
			return createHash("sha256").update(raw).digest("hex").slice(0, 16);
		} catch {
			// try the next manifest
		}
	}
	return null;
}

/**
 * Run a child in its own process group, SIGKILLing it on timeout or when shouldAbort flips (a user
 * cancel must not wait for multi-minute copies/installs on slow mounts to finish).
 */
function runKillable(
	command: string,
	args: string[],
	cwd: string,
	timeoutMs: number,
	shouldAbort?: () => boolean,
): Promise<boolean> {
	const child = spawnGroup(command, args, { cwd });
	const abortTimer = setInterval(() => {
		if (shouldAbort?.() === true) killGroup(child, "SIGKILL");
	}, 1_000);
	const timeout = setTimeout(() => killGroup(child, "SIGKILL"), timeoutMs);
	return onExit(child).then(
		(info) => {
			clearInterval(abortTimer);
			clearTimeout(timeout);
			return info.code === 0;
		},
		() => {
			clearInterval(abortTimer);
			clearTimeout(timeout);
			return false;
		},
	);
}

/**
 * In-process mutex over the SHARED golden cache (.nb-skeleton-deps): its first npm install (into
 * one fingerprint dir) and the prune of sibling fingerprint dirs run under the same mutex, keyed
 * on the fingerprint dirs' COMMON PARENT. Keying on the parent (not on one fingerprint) is what
 * makes install-vs-prune and prune-vs-prune mutually exclusive — a prune removes siblings, so two
 * different fingerprint keys could never exclude each other. Keys must be resolved absolute
 * paths: the natural path carries a ".." (join() does not normalize it), so projects behind
 * different workspace dirs would otherwise compute different key strings for the same physical
 * dir. Cross-process locking is deliberately out of scope: v1 deploys one worker process per
 * node, so a promise chain serialises every observer of the shared tree.
 */
const goldenMutexes = new Map<string, Promise<void>>();

async function withGoldenMutex<T>(key: string, job: () => Promise<T>): Promise<T> {
	const previous = goldenMutexes.get(key) ?? Promise.resolve();
	let release!: () => void;
	const gate = new Promise<void>((gateResolve) => {
		release = gateResolve;
	});
	// the stored chain never rejects (previous never rejects; gate only resolves), so awaiting it
	// below is safe; job() failures propagate to the caller while the chain keeps flowing.
	goldenMutexes.set(
		key,
		previous.then(() => gate),
	);
	try {
		await previous;
		return await job();
	} finally {
		release();
	}
}

export interface SkeletonPreinstallReport {
	/** node_modules hardlink-copied from the golden tree */
	copied: string[];
	/** node_modules installed from the (warm) npm cache and published as the new golden tree */
	installed: string[];
	skipped: string[];
	failed: { dir: string; detail: string }[];
	/** true when the caller's abort flag (user cancel) stopped the preinstall early */
	aborted: boolean;
	durationMs: number;
}

export interface PreinstallOptions {
	/** polled between directories and by running children; a user cancel must not wait for a long install */
	shouldAbort?: () => boolean;
	/** when set, real node_modules trees are published to / reused from the project's golden cache */
	projectId?: string;
}

/**
 * Marker present while a background preinstall is materializing node_modules. The engine prompt
 * rules tell the model to wait and retry builds (never npm install itself) while it exists.
 */
export const DEPS_PENDING_MARKER = ".nb-deps-pending";

/**
 * Materialize skeleton dependencies so the engine's first turn never burns minutes on its own
 * `npm install`: golden-tree copy when available, warm-cache install otherwise (which then
 * publishes the golden tree for the next workspace). Reported, never thrown — a failed preinstall
 * only means the engine falls back to installing itself (the old behaviour).
 */
export async function preinstallSkeletonDependencies(
	ws: string,
	skeletonKey: string,
	options: PreinstallOptions = {},
): Promise<SkeletonPreinstallReport> {
	const started = Date.now();
	const report: SkeletonPreinstallReport = {
		copied: [],
		installed: [],
		skipped: [],
		failed: [],
		aborted: false,
		durationMs: 0,
	};
	const marker = join(ws, DEPS_PENDING_MARKER);
	await writeFile(marker, String(process.pid)).catch(() => undefined);
	try {
		return await runPreinstall(ws, skeletonKey, options, report, started);
	} finally {
		await rm(marker, { force: true }).catch(() => undefined);
		report.durationMs = Date.now() - started;
	}
}

/**
 * Publish a workspace-real node_modules tree as the project golden for its manifest fingerprint
 * (hardlink copy with a full-copy fallback), then prune older fingerprints of the same project so
 * only the newest one survives. Best-effort: a failure is recorded in the report and never fails
 * the turn.
 */
async function publishProjectGolden(
	ws: string,
	dir: string,
	absDir: string,
	nodeModules: string,
	projectId: string,
	report: SkeletonPreinstallReport,
): Promise<void> {
	const fingerprint = await packageFingerprint(absDir);
	if (fingerprint === null) return;
	const goldenDir = projectGoldenDir(ws, projectId, fingerprint);
	const goldenNodeModules = join(goldenDir, "node_modules");
	if (await existsPath(goldenNodeModules)) return; // already published for this fingerprint
	const copied = await copyTreeHardlinked(nodeModules, goldenNodeModules);
	if (copied === null) {
		report.failed.push({ dir, detail: "project golden publish: hardlink and full copy both failed" });
		return;
	}
	try {
		const siblings = await listDir(join(goldenDir, ".."));
		for (const sibling of siblings) {
			if (sibling !== fingerprint) await rm(join(goldenDir, "..", sibling), { recursive: true, force: true });
		}
	} catch {
		// pruning is best-effort
	}
}

async function runPreinstall(
	ws: string,
	skeletonKey: string,
	options: PreinstallOptions,
	report: SkeletonPreinstallReport,
	started: number,
): Promise<SkeletonPreinstallReport> {
	try {
		if (!(await existsPath(join(ws, ".npmrc")))) await writeFile(join(ws, ".npmrc"), workspaceNpmrc());
	} catch {
		// best effort: without the .npmrc only this preinstall benefits from prefer-offline
	}
	for (const dir of SKELETON_PACKAGE_DIRS) {
		if (options.shouldAbort?.() === true) {
			report.aborted = true;
			break;
		}
		const abs = dir === "." ? ws : join(ws, dir);
		if (!(await existsPath(join(abs, "package.json")))) continue;
		const nodeModules = join(abs, "node_modules");
		const nodeModulesStat = await lstatSafe(nodeModules);
		if (nodeModulesStat !== null) {
			// A REAL node_modules (the model npm-installed itself, or a workspace restore brought one
			// back) is published as this project's golden so later turns reuse it; a symlink already
			// points at a golden tree — nothing to publish or install.
			if (!nodeModulesStat.isSymbolicLink() && options.projectId !== undefined) {
				await publishProjectGolden(ws, dir, abs, nodeModules, options.projectId, report);
			}
			report.skipped.push(dir);
			continue;
		}
		const fingerprint = await packageFingerprint(abs);
		const projectGolden =
			fingerprint === null || options.projectId === undefined
				? null
				: join(projectGoldenDir(ws, options.projectId, fingerprint), "node_modules");
		if (projectGolden !== null && (await existsPath(projectGolden))) {
			// this project's own golden tree (published from an earlier turn's real node_modules)
			await rm(nodeModules, { recursive: true, force: true }).catch(() => undefined);
			await symlink(projectGolden, nodeModules, "dir").catch(() => undefined);
			report.copied.push(dir);
			continue;
		}
		const goldenParent =
			fingerprint === null ? null : join(goldenBaseDir(ws), skeletonKey, goldenDirName(dir), fingerprint);
		const golden = goldenParent === null ? null : join(goldenParent, "node_modules");
		if (golden !== null && (await existsPath(golden))) {
			// shared golden tree: expose via symlink, zero copy, no race window with the model
			await rm(nodeModules, { recursive: true, force: true }).catch(() => undefined);
			await symlink(golden, nodeModules, "dir").catch(() => undefined);
			report.copied.push(dir);
			continue;
		}
		if (goldenParent === null || golden === null) {
			report.failed.push({ dir, detail: "package.json unreadable" });
			continue;
		}
		// first workspace for this fingerprint: install once INTO the golden parent, then share it.
		// The install and the sibling prune below mutate the SHARED golden cache that every other
		// project's preinstall on this node reads and prunes — run the whole sequence under the
		// in-process golden mutex, keyed on the fingerprint dirs' common parent (resolved: the raw
		// path carries a ".."). The abort check stays outside so a cancelled turn never queues.
		if (options.shouldAbort?.() === true) {
			report.aborted = true;
			break;
		}
		const outcome = await withGoldenMutex(
			resolve(join(goldenParent, "..")),
			async (): Promise<"break" | "continue"> => {
				await mkdir(goldenParent, { recursive: true }).catch(() => undefined);
				await cp(join(abs, "package.json"), join(goldenParent, "package.json")).catch(() => undefined);
				const installOk = await runKillable(
					"npm",
					// --include=dev is mandatory: the worker runs with NODE_ENV=production, where npm would
					// omit vite/typescript and every build would fail.
					["install", "--include=dev", "--prefer-offline", "--no-audit", "--no-fund", "--loglevel=error"],
					goldenParent,
					SKELETON_INSTALL_TIMEOUT_MS,
					options.shouldAbort,
				);
				if (!installOk) {
					if (options.shouldAbort?.() === true) {
						report.aborted = true;
						return "break";
					}
					report.failed.push({ dir, detail: "npm install failed or timed out" });
					return "continue";
				}
				report.installed.push(dir);
				// prune stale fingerprints of the same dir — under the same mutex as the install above,
				// so no concurrent preinstall can be installing into (or symlinking) a removed dir
				try {
					const siblings = await listDir(join(goldenParent, ".."));
					for (const sibling of siblings) {
						if (sibling !== fingerprint)
							await rm(join(goldenParent, "..", sibling), { recursive: true, force: true });
					}
				} catch {
					// pruning is best-effort
				}
				await rm(nodeModules, { recursive: true, force: true }).catch(() => undefined);
				await symlink(golden, nodeModules, "dir").catch(() => undefined);
				return "continue";
			},
		);
		if (outcome === "break") break;
	}
	report.durationMs = Date.now() - started;
	return report;
}

export interface PreinstallHandle {
	done: Promise<SkeletonPreinstallReport>;
	/** asks running children to die (within ~1s); `done` then resolves with an aborted report */
	kill(): void;
}

/**
 * Background variant: the golden copy / warm-cache install runs concurrently with the engine's
 * first model rounds instead of blocking engine spawn. The caller MUST await `done` before
 * releasing the workspace lock (finalize) and call `kill()` on cancel so a stopped turn leaves no
 * copying children behind.
 */
export function startPreinstallSkeletonDependencies(
	ws: string,
	skeletonKey: string,
	shouldAbort?: () => boolean,
	projectId?: string,
): PreinstallHandle {
	let killed = false;
	const done = preinstallSkeletonDependencies(ws, skeletonKey, {
		shouldAbort: () => killed || shouldAbort?.() === true,
		projectId,
	});
	return {
		done,
		kill() {
			killed = true;
		},
	};
}

/**
 * Detect an already-seeded skeleton via the frontend package.json name marker. Returns the
 * skeleton key, or null when the workspace does not carry a known skeleton (missing file, bad
 * JSON, unknown name — never throws).
 */
export async function detectSeededSkeleton(ws: string): Promise<string | null> {
	try {
		const raw = await readFile(join(ws, "frontend", "package.json"), "utf8");
		const parsed = JSON.parse(raw) as { name?: unknown };
		const markerMap: Record<string, string> = {
			[SKELETON_MARKER_PACKAGE_NAME]: SKELETON_REACT_NODE_SQLITE,
			"nexbuild-skeleton-frontend-shadcn": SKELETON_REACT_NODE_SQLITE_SHADCN,
			"nexbuild-skeleton-frontend-heroui": SKELETON_REACT_NODE_SQLITE_HEROUI,
		};
		if (typeof parsed.name === "string" && markerMap[parsed.name] !== undefined) return markerMap[parsed.name];
	} catch {
		// no marker
	}
	return null;
}

/** First-turn preamble per skeleton key; null for keys without a preamble (no seeding banner then). */
export function buildSkeletonPreamble(skeletonKey: string): string | null {
	if (skeletonKey === SKELETON_REACT_NODE_SQLITE) return REACT_NODE_SQLITE_PREAMBLE;
	if (skeletonKey === SKELETON_REACT_NODE_SQLITE_SHADCN) return REACT_NODE_SQLITE_SHADCN_PREAMBLE;
	if (skeletonKey === SKELETON_REACT_NODE_SQLITE_HEROUI) return REACT_NODE_SQLITE_HEROUI_PREAMBLE;
	return null;
}

export const REACT_NODE_SQLITE_PREAMBLE = `【项目骨架已就绪：react-node-sqlite（平台播种，结构冻结）】
工作区已包含可运行的全栈骨架，请直接在骨架上编写业务代码，不要从零重建项目。

结构：
- frontend/ Vite 6 + React 18 + TypeScript + antd 5（Sider 布局 + 路由）
  - src/main.tsx 入口（HashRouter：发布 base 为相对 "./"，hash 路由让应用在任意反代前缀下都可用，勿改回 BrowserRouter；
    ConfigProvider 主题 tokens 在此统一配置：主色/圆角/字体/Layout 背景）
  - src/styles.css 设计 tokens（**本项目可定制的起点默认值**，非成品风格）与页面骨架类（.page / .page-header / .page-card / .stat-grid / .toolbar），
    颜色/字号/间距/圆角全部来自这里，新页面必须复用、不要写死；tokens 本身应按本应用领域改写
  - src/App.tsx 布局与路由表（新页面在此注册菜单项与 <Route>）
  - src/api/client.ts axios 实例（baseURL="api" 相对串，浏览器按文档目录补全前缀，本地/预览/发布子路径均安全）
  - src/pages/Home.tsx 仪表盘示例；src/pages/Tasks.tsx 完整 CRUD 示范（Table+Modal Form+Popconfirm ↔ /api/tasks）
  - src/hooks/useBackendHealth.ts 后端连通性探测（指数退避重试+手动重试，恢复后横幅自动消失）；
    src/components/BackendHealthBanner.tsx 全局连通性横幅（App.tsx 已挂载）
- backend/ Express 4 + TypeScript（CJS）
  - src/server.ts 入口（监听 process.env.PORT、/health/live、/api/health、路由挂载、统一错误处理）
  - src/db.ts node:sqlite DatabaseSync 连接与建表
  - src/routes/tasks.ts /api/tasks CRUD 示范；data/ 本地数据库文件目录

业务代码写在哪里：
- 前端页面加到 frontend/src/pages/（参照 Tasks.tsx），接口封装加到 frontend/src/api/；
- 后端路由加到 backend/src/routes/ 并在 backend/src/server.ts 以 /api/** 挂载；
- 新数据表在 backend/src/db.ts 用 CREATE TABLE IF NOT EXISTS 建。

硬性规则：
1. 不得重写或修改 frontend/vite.config.ts、两侧 tsconfig.json 与 package.json 的 scripts（构建配置冻结）。
2. 不得移动构建产物位置（frontend/dist、backend/dist）。
3. 所有持久化一律通过 backend/src/db.ts 的 SQLite（node:sqlite），不要引入其他数据库或原生依赖。
4. DATA_DIR 语义：设置了 DATA_DIR 环境变量时数据库文件为 $DATA_DIR/app.db（发布容器固定 DATA_DIR=/data，持久卷）；未设置时为 backend/data/app.db。不要写死数据库路径。
5. 后端必须继续监听 process.env.PORT，并保留 GET /health/live 与 GET /api/health（平台健康检查与前端连通性探测依赖）。
6. 界面文案一律中文，组件库用 antd 5（已安装），不要引入其他组件库。
7. 前端请求一律使用 src/api/client.ts 的实例，不要硬编码 http://localhost。
8. 骨架示例代码（如 Tasks.tsx 示范页、示范路由与示范接口）可按需求删除或改写：骨架只是起点，
   最终文件集合要与实际应用匹配，不要保留用不到的示例文件、示例表或示例路由。
9. 视觉身份按项目定制：src/styles.css 的 tokens 与 src/main.tsx 的 antd 主题是**起点默认值**，必须依据本应用
   领域/受众改写（调色板/字体/圆角/阴影/布局原型），不得跨项目照搬骨架默认外观；App.tsx 的侧栏布局与品牌、
   Home/Tasks 示例页的统计卡/表格视觉都只是 fallback 示例，须按所选布局原型改写或删除、品牌换成本应用名称；
   页面只引用 tokens 与骨架结构类，不写死颜色字号，不引入第二套设计语言/CSS 框架/UI 组件库；参考平台 skills
   （better-colors/typography/layout/build-design/variant）做有辨识度且统一的设计。
10. README.md 面向业务使用者（不懂技术）：用中文写“应用是什么/能做什么/怎么用/常见问题”，替换骨架模板占位；
    工程技术说明放 docs/SKELETON.md / docs/DEVELOPMENT.md，不要把技术选型/目录结构/硬性规则写进 README。
11. 美观是一等需求：交付前做视觉 polish（预览可用时截图自查桌面+窄屏），修正对齐/间距/层级/配色/空态/动效，
    达到可对外展示的水准；不能仅功能正确就交付。`;

export const REACT_NODE_SQLITE_SHADCN_PREAMBLE = `【项目骨架已就绪：react-node-sqlite-shadcn（平台播种，结构冻结）】
工作区已包含可运行的全栈骨架，请直接在骨架上编写业务代码，不要从零重建项目。

结构：
- frontend/ Vite 6 + React 18 + TypeScript + Tailwind CSS v4 + Shadcn UI（Radix UI 原语 + lucide-react 图标）
  - src/main.tsx 入口（HashRouter；发布 base 为相对 "./"，勿改回 BrowserRouter）
  - src/styles.css Tailwind CSS v4 与 Shadcn CSS 变量 tokens（:root / @theme inline；bg-background / text-foreground / border-border / bg-primary 等语义类；tokens 只是默认起点，应按本应用领域改写并保留变量名）
  - src/components/ui/ 已内置 Button / Card / Input / Textarea / Label / Badge / Table / Skeleton / Dialog / Select（CVA + cn，Radix 原语），新组件按相同风格补充
  - src/lib/utils.ts cn()；@ 别名指向 frontend/src/（vite.config.ts 与 tsconfig.json 已配置）
  - src/App.tsx 布局与路由（新页面在此注册导航与 <Route>）；src/pages/Home.tsx 仪表盘示例；src/pages/Tasks.tsx 完整 CRUD 示范（Table + Dialog 表单 + Select）
  - src/api/client.ts axios 实例（baseURL="api" 相对串）；src/hooks/useBackendHealth.ts 后端探测；src/components/BackendHealthBanner.tsx 全局横幅（App.tsx 已挂载）
- backend/ Express 4 + TypeScript（CJS）
  - src/server.ts 入口（监听 process.env.PORT、/health/live、/api/health、路由挂载、统一错误处理）；src/db.ts node:sqlite DatabaseSync；src/routes/tasks.ts /api/tasks CRUD 示范；data/ 数据库目录

业务代码写在哪里：
- 前端页面加到 frontend/src/pages/（参照 Tasks.tsx），接口封装加到 frontend/src/api/；
- 后端路由加到 backend/src/routes/ 并在 backend/src/server.ts 以 /api/** 挂载；
- 新数据表在 backend/src/db.ts 用 CREATE TABLE IF NOT EXISTS 建。

硬性规则：
1. 不得重写或修改 frontend/vite.config.ts、两侧 tsconfig.json 与 package.json 的 scripts（构建配置冻结），不得删除 @tailwindcss/vite 插件或 @ 别名。
2. 不得移动构建产物位置（frontend/dist、backend/dist）。
3. 所有持久化一律通过 backend/src/db.ts 的 SQLite（node:sqlite），不要引入其他数据库或原生依赖。
4. DATA_DIR 语义：设置了 DATA_DIR 时数据库文件为 $DATA_DIR/app.db（发布容器固定 DATA_DIR=/data）；未设置时为 backend/data/app.db。不要写死数据库路径。
5. 后端必须继续监听 process.env.PORT，并保留 GET /health/live 与 GET /api/health。
6. 界面文案一律中文；组件库固定使用 Shadcn UI（Tailwind CSS v4 + 已内置 src/components/ui 组件），禁止引入 antd 或其他 UI 组件库，不要新增未安装的第三方依赖。
7. 前端请求一律使用 src/api/client.ts 的实例，不要硬编码 http://localhost。
8. 骨架示例代码（Tasks.tsx、示例路由与接口）可按需求删除或改写，最终文件集合要与实际应用匹配。
9. 视觉身份按项目定制：改写 src/styles.css 的 CSS 变量 tokens，使用语义类与 src/components/ui 组件；App.tsx 侧栏与 Home/Tasks 只是 fallback 示例，按领域重选布局、品牌与信息层级，不要所有应用都套同一套外观。
10. README.md 面向业务使用者（中文：应用是什么/能做什么/怎么用/常见问题），工程技术说明放 docs/SKELETON.md。
11. 美观是一等需求：交付前做视觉 polish（预览可用时截图自查桌面+窄屏），修正对齐/间距/层级/配色/空态/动效，达到可对外展示的水准。`;

export const REACT_NODE_SQLITE_HEROUI_PREAMBLE = `【项目骨架已就绪：react-node-sqlite-heroui（平台播种，结构冻结）】
工作区已包含可运行的全栈骨架，请直接在骨架上编写业务代码，不要从零重建项目。

结构：
- frontend/ Vite 6 + React 18 + TypeScript + Tailwind CSS v4 + HeroUI 2（@heroui/react + @heroui/theme + framer-motion + lucide-react 图标）
  - src/main.tsx 入口（HeroUIProvider + HashRouter；发布 base 为相对 "./"，勿改回 BrowserRouter，不要移除 HeroUIProvider）
  - src/styles.css Tailwind CSS v4 + HeroUI 插件（@plugin "../hero.ts" + @source）；frontend/hero.ts 为 HeroUI 主题插件（冻结，不要修改）
  - 组件全部从 @heroui/react 使用：Button / Card / CardHeader / CardBody / Input / Textarea / Select / SelectItem / Table / TableHeader / TableColumn / TableBody / TableRow / TableCell / Modal / Chip / Skeleton / Divider 等
  - @ 别名指向 frontend/src/（vite.config.ts 与 tsconfig.json 已配置）
  - src/App.tsx 布局与路由（新页面在此注册导航与 <Route>）；src/pages/Home.tsx 仪表盘示例；src/pages/Tasks.tsx 完整 CRUD 示范（Table + Modal 表单 + Select）
  - src/api/client.ts axios 实例（baseURL="api" 相对串）；src/hooks/useBackendHealth.ts 后端探测；src/components/BackendHealthBanner.tsx 全局横幅（App.tsx 已挂载）
- backend/ Express 4 + TypeScript（CJS）
  - src/server.ts 入口（监听 process.env.PORT、/health/live、/api/health、路由挂载、统一错误处理）；src/db.ts node:sqlite DatabaseSync；src/routes/tasks.ts /api/tasks CRUD 示范；data/ 数据库目录

业务代码写在哪里：
- 前端页面加到 frontend/src/pages/（参照 Tasks.tsx），接口封装加到 frontend/src/api/；
- 后端路由加到 backend/src/routes/ 并在 backend/src/server.ts 以 /api/** 挂载；
- 新数据表在 backend/src/db.ts 用 CREATE TABLE IF NOT EXISTS 建。

硬性规则：
1. 不得重写或修改 frontend/vite.config.ts、frontend/hero.ts、两侧 tsconfig.json 与 package.json 的 scripts（构建配置冻结），不得删除 @tailwindcss/vite 插件或 HeroUI 插件配置。
2. 不得移动构建产物位置（frontend/dist、backend/dist）。
3. 所有持久化一律通过 backend/src/db.ts 的 SQLite（node:sqlite），不要引入其他数据库或原生依赖。
4. DATA_DIR 语义：设置了 DATA_DIR 时数据库文件为 $DATA_DIR/app.db（发布容器固定 DATA_DIR=/data）；未设置时为 backend/data/app.db。不要写死数据库路径。
5. 后端必须继续监听 process.env.PORT，并保留 GET /health/live 与 GET /api/health。
6. 界面文案一律中文；组件库固定使用 HeroUI 2（@heroui/react 已内置），禁止引入 antd 或其他 UI 组件库，不要新增未安装的第三方依赖；按钮用 Button（onPress，而非 onClick）。
7. 前端请求一律使用 src/api/client.ts 的实例，不要硬编码 http://localhost。
8. 骨架示例代码（Tasks.tsx、示例路由与接口）可按需求删除或改写，最终文件集合要与实际应用匹配。
9. 视觉身份按项目定制：通过 HeroUI 组件 props（color / variant / radius / shadow）与 Tailwind class 统一风格，改写 src/styles.css 的 --app-* 变量；App.tsx 侧栏与 Home/Tasks 只是 fallback 示例，按领域重选布局、品牌与信息层级。
10. README.md 面向业务使用者（中文：应用是什么/能做什么/怎么用/常见问题），工程技术说明放 docs/SKELETON.md。
11. 美观是一等需求：交付前做视觉 polish（预览可用时截图自查桌面+窄屏），修正对齐/间距/层级/配色/空态/动效，达到可对外展示的水准。`;

/**
 * First-turn prompt assembly extracted from the runner (unit-tested): recovery prompt wins; a
 * first turn combines template scaffoldPrompt + skeleton preamble before the user requirement;
 * continuation turns send the raw user message.
 */
export function assembleTurnPrompt(input: {
	recovery: boolean;
	firstTurn: boolean;
	recoveryPrompt: string;
	scaffoldPrompt: string;
	skeletonPreamble: string | null;
	userContent: string;
}): string {
	if (input.recovery) return input.recoveryPrompt;
	if (!input.firstTurn) return input.userContent;
	const parts: string[] = [];
	const scaffold = input.scaffoldPrompt.trim();
	if (scaffold !== "") parts.push(scaffold);
	if (input.skeletonPreamble !== null) parts.push(input.skeletonPreamble);
	return parts.length === 0 ? input.userContent : `${parts.join("\n\n")}\n\n用户需求：${input.userContent}`;
}

const TEMPLATE_COLUMNS = {
	systemPrompt: templates.systemPrompt,
	scaffoldPrompt: templates.scaffoldPrompt,
	enabled: templates.enabled,
	version: templates.version,
};

/**
 * Load the template row for `key`, tolerating databases that predate migration 0004: when the
 * select including nb_templates.skeleton_key fails (column absent), it retries with a projection
 * that omits the column and reports skeletonKey=null. Enabled rows win over disabled ones
 * (same preference as the previous inline select).
 */
export async function loadTemplateForKey(db: Db, key: string): Promise<ResolvedTemplate | undefined> {
	interface TemplateProjection {
		systemPrompt: string;
		scaffoldPrompt: string;
		enabled: boolean;
		version?: number | null;
		skeletonKey: string | null;
	}
	let rows: TemplateProjection[];
	try {
		rows = await db
			.select({ ...TEMPLATE_COLUMNS, skeletonKey: templates.skeletonKey })
			.from(templates)
			.where(eq(templates.key, key));
	} catch {
		const fallback = await db.select(TEMPLATE_COLUMNS).from(templates).where(eq(templates.key, key));
		rows = fallback.map((row) => ({ ...row, skeletonKey: null }));
	}
	const row = rows.find((candidate) => candidate.enabled) ?? rows[0];
	if (row === undefined) return undefined;
	return {
		systemPrompt: row.systemPrompt,
		scaffoldPrompt: row.scaffoldPrompt,
		enabled: row.enabled,
		skeletonKey: typeof row.skeletonKey === "string" && row.skeletonKey !== "" ? row.skeletonKey : null,
		version: typeof row.version === "number" ? row.version : null,
	};
}
