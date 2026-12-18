// 代码 tab：VS Code 风格资源管理器 + 文件类型图标 + 带行号和语法着色的只读编辑器。
import { ColumnWidthOutlined, ReloadOutlined } from "@ant-design/icons";
import type { WorkspaceFileContentDto, WorkspaceFileDto } from "@nexbuild/platform-shared";
import type { TreeDataNode } from "antd";
import { Alert, App, Button, Empty, Spin, Tooltip, Tree } from "antd";
import hljs from "highlight.js/lib/core.js";
import bash from "highlight.js/lib/languages/bash.js";
import css from "highlight.js/lib/languages/css.js";
import javascript from "highlight.js/lib/languages/javascript.js";
import json from "highlight.js/lib/languages/json.js";
import markdown from "highlight.js/lib/languages/markdown.js";
import python from "highlight.js/lib/languages/python.js";
import sql from "highlight.js/lib/languages/sql.js";
import typescript from "highlight.js/lib/languages/typescript.js";
import xml from "highlight.js/lib/languages/xml.js";
import yaml from "highlight.js/lib/languages/yaml.js";
import cssIcon from "material-icon-theme/icons/css.svg?url";
import databaseIcon from "material-icon-theme/icons/database.svg?url";
import documentIcon from "material-icon-theme/icons/document.svg?url";
import fileIcon from "material-icon-theme/icons/file.svg?url";
import folderIcon from "material-icon-theme/icons/folder.svg?url";
import folderOpenIcon from "material-icon-theme/icons/folder-open.svg?url";
import htmlIcon from "material-icon-theme/icons/html.svg?url";
import imageIcon from "material-icon-theme/icons/image.svg?url";
import javascriptIcon from "material-icon-theme/icons/javascript.svg?url";
import jsonIcon from "material-icon-theme/icons/json.svg?url";
import lockIcon from "material-icon-theme/icons/lock.svg?url";
import markdownIcon from "material-icon-theme/icons/markdown.svg?url";
import nodejsIcon from "material-icon-theme/icons/nodejs.svg?url";
import reactIcon from "material-icon-theme/icons/react.svg?url";
import reactTsIcon from "material-icon-theme/icons/react_ts.svg?url";
import typescriptIcon from "material-icon-theme/icons/typescript.svg?url";
import viteIcon from "material-icon-theme/icons/vite.svg?url";
import zipIcon from "material-icon-theme/icons/zip.svg?url";
import {
	type KeyboardEvent as ReactKeyboardEvent,
	type ReactNode,
	useCallback,
	useEffect,
	useMemo,
	useRef,
	useState,
} from "react";
import { listWorkspaceFiles, readWorkspaceFile } from "../../../api/resources";
import { errorText } from "../util";

for (const [name, language] of Object.entries({
	bash,
	css,
	javascript,
	json,
	markdown,
	python,
	sql,
	typescript,
	xml,
	yaml,
})) {
	hljs.registerLanguage(name, language);
}

const HIGHLIGHT_CHAR_LIMIT = 250_000;
const WRAP_STORAGE_KEY = "nb-code-wrap";
const EXTENSION_LANGUAGES: Record<string, string> = {
	bash: "bash",
	cjs: "javascript",
	css: "css",
	cts: "typescript",
	htm: "xml",
	html: "xml",
	js: "javascript",
	json: "json",
	jsonc: "json",
	jsx: "javascript",
	less: "css",
	md: "markdown",
	mdx: "markdown",
	mjs: "javascript",
	mts: "typescript",
	py: "python",
	scss: "css",
	sh: "bash",
	sql: "sql",
	ts: "typescript",
	tsx: "typescript",
	xml: "xml",
	yaml: "yaml",
	yml: "yaml",
};

function extensionOf(path: string): string {
	const name = basename(path);
	const separator = name.lastIndexOf(".");
	return separator === -1 ? "" : name.slice(separator + 1).toLowerCase();
}

function highlightSource(path: string, source: string): string | null {
	if (source.length > HIGHLIGHT_CHAR_LIMIT) return null;
	const language = EXTENSION_LANGUAGES[extensionOf(path)];
	if (language === undefined) return null;
	try {
		return hljs.highlight(source, { language, ignoreIllegals: true }).value;
	} catch {
		return null;
	}
}

/** highlight.js emits escaped text and span tokens. Convert only those tokens to React nodes;
 * any unexpected element is flattened to text instead of being injected into the document. */
