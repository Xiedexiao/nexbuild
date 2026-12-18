import type { ChildProcess } from "node:child_process";
import { mkdir, readFile, rename, writeFile } from "node:fs/promises";
import { join } from "node:path";
import type { PreviewClientErrorEntry } from "@nexbuild/platform-shared";
import type { Logger } from "../lib/log.ts";
import { captureOutput, type OutputCapture } from "../lib/proc.ts";

export const PREVIEW_LOG_NAME = ".nb-preview.log";
export const PREVIEW_LOG_DIR = ".nb-preview-logs";
export const PREVIEW_LOG_MAX_BYTES = 1024 * 1024;

const writes = new Map<string, Promise<void>>();
const labels: Record<PreviewClientErrorEntry["kind"], string> = {
	error: "脚本错误",
	elerr: "资源加载失败",
	reject: "未处理的 Promise 异常",
	http: "接口异常",
};

/** Serialize all writers for a project, including late browser reports from retired previews. */
export class PreviewLog {
	private root: string;
	private previewId: string;
	private snapshotId: string | null;
	private log: Logger;

	constructor(root: string, previewId: string, snapshotId: string | null, log: Logger) {
		this.root = root;
		this.previewId = previewId;
		this.snapshotId = snapshotId;
		this.log = log;
	}

	activate(): Promise<void> {
		return this.write(`[${new Date().toISOString()}] [平台] 启动预览\n`, true);
	}

	record(message: string): Promise<void> {
		return this.write(`[${new Date().toISOString()}] [平台] ${message}\n`);
	}

	clientErrors(entries: PreviewClientErrorEntry[]): Promise<void> {
		return this.write(
			entries
				.map((entry) => {
					const detail = entry.detail.trim();
					return `[${new Date(entry.at).toISOString()}] [浏览器/${labels[entry.kind]}] ${entry.message}\n${
						detail === ""
							? ""
							: `${detail
									.split("\n")
									.map((line) => `    ${line}`)
									.join("\n")}\n`
					}`;
				})
				.join(""),
		);
	}

	capture(child: ChildProcess, lane: "前端" | "后端"): OutputCapture {
		return captureOutput(child, 32 * 1024, true, (stream, output) => {
			void this.write(`[${lane}/${stream}] ${output}`).catch(() => {});
		});
	}

	async drain(): Promise<void> {
		await writes.get(this.root);
	}

	private write(chunk: string, activate = false): Promise<void> {
		const pending = (writes.get(this.root) ?? Promise.resolve())
			.catch(() => {})
			.then(async () => {
				const dir = join(this.root, PREVIEW_LOG_DIR);
				await mkdir(dir, { recursive: true });
				const file = join(dir, `${this.previewId}.log`);
				const header = `# NexBuild preview ${this.previewId}\n# 代码来源：${this.snapshotId ?? "实时工作区"}\n`;
				let previous = "";
				try {
					previous = await readFile(file, "utf8");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				const content = Buffer.from(
					`${previous.startsWith(header) ? previous.slice(header.length) : previous}${chunk}`,
				);
				// Keep the header and the most recent complete lines within the file-reader budget.
				const budget = PREVIEW_LOG_MAX_BYTES - Buffer.byteLength(header);
				let tail = content;
				if (content.length > budget) {
					tail = content.subarray(content.length - budget);
					const newline = tail.indexOf(10);
					tail = newline === -1 ? Buffer.alloc(0) : tail.subarray(newline + 1);
				}
				const body = Buffer.concat([Buffer.from(header), tail]);
				await writeFile(`${file}.tmp`, body);
				await rename(`${file}.tmp`, file);
				const latestPath = join(this.root, PREVIEW_LOG_NAME);
				let latest = "";
				try {
					latest = await readFile(latestPath, "utf8");
				} catch (error) {
					if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
				}
				if (activate || latest.startsWith(`# NexBuild preview ${this.previewId}\n`)) {
					await writeFile(`${latestPath}.tmp`, body);
					await rename(`${latestPath}.tmp`, latestPath);
				}
			});
		writes.set(this.root, pending);
		void pending
			.catch((error: unknown) => {
				this.log.warn("preview log write failed", { previewId: this.previewId, error: String(error) });
			})
			.finally(() => {
				if (writes.get(this.root) === pending) writes.delete(this.root);
			});
		return pending;
	}
}
