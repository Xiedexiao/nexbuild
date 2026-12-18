// Child-process helpers. Long-lived children (pi engine is handled by RpcClient; vite dev server,
// npm install/build, tar) are spawned detached so they lead their own process group and can be
// killed atomically with process.kill(-pid). Output capture keeps only the tail (bounded memory).
import { type ChildProcess, execFile, spawn } from "node:child_process";
import { promisify } from "node:util";

const execFileAsync = promisify(execFile);

export interface RunOptions {
	cwd: string;
	env?: Record<string, string>;
	timeoutMs?: number;
	maxOutputBytes?: number;
}

export interface RunResult {
	code: number | null;
	signal: NodeJS.Signals | null;
	stdout: string;
	stderr: string;
	timedOut: boolean;
}

export interface ExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
}

export function spawnGroup(command: string, args: string[], options: RunOptions): ChildProcess {
	return spawn(command, args, {
		cwd: options.cwd,
		env: options.env,
		detached: true,
		stdio: ["ignore", "pipe", "pipe"],
	});
}

/** Kill the whole process group; fall back to the direct child when the group kill fails. */
export function killGroup(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM"): void {
	if (child.pid === undefined || child.exitCode !== null || child.signalCode !== null) return;
	try {
		process.kill(-child.pid, signal);
	} catch {
		try {
			child.kill(signal);
		} catch {
			// process is already gone
		}
	}
}

/** Signal-0 probe: the pid exists and we are allowed to signal it. */
export function isProcessAlive(pid: number): boolean {
	if (!Number.isInteger(pid) || pid <= 1) return false;
	try {
		process.kill(pid, 0);
		return true;
	} catch (error) {
		return (error as NodeJS.ErrnoException).code === "EPERM";
	}
}

/** Kill a detached process group by leader pid (fallback: the pid itself). Used for orphan reclaim. */
export function killProcessTree(pid: number, signal: NodeJS.Signals = "SIGTERM"): void {
	if (!isProcessAlive(pid)) return;
	try {
		process.kill(-pid, signal);
	} catch {
		try {
			process.kill(pid, signal);
		} catch {
			// process is already gone
		}
	}
}

export function onExit(child: ChildProcess): Promise<ExitInfo> {
	return new Promise((resolve) => {
		child.once("exit", (code, signal) => resolve({ code, signal }));
		child.once("error", () => resolve({ code: null, signal: null }));
	});
}

export interface OutputCapture {
	stdout(): string;
	stderr(): string;
	combined(): string;
	/** Complete a trailing partial line before stopping a preview. */
	flush?(): void;
}

/**
 * Bounded tail capture for both streams (byte-capped, keeps the most recent output). With
 * `timestampLines`, every completed line is prefixed with its arrival time (HH:MM:SS) — the
 * preview log (.nb-preview.log) needs per-line times so errors can be correlated with what the
 * user just did (raw vite/backend output carries no reliable timestamps). A trailing chunk
 * without a newline is buffered until the line completes; it surfaces unstamped via value().
 */
export function captureOutput(
	child: ChildProcess,
	maxBytes = 256 * 1024,
	timestampLines = false,
	onOutput?: (stream: "stdout" | "stderr", output: string) => void,
): OutputCapture {
	const stream = (
		name: "stdout" | "stderr",
	): { push: (chunk: Buffer) => void; value: () => string; flush: () => void } => {
		let text = "";
		let pending = "";
		return {
			push: (chunk) => {
				const incoming = pending + chunk.toString("utf8");
				pending = "";
				let output = "";
				if (!timestampLines) {
					output = incoming;
				} else {
					const lines = incoming.split("\n");
					pending = lines.pop() ?? "";
					if (lines.length > 0) {
						// Lines within one chunk arrive in the same burst: a single stamp is accurate enough.
						const stamp = new Date().toTimeString().slice(0, 8);
						output = `${lines.map((line) => `[${stamp}] ${line}`).join("\n")}\n`;
					}
				}
				text += output;
				if (output !== "") onOutput?.(name, output);
				if (text.length > maxBytes) text = text.slice(-maxBytes);
			},
			// In stamped mode `text` always ends with "\n" (or is empty), so pending appends cleanly.
			value: () => text + pending,
			flush: () => {
				if (pending === "") return;
				const output = `[${new Date().toTimeString().slice(0, 8)}] ${pending}\n`;
				pending = "";
				text = `${text}${output}`.slice(-maxBytes);
				onOutput?.(name, output);
			},
		};
	};
	const out = stream("stdout");
	const err = stream("stderr");
	child.stdout?.on("data", out.push);
	child.stderr?.on("data", err.push);
	child.stdout?.once("end", out.flush);
	child.stderr?.once("end", err.flush);
	return {
		stdout: () => out.value(),
		stderr: () => err.value(),
		flush: () => {
			out.flush();
			err.flush();
		},
		combined: () => {
			const stdout = out.value();
			const stderr = err.value();
			return stderr === "" ? stdout : `${stdout}\n${stderr}`;
		},
	};
}

/**
 * Windows ships TWO system tars with OPPOSITE path requirements: System32's bsdtar only accepts
 * drive paths (`C:/x` — it fails to open `/c/x`), while Git for Windows' MSYS2 GNU tar only accepts
 * POSIX paths (`/c/x` — it parses `C:\x` as a `host:path` remote spec and fails with "Cannot
 * connect to C"). Detect which one is first on PATH once at startup (--version says bsdtar or GNU)
 * and map accordingly; identity on POSIX. Before the probe resolves we assume MSYS2 (the form the
 * original implementation targeted); real pack calls happen long after module load, so the memo is
 * always ready by then.
 */
let winTarForm: "drive" | "msys" | undefined;
void (async () => {
	if (process.platform !== "win32") return;
	try {
		const { stdout } = await execFileAsync("tar", ["--version"], { timeout: 10_000 });
		winTarForm = stdout.includes("bsdtar") ? "drive" : "msys";
	} catch {
		winTarForm = "msys";
	}
})();

export function toTarPath(p: string): string {
	if (process.platform !== "win32") return p;
	const drive = /^([A-Za-z]):[\\/]/.exec(p);
	const msys =
		drive !== null ? `/${drive[1].toLowerCase()}/${p.slice(3).split("\\").join("/")}` : p.split("\\").join("/");
	if ((winTarForm ?? "msys") === "drive") {
		return drive !== null ? `${drive[1].toUpperCase()}:/${p.slice(3).split("\\").join("/")}` : msys;
	}
	return msys;
}

/** Run a command to completion in its own process group; SIGKILL the group on timeout. */
export async function runCommand(command: string, args: string[], options: RunOptions): Promise<RunResult> {
	const child = spawnGroup(command, args, options);
	const capture = captureOutput(child);
	const exited = onExit(child);
	let timedOut = false;
	const timer =
		options.timeoutMs !== undefined
			? setTimeout(() => {
					timedOut = true;
					killGroup(child, "SIGKILL");
				}, options.timeoutMs)
			: undefined;
	const info = await exited;
	if (timer !== undefined) clearTimeout(timer);
	return {
		code: info.code,
		signal: info.signal,
		stdout: capture.stdout(),
		stderr: capture.stderr(),
		timedOut,
	};
}
