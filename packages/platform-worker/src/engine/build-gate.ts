// 轮末编译门（2026-09-21 用户要求）：构建型项目在收尾终态前强制执行 `npm run build`，
// 失败时由 turn-runner 用引擎 sendPrompt 追加一轮自动修复（最多一次），再重跑本门。
// 模块保持可单测：目录判定走注入式 fs（仿 validate.ts 的 ValidateFs），进程执行走
// lib/proc.ts 的进程组原语（SIGKILL 超时 + shouldAbort 取消），错误摘要模式与
// preview/publish 的 truncateSummary(..., 800) 一致。
import { readFile, stat } from "node:fs/promises";
import { join } from "node:path";
import { truncateSummary } from "@nexbuild/platform-shared";
import { captureOutput, killGroup, onExit, spawnGroup } from "../lib/proc.ts";

/** Build error tail kept for event payloads and the repair prompt (preview/publish 用同一量级). */
export const BUILD_TAIL_LIMIT = 800;

/** Minimal fs surface so the target detection is unit-testable without touching disk. */
export interface BuildGateFs {
	/** true only for existing regular files */
	isFile(path: string): Promise<boolean>;
	/** file text or null when absent/unreadable */
	readFile(path: string): Promise<string | null>;
}

export const nodeBuildGateFs: BuildGateFs = {
	async isFile(path: string): Promise<boolean> {
		try {
			return (await stat(path)).isFile();
		} catch {
			return false;
		}
	},
	async readFile(path: string): Promise<string | null> {
		try {
			return await readFile(path, "utf8");
		} catch {
			return null;
		}
	},
};

/** Where the build gate must run: the package.json directory that owns scripts.build. */
export interface BuildTarget {
	/** workspace-relative dir ("." for the workspace root, "frontend" for the split template) */
	dir: string;
	/** absolute path of that dir (cwd for npm run build) */
	absDir: string;
}

export interface BuildGateRunOptions {
	timeoutMs: number;
	/** polled every second while the build runs; a user cancel / worker shutdown must not wait it out */
	shouldAbort?: () => boolean;
	/** child env (callers pass sanitizeEnv(process.env)); omitted → spawn inherits process.env */
	env?: Record<string, string>;
}

export interface BuildGateRunResult {
	ok: boolean;
	timedOut: boolean;
	aborted: boolean;
	/** stderr-first combined tail (≤ BUILD_TAIL_LIMIT chars) for events + repair prompt */
	tail: string;
	durationMs: number;
}

/** scripts.build 必须是非空字符串才算"可构建"；空串/缺失都视为无构建需求。 */
function hasBuildScript(raw: string | null): boolean {
	if (raw === null) return false;
	try {
		const parsed = JSON.parse(raw) as { scripts?: { build?: unknown } };
		return typeof parsed.scripts?.build === "string" && parsed.scripts.build.trim() !== "";
	} catch {
		return false;
	}
}

/**
 * 判定"构建型项目"与编译门执行目录：
 * - 纯静态项目跳过：工作区根级 index.html 直接可服务（与 validate.ts 候选 "." 的静态根判定一致；
 *   frontend/web 下的 index.html 是 vite 构建输入，不代表纯静态）。
 * - 候选目录 frontend/ → 根目录（与 publish resolveBuildDirName 一致：split 模板优先），
 *   取第一个 scripts.build 非空的 package.json。
 * - 都不满足（纯后端、无 package.json 等）返回 null：跳过编译门，行为与现状一致。
 */
export async function detectBuildGateTarget(
	ws: string,
	fs: BuildGateFs = nodeBuildGateFs,
): Promise<BuildTarget | null> {
	if (await fs.isFile(join(ws, "index.html"))) return null;
	for (const dir of ["frontend", "."]) {
		const absDir = dir === "." ? ws : join(ws, dir);
		if (hasBuildScript(await fs.readFile(join(absDir, "package.json")))) {
			return { dir, absDir };
		}
	}
	return null;
}

/**
 * All build targets in priority order: the frontend/root package that owns scripts.build (same pick
 * as detectBuildGateTarget), followed by backend/ when it also declares scripts.build. Backend
 * compile errors previously slipped through the turn-end gate and only surfaced at publish time.
 */
export async function detectBuildGateTargets(ws: string, fs: BuildGateFs = nodeBuildGateFs): Promise<BuildTarget[]> {
	if (await fs.isFile(join(ws, "index.html"))) return [];
	const targets: BuildTarget[] = [];
	for (const dir of ["frontend", "."]) {
		const absDir = dir === "." ? ws : join(ws, dir);
		if (hasBuildScript(await fs.readFile(join(absDir, "package.json")))) {
			targets.push({ dir, absDir });
			break;
		}
	}
	const backendDir = join(ws, "backend");
	if (hasBuildScript(await fs.readFile(join(backendDir, "package.json")))) {
		targets.push({ dir: "backend", absDir: backendDir });
	}
	return targets;
}

/**
 * Run `npm run build` in its own process group with SIGKILL on timeout or abort, keeping a bounded
 * output tail (killable cousin of proc.runCommand with scaffold.runKillable's shouldAbort polling).
 */
export async function runBuildGate(target: BuildTarget, options: BuildGateRunOptions): Promise<BuildGateRunResult> {
	const started = Date.now();
	const child = spawnGroup("npm", ["run", "build"], { cwd: target.absDir, env: options.env });
	const capture = captureOutput(child);
	let timedOut = false;
	let aborted = false;
	const timeout = setTimeout(() => {
		timedOut = true;
		killGroup(child, "SIGKILL");
	}, options.timeoutMs);
	const abortTimer = setInterval(() => {
		if (options.shouldAbort?.() === true) {
			aborted = true;
			killGroup(child, "SIGKILL");
		}
	}, 1_000);
	const info = await onExit(child);
	clearTimeout(timeout);
	clearInterval(abortTimer);
	const tail = truncateSummary(`${capture.stderr()}\n${capture.stdout()}`.trim(), BUILD_TAIL_LIMIT);
	return {
		ok: info.code === 0 && !timedOut && !aborted,
		timedOut,
		aborted,
		tail,
		durationMs: Date.now() - started,
	};
}

/** 自动修复轮提示（中文）：说明构建失败与错误 tail，要求修复后确保 npm run build 通过。 */
export function buildGateRepairPrompt(errorTail: string): string {
	const tail =
		errorTail.trim() === "" ? "（构建命令未输出错误详情，请先在工作区手动执行 npm run build 查看报错）" : errorTail;
	return [
		"【平台编译门：本轮收尾的 npm run build 失败，平台要求你立即修复】",
		"构建错误摘要（可能截断，stderr 在前）：",
		tail,
		"请修复代码使构建恢复通过：在 package.json 所在目录（工作区根目录或 frontend/）重新执行 npm run build 并确保成功。",
		"只修复构建问题并把修改写入文件即可；不要提交代码、不要部署、不要启动开发服务器、不要修改构建配置脚本。",
	].join("\n");
}
