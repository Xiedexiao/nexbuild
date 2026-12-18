// 骨架增量制品（artifact kind=skeleton:<key>）：JSON `{ "files": { "relative/path": "content" } }`。
// 播种基础骨架后把这些文件叠加写入工作区（只影响新项目，且只新增/覆盖指定文件，路径必须留在
// 工作区内）。RSI 可以提出新增共享组件/hook 的候选，经评估后晋升。
import { mkdir, writeFile } from "node:fs/promises";
import { dirname, join, normalize, sep } from "node:path";

export interface SkeletonArtifact {
	files: Record<string, string>;
}

/** Parse and validate a skeleton overlay artifact; throws readable Chinese errors on bad shape. */
export function parseSkeletonArtifact(content: string): SkeletonArtifact {
	let raw: unknown;
	try {
		raw = JSON.parse(content);
	} catch (error) {
		throw new Error(`skeleton 制品不是合法 JSON：${error instanceof Error ? error.message : String(error)}`);
	}
	if (typeof raw !== "object" || raw === null || Array.isArray(raw)) {
		throw new Error("skeleton 制品必须是 JSON 对象");
	}
	const files = (raw as { files?: unknown }).files;
	if (typeof files !== "object" || files === null || Array.isArray(files)) {
		throw new Error("skeleton 制品缺少 files 对象");
	}
	const out: Record<string, string> = {};
	for (const [path, value] of Object.entries(files as Record<string, unknown>)) {
		if (typeof value !== "string") throw new Error(`skeleton 文件内容必须是字符串：${path}`);
		const normalized = normalizeSkeletonPath(path);
		out[normalized] = value;
	}
	return { files: out };
}

/** Reject absolute paths / traversal so an artifact can only write inside the workspace. */
export function normalizeSkeletonPath(path: string): string {
	const replaced = path.replaceAll("\\", "/").replace(/^\.\//, "");
	const normalized = normalize(replaced).replaceAll("\\", "/");
	if (
		replaced === "" ||
		replaced.startsWith("/") ||
		normalized.startsWith("..") ||
		normalized.includes(`..${sep}`) ||
		normalized === ".." ||
		normalized.split("/").includes("..")
	) {
		throw new Error(`skeleton 文件路径非法（必须位于工作区内）：${JSON.stringify(path)}`);
	}
	return normalized;
}

/** Write overlay files into a freshly seeded workspace; returns the number of files written. */
export async function applySkeletonOverlay(workspace: string, content: string): Promise<number> {
	const parsed = parseSkeletonArtifact(content);
	let written = 0;
	for (const [relativePath, fileContent] of Object.entries(parsed.files)) {
		const target = join(workspace, relativePath);
		await mkdir(dirname(target), { recursive: true });
		await writeFile(target, fileContent, "utf8");
		written += 1;
	}
	return written;
}