function highlightedHtmlToNodes(html: string): ReactNode[] {
	const parsed = new DOMParser().parseFromString(`<pre>${html}</pre>`, "text/html");
	const root = parsed.querySelector("pre");
	if (root === null) return [html];
	const renderNode = (node: ChildNode, key: string): ReactNode => {
		if (node.nodeType === Node.TEXT_NODE) return node.textContent;
		if (node instanceof HTMLSpanElement) {
			return (
				<span key={key} className={node.getAttribute("class") ?? undefined}>
					{Array.from(node.childNodes).map((child, index) => renderNode(child, `${key}-${index}`))}
				</span>
			);
		}
		return node.textContent;
	};
	return Array.from(root.childNodes).map((node, index) => renderNode(node, String(index)));
}

function materialIconForFile(path: string): string {
	const name = basename(path).toLowerCase();
	const extension = extensionOf(path);
	if (name === "package.json") return nodejsIcon;
	if (name === "package-lock.json" || name === "npm-shrinkwrap.json" || name.endsWith(".lock")) return lockIcon;
	if (name.startsWith("vite.config.")) return viteIcon;
	if (["zip", "gz", "tgz", "tar", "rar", "7z"].includes(extension)) return zipIcon;
	if (["png", "jpg", "jpeg", "gif", "webp", "svg", "ico"].includes(extension)) return imageIcon;
	if (["sqlite", "sqlite3", "db"].includes(extension)) return databaseIcon;
	if (["md", "mdx", "markdown"].includes(extension)) return markdownIcon;
	if (["html", "htm"].includes(extension)) return htmlIcon;
	if (["css", "scss", "less"].includes(extension)) return cssIcon;
	if (["json", "jsonc"].includes(extension)) return jsonIcon;
	if (extension === "tsx") return reactTsIcon;
	if (extension === "jsx") return reactIcon;
	if (["js", "mjs", "cjs"].includes(extension)) return javascriptIcon;
	if (["ts", "mts", "cts"].includes(extension)) return typescriptIcon;
	if (["txt", "log"].includes(extension)) return documentIcon;
	return fileIcon;
}

function FileTypeIcon({ path }: { path: string }) {
	return <img className="nb-file-icon" src={materialIconForFile(path)} alt="" aria-hidden />;
}

export interface CodeTabProps {
	projectId: string;
	/** agent.file.changed 计数；>0 变化时去抖 2s 刷新文件树。 */
	fileSignal: number;
	/** 时间线文件 chip 点击 → 聚焦该文件。 */
	focus: { path: string; nonce: number } | null;
	active: boolean;
}

interface IntermediateDir {
	dirs: Map<string, IntermediateDir>;
	files: WorkspaceFileDto[];
}

function basename(path: string): string {
	const index = path.lastIndexOf("/");
	return index === -1 ? path : path.slice(index + 1);
}

function nodeTitle(name: string, path: string, icon: string) {
	return (
		<span className="nb-code-node-content" title={path}>
			<img className="nb-file-icon" src={icon} alt="" aria-hidden />
			<span className="nb-code-node-label">{name}</span>
		</span>
	);
}

function buildTree(entries: WorkspaceFileDto[], expandedKeys: readonly string[]): TreeDataNode[] {
	const root: IntermediateDir = { dirs: new Map(), files: [] };
	const expanded = new Set(expandedKeys);
	const ensureDir = (parts: string[]): IntermediateDir => {
		let node = root;
		for (const part of parts) {
			let child = node.dirs.get(part);
			if (child === undefined) {
				child = { dirs: new Map(), files: [] };
				node.dirs.set(part, child);
			}
			node = child;
		}
		return node;
	};
	for (const entry of entries) {
		const parts = entry.path.split("/").filter((part) => part !== "");
		if (parts.length === 0) continue;
		if (entry.dir) ensureDir(parts);
		else ensureDir(parts.slice(0, -1)).files.push(entry);
	}
	const toNodes = (node: IntermediateDir, prefix: string): TreeDataNode[] => {
		const dirNodes: TreeDataNode[] = [...node.dirs.entries()]
			.sort((a, b) => a[0].localeCompare(b[0]))
			.map(([name, child]) => {
				const path = prefix === "" ? name : `${prefix}/${name}`;
				return {
					key: path,
					title: nodeTitle(name, path, expanded.has(path) ? folderOpenIcon : folderIcon),
					selectable: false,
					children: toNodes(child, path),
				};
			});
		const fileNodes: TreeDataNode[] = node.files
			.slice()
			.sort((a, b) => basename(a.path).localeCompare(basename(b.path)))
			.map((file) => ({
				key: file.path,
				title: nodeTitle(basename(file.path), file.path, materialIconForFile(file.path)),
				isLeaf: true,
			}));
		return [...dirNodes, ...fileNodes];
	};
	return toNodes(root, "");
}

function ancestorDirs(path: string): string[] {
	const parts = path.split("/").filter((part) => part !== "");
	const result: string[] = [];
	let acc = "";
	for (const part of parts.slice(0, -1)) {
		acc = acc === "" ? part : `${acc}/${part}`;
		result.push(acc);
	}
	return result;
}

const REFRESH_DEBOUNCE_MS = 2_000;

export function CodeTab({ projectId, fileSignal, focus, active }: CodeTabProps) {
	const { message } = App.useApp();
	const [entries, setEntries] = useState<WorkspaceFileDto[] | null>(null);
	const [listError, setListError] = useState<string | null>(null);
	const [expandedKeys, setExpandedKeys] = useState<string[]>([]);
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [content, setContent] = useState<WorkspaceFileContentDto | null>(null);
	const [contentLoading, setContentLoading] = useState(false);
	const [wrapCode, setWrapCode] = useState(() => window.localStorage.getItem(WRAP_STORAGE_KEY) === "1");
	const selection = useRef<string | null>(null);

	const toggleWrap = useCallback(() => {
		setWrapCode((previous) => {
			const next = !previous;
			window.localStorage.setItem(WRAP_STORAGE_KEY, next ? "1" : "0");
			return next;
		});
	}, []);
	const onCodeKeyDown = useCallback(
		(event: ReactKeyboardEvent<HTMLElement>) => {
			if (!event.altKey || event.key.toLowerCase() !== "z") return;
			event.preventDefault();
			toggleWrap();
		},
		[toggleWrap],
	);

	const loadFiles = useCallback(async () => {
		try {
			const files = await listWorkspaceFiles(projectId);
			setEntries(files);
			setListError(null);
		} catch (err) {
			setListError(errorText(err));
		}
	}, [projectId]);

	useEffect(() => {
		if (fileSignal === 0) {
			void loadFiles();
			return;
		}
		const timer = window.setTimeout(() => void loadFiles(), REFRESH_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [fileSignal, loadFiles]);

	const openFile = useCallback(
		async (path: string) => {
			selection.current = path;
			setSelectedPath(path);
			setExpandedKeys((prev) => {
				const merged = new Set(prev);
				for (const dir of ancestorDirs(path)) merged.add(dir);
				return [...merged];
			});
			setContentLoading(true);
			try {
				const next = await readWorkspaceFile(projectId, path);
				if (selection.current === path) setContent(next);
			} catch (err) {
				setContent(null);
				message.error(`读取文件失败：${errorText(err)}`);
			} finally {
				setContentLoading(false);
			}
		},
		[projectId, message],
	);

	const isPreviewLog = selectedPath === ".nb-preview.log" || selectedPath?.startsWith(".nb-preview-logs/");
	useEffect(() => {
		if (!active) return;
		void loadFiles();
		let cancelled = false;
		let reading = false;
		const timer = window.setInterval(() => {
			void loadFiles();
			if (!isPreviewLog || selectedPath === null || reading) return;
			reading = true;
			void readWorkspaceFile(projectId, selectedPath)
				.then((next) => {
					if (!cancelled && selection.current === selectedPath) setContent(next);
				})
				.catch(() => {})
				.finally(() => {
					reading = false;
				});
		}, REFRESH_DEBOUNCE_MS);
		return () => {
			cancelled = true;
			window.clearInterval(timer);
		};
	}, [active, loadFiles, isPreviewLog, selectedPath, projectId]);

	useEffect(() => {
		if (focus === null) return;
		void openFile(focus.path);
	}, [focus, openFile]);

	useEffect(() => {
		if (entries === null || expandedKeys.length > 0) return;
		const topLevel = new Set<string>();
		for (const entry of entries) {
			const first = entry.path.split("/")[0];
			if (first !== undefined && entry.path.includes("/")) topLevel.add(first);
		}
		if (topLevel.size > 0) setExpandedKeys([...topLevel]);
	}, [entries, expandedKeys.length]);

	const treeData = useMemo(() => (entries === null ? [] : buildTree(entries, expandedKeys)), [entries, expandedKeys]);
	const fileKeys = useMemo(
		() => new Set((entries ?? []).filter((entry) => !entry.dir).map((entry) => entry.path)),
		[entries],
	);
	const lines = content !== null ? content.content.split("\n") : [];
	const highlightedHtml = useMemo(
		() => (content === null ? null : highlightSource(content.path, content.content)),
		[content],
	);
	const highlightedCode = useMemo(
		() => (highlightedHtml === null ? null : highlightedHtmlToNodes(highlightedHtml)),
		[highlightedHtml],
	);

	return (
		<div className="nb-tab-pane">
			{entries === null && listError === null && (
				<div className="nb-pane-placeholder">
					<Spin />
				</div>
			)}
			{listError !== null && (
				<div className="nb-pane-placeholder">
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={`文件树加载失败：${listError}`}>
						<Button icon={<ReloadOutlined />} onClick={() => void loadFiles()}>
							重试
						</Button>
					</Empty>
				</div>
			)}
			{entries !== null && entries.length === 0 && (
				<div className="nb-pane-placeholder">
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="工作区还没有文件，开始生成后会自动出现。" />
				</div>
			)}
			{entries !== null && entries.length > 0 && (
				<div className="nb-code-layout">
					<aside className="nb-code-tree" aria-label="工作区资源管理器">
						<div className="nb-code-explorer-head">
							<span>资源管理器</span>
							<Tooltip title="刷新文件树">
								<Button
									size="small"
									type="text"
									icon={<ReloadOutlined />}
									onClick={() => void loadFiles()}
									aria-label="刷新文件树"
								/>
							</Tooltip>
						</div>
						<div className="nb-code-explorer-root">工作区</div>
						<Tree
							className="nb-code-explorer-tree"
							treeData={treeData}
							blockNode
							selectedKeys={selectedPath !== null ? [selectedPath] : []}
							expandedKeys={expandedKeys}
							onExpand={(keys) => setExpandedKeys(keys.map(String))}
							onSelect={(keys) => {
								const key = keys[0];
								if (key !== undefined && fileKeys.has(String(key))) void openFile(String(key));
							}}
						/>
					</aside>
					<div className="nb-code-viewer">
						{content === null && !contentLoading && (
							<div className="nb-pane-placeholder">
								<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="在左侧选择文件查看内容" />
							</div>
						)}
						{contentLoading && (
							<div className="nb-pane-placeholder">
								<Spin />
							</div>
						)}
						{content !== null && !contentLoading && (
							<>
								<div className="nb-code-viewer-head">
									<div className="nb-code-file-tab" title={content.path}>
										<FileTypeIcon path={content.path} />
										<span>{basename(content.path)}</span>
									</div>
									<Tooltip title="切换自动换行（Alt + Z）">
										<Button
											className={`nb-code-wrap-toggle${wrapCode ? " active" : ""}`}
											size="small"
											type="text"
											icon={<ColumnWidthOutlined />}
											onClick={toggleWrap}
											aria-label={wrapCode ? "关闭自动换行" : "开启自动换行"}
											aria-pressed={wrapCode}
										>
											<span className="nb-code-wrap-label">自动换行</span>
										</Button>
									</Tooltip>
									<span className="nb-code-file-size">{(content.size / 1024).toFixed(1)} KB</span>
									<Tooltip title="重新加载">
										<Button
											size="small"
											type="text"
											icon={<ReloadOutlined />}
											onClick={() => void openFile(content.path)}
											aria-label="重新加载文件"
										/>
									</Tooltip>
								</div>
								<div className="nb-code-breadcrumb" title={content.path}>
									{content.path}
								</div>
								{content.truncated && (
									<Alert
										type="warning"
										showIcon
										banner
										message="文件超过 1MB，仅展示截断内容。"
										style={{ padding: "2px 12px" }}
									/>
								)}
								<div
									className={`nb-code-body${wrapCode ? " wrap" : ""}`}
									role="region"
									aria-label={`代码内容：${content.path}`}
									onBeforeInput={(event) => event.preventDefault()}
									onPaste={(event) => event.preventDefault()}
									onCut={(event) => event.preventDefault()}
									onDrop={(event) => event.preventDefault()}
									onCompositionStart={(event) => event.preventDefault()}
								>
									<div className="nb-code-gutter" aria-hidden>
										{lines.map((_, index) => index + 1).join("\n")}
									</div>
									{highlightedCode === null ? (
										<div
											className="nb-code-pre hljs"
											role="textbox"
											contentEditable
											suppressContentEditableWarning
											aria-readonly="true"
											aria-multiline="true"
											aria-label="只读代码，Alt + Z 切换自动换行"
											tabIndex={0}
											onKeyDown={onCodeKeyDown}
										>
											{content.content}
										</div>
									) : (
										<div
											className="nb-code-pre hljs"
											role="textbox"
											contentEditable
											suppressContentEditableWarning
											aria-readonly="true"
											aria-multiline="true"
											aria-label="只读代码，Alt + Z 切换自动换行"
											tabIndex={0}
											onKeyDown={onCodeKeyDown}
										>
											{highlightedCode}
										</div>
									)}
								</div>
							</>
						)}
					</div>
				</div>
			)}
		</div>
	);
}
