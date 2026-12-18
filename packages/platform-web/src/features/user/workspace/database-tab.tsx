// 数据库 tab（工作台 预览/代码/数据库/发布）：应用数据浏览。
//   GET /projects/:id/data/files            → 文件清单（工作区草稿 或 已发布应用的数据卷）
//   GET /projects/:id/data/file?path=       → json/csv/text 内容（候选路径，见 api/resources.ts）
//   GET /projects/:id/data/sqlite?path=     → 表清单 + 每表行数 + DDL
//   GET /projects/:id/data/sqlite/rows?...  → 单表数据页（limit 50，null 单元格显示 —）
// 端点尚未部署（404）时只在页签内内联提示，不阻塞其它页签；生成中显示骨架而不报错。
import { DatabaseOutlined, FileOutlined, FileTextOutlined, ReloadOutlined, TableOutlined } from "@ant-design/icons";
import type {
	DataFileContentDto,
	DataFileDto,
	DataFileKind,
	ProjectDto,
	SqliteRowsDto,
	SqliteTablesDto,
} from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import { Alert, Button, Collapse, Empty, List, Pagination, Skeleton, Space, Spin, Table, Tag, Typography } from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ApiError } from "../../../api/client";
import { getSqliteRows, getSqliteTables, listDataFiles, readDataFile } from "../../../api/resources";
import { errorText } from "../util";

export interface DatabaseTabProps {
	project: ProjectDto;
	/** agent.file.changed 计数；>0 变化时去抖 2s 刷新文件清单。 */
	fileSignal: number;
}

const REFRESH_DEBOUNCE_MS = 2_000;
const ROWS_PAGE_SIZE = 50;

const EMPTY_HINT =
	"静态应用无数据库；全栈应用的数据以 JSON/SQLite 存放在 backend/ 或已发布应用的数据卷（发布后这里会显示数据卷中的文件）。";

const ENDPOINT_MISSING_HINT =
	"服务端未提供数据接口（404）：/projects/{id}/data/* 端点可能尚未部署（旧构建），稍后可重试。";

function endpointMessage(err: unknown): string {
	if (err instanceof ApiError && err.status === 404) return ENDPOINT_MISSING_HINT;
	return errorText(err);
}

function isMissingEndpoint(err: unknown): boolean {
	return err instanceof ApiError && err.status === 404;
}

function formatBytes(size: number | null | undefined): string {
	if (size == null) return "—";
	if (size < 1024) return `${size} B`;
	if (size < 1024 * 1024) return `${(size / 1024).toFixed(1)} KB`;
	return `${(size / 1024 / 1024).toFixed(2)} MB`;
}

function kindIcon(kind: DataFileKind) {
	switch (kind) {
		case "sqlite":
			return <DatabaseOutlined style={{ color: "var(--nb-accent-soft)" }} />;
		case "json":
			return <FileTextOutlined style={{ color: "#9254de" }} />;
		case "csv":
			return <TableOutlined style={{ color: "#13c2c2" }} />;
		default:
			return <FileOutlined style={{ color: "#8c8c8c" }} />;
	}
}

function kindLabel(kind: DataFileKind): string {
	switch (kind) {
		case "sqlite":
			return "SQLite";
		case "json":
			return "JSON";
		case "csv":
			return "CSV";
		case "text":
			return "文本";
		default:
			return "二进制";
	}
}

/** 等宽 + 行号只读预览（复用代码页签的 .nb-code-* 样式）。 */
function TextPreview({ text }: { text: string }) {
	const lines = text.split("\n");
	return (
		<div className="nb-code-body">
			<div className="nb-code-gutter" aria-hidden>
				{lines.map((_, index) => index + 1).join("\n")}
			</div>
			<pre className="nb-code-pre">{text}</pre>
		</div>
	);
}

interface SqliteRowRecord {
	key: number;
	cells: (string | number | null)[];
}

function formatCell(value: string | number | null) {
	if (value === null) return <Typography.Text type="secondary">—</Typography.Text>;
	if (typeof value === "number") return value;
	if (value === "") return <Typography.Text type="secondary">（空）</Typography.Text>;
	return <Typography.Text title={value}>{value}</Typography.Text>;
}

/**
 * SQLite 浏览：表清单（行数）+ DDL 折叠 + 单表数据分页表格。
 * 以 path 作为 key 挂载（父组件传入），切换文件即重置内部状态。
 */
function SqliteExplorer({ projectId, file }: { projectId: string; file: DataFileDto }) {
	const [tables, setTables] = useState<SqliteTablesDto | null>(null);
	const [tablesError, setTablesError] = useState<string | null>(null);
	const [tablesLoading, setTablesLoading] = useState(false);
	const [selectedTable, setSelectedTable] = useState<string | null>(null);
	const [rows, setRows] = useState<SqliteRowsDto | null>(null);
	const [rowsError, setRowsError] = useState<string | null>(null);
	const [rowsLoading, setRowsLoading] = useState(false);
	const [rowsOffset, setRowsOffset] = useState(0);
	const [nonce, setNonce] = useState(0);

	// biome-ignore lint/correctness/useExhaustiveDependencies: nonce 仅作手动刷新触发器，不在 effect 体内读取
	useEffect(() => {
		let cancelled = false;
		setTablesLoading(true);
		getSqliteTables(projectId, file.path)
			.then((value) => {
				if (cancelled) return;
				setTables(value);
				setTablesError(null);
				setSelectedTable((prev) =>
					prev != null && value.tables.some((table) => table.name === prev)
						? prev
						: (value.tables[0]?.name ?? null),
				);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setTables(null);
				setTablesError(endpointMessage(err));
			})
			.finally(() => {
				if (!cancelled) setTablesLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [projectId, file.path, nonce]);

	// biome-ignore lint/correctness/useExhaustiveDependencies: nonce 仅作手动刷新触发器，不在 effect 体内读取
	useEffect(() => {
		if (selectedTable === null) {
			setRows(null);
			return;
		}
		let cancelled = false;
		setRowsLoading(true);
		getSqliteRows(projectId, file.path, selectedTable, { limit: ROWS_PAGE_SIZE, offset: rowsOffset })
			.then((value) => {
				if (cancelled) return;
				setRows(value);
				setRowsError(null);
			})
			.catch((err: unknown) => {
				if (cancelled) return;
				setRows(null);
				setRowsError(endpointMessage(err));
			})
			.finally(() => {
				if (!cancelled) setRowsLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [projectId, file.path, selectedTable, rowsOffset, nonce]);

	const tableColumns: TableColumnsType<SqliteTablesDto["tables"][number]> = [
		{
			title: "表名",
			dataIndex: "name",
			render: (name: string) => (
				<Button
					type="link"
					size="small"
					style={{ padding: 0 }}
					onClick={() => {
						setSelectedTable(name);
						setRowsOffset(0);
					}}
				>
					{name}
				</Button>
			),
		},
		{
			title: "行数",
			dataIndex: "rowCount",
			width: 90,
			render: (value: number | null) => (value == null ? "—" : value),
		},
	];

	const rowColumns: TableColumnsType<SqliteRowRecord> = (rows?.columns ?? []).map((column, index) => ({
		title: column,
		key: `${column}-${index}`,
		ellipsis: true,
		render: (_: unknown, record: SqliteRowRecord) => formatCell(record.cells[index] ?? null),
	}));

	const rowData: SqliteRowRecord[] = (rows?.rows ?? []).map((cells, index) => ({ key: index, cells }));

	return (
		<Space direction="vertical" size={10} style={{ width: "100%" }}>
			<Space style={{ width: "100%", justifyContent: "space-between" }} wrap>
				<Typography.Text type="secondary" style={{ fontSize: 12 }}>
					<Typography.Text style={{ fontSize: 12 }} code>
						{file.path}
					</Typography.Text>{" "}
					· {formatBytes(file.size)}
				</Typography.Text>
				<Button
					size="small"
					type="text"
					icon={<ReloadOutlined />}
					loading={tablesLoading || rowsLoading}
					onClick={() => setNonce((value) => value + 1)}
				>
					刷新
				</Button>
			</Space>
			{tablesError != null && (
				<Alert showIcon type="warning" message="SQLite 结构不可用" description={tablesError} />
			)}
			{tablesLoading && tables == null ? <Spin /> : null}
			{tables != null && tables.tables.length === 0 ? (
				<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="该 SQLite 文件里还没有表" />
			) : null}
			{tables != null && tables.tables.length > 0 ? (
				<>
					<Table rowKey="name" size="small" columns={tableColumns} dataSource={tables.tables} pagination={false} />
					<Collapse
						size="small"
						items={tables.schema.map((item) => ({
							key: item.name,
							label: `DDL · ${item.name}`,
							children: (
								<pre style={{ margin: 0, maxHeight: 200, overflow: "auto", fontSize: 12 }}>
									{item.sql ?? "-- 无 DDL 信息"}
								</pre>
							),
						}))}
					/>
					<Typography.Text strong style={{ fontSize: 12 }}>
						数据预览{selectedTable != null ? ` · ${selectedTable}` : ""}
					</Typography.Text>
					{rowsError != null && <Alert showIcon type="warning" message="数据读取失败" description={rowsError} />}
					{rowsLoading && rows == null ? <Spin /> : null}
					{rows != null ? (
						<>
							{rows.truncated ? (
								<Alert
									type="warning"
									showIcon
									banner
									message="结果已截断，仅返回前若干行。"
									style={{ padding: "2px 12px" }}
								/>
							) : null}
							<Table<SqliteRowRecord>
								rowKey="key"
								size="small"
								loading={rowsLoading}
								columns={rowColumns}
								dataSource={rowData}
								scroll={{ x: "max-content" }}
								pagination={false}
								locale={{ emptyText: "该表暂无数据行" }}
							/>
							<div style={{ display: "flex", justifyContent: "flex-end" }}>
								<Pagination
									size="small"
									current={Math.floor(rowsOffset / ROWS_PAGE_SIZE) + 1}
									pageSize={ROWS_PAGE_SIZE}
									total={rows.total ?? rowsOffset + rows.rows.length}
									showSizeChanger={false}
									onChange={(page) => setRowsOffset((page - 1) * ROWS_PAGE_SIZE)}
								/>
							</div>
						</>
					) : null}
				</>
			) : null}
		</Space>
	);
}

export function DatabaseTab({ project, fileSignal }: DatabaseTabProps) {
	const [files, setFiles] = useState<DataFileDto[] | null>(null);
	const [source, setSource] = useState<DataFileDto["source"]>("workspace");
	const [volumeName, setVolumeName] = useState<string | null>(null);
	const [truncated, setTruncated] = useState(false);
	const [listError, setListError] = useState<{ text: string; missing: boolean } | null>(null);
	const [listLoading, setListLoading] = useState(false);
	const [selectedPath, setSelectedPath] = useState<string | null>(null);
	const [content, setContent] = useState<DataFileContentDto | null>(null);
	const [contentError, setContentError] = useState<string | null>(null);
	const [contentLoading, setContentLoading] = useState(false);

	const loadFiles = useCallback(async () => {
		setListLoading(true);
		try {
			const result = await listDataFiles(project.id);
			setFiles(result.files);
			setSource(result.source);
			setVolumeName(result.volumeName);
			setTruncated(result.truncated);
			setListError(null);
		} catch (err) {
			setFiles(null);
			setListError({ text: endpointMessage(err), missing: isMissingEndpoint(err) });
		} finally {
			setListLoading(false);
		}
	}, [project.id]);

	useEffect(() => {
		if (fileSignal === 0) {
			void loadFiles();
			return;
		}
		const timer = window.setTimeout(() => void loadFiles(), REFRESH_DEBOUNCE_MS);
		return () => window.clearTimeout(timer);
	}, [fileSignal, loadFiles]);

	const selected: DataFileDto | null = useMemo(
		() => (files ?? []).find((file) => file.path === selectedPath) ?? null,
		[files, selectedPath],
	);

	const openFile = useCallback(
		async (file: DataFileDto) => {
			setSelectedPath(file.path);
			setContent(null);
			setContentError(null);
			if (file.kind === "sqlite") return; // sqlite 的表结构/行由 SqliteExplorer 拉取
			setContentLoading(true);
			try {
				setContent(await readDataFile(project.id, file.path, file.source));
			} catch (err) {
				setContentError(endpointMessage(err));
			} finally {
				setContentLoading(false);
			}
		},
		[project.id],
	);

	// json 格式化只读预览；解析失败时按原文展示并给出提示。
	const preview = useMemo(() => {
		if (content == null || content.content == null) return null;
		if (content.kind !== "json") return { text: content.content, invalidJson: false };
		try {
			return { text: JSON.stringify(JSON.parse(content.content), null, 2), invalidJson: false };
		} catch {
			return { text: content.content, invalidJson: true };
		}
	}, [content]);

	const generating = project.status === "generating";

	return (
		<div className="nb-tab-pane">
			<div className="nb-preview-toolbar">
				<Button
					size="small"
					type="text"
					icon={<ReloadOutlined />}
					loading={listLoading}
					onClick={() => void loadFiles()}
				>
					刷新
				</Button>
				<span className="nb-preview-url">
					{files != null
						? `${files.length} 个数据文件 · 来源：${source === "volume" ? `数据卷${volumeName != null ? ` ${volumeName}` : ""}` : "工作区草稿"}`
						: "应用数据（JSON / CSV / SQLite）"}
				</span>
			</div>

			{generating && files == null ? (
				<div style={{ padding: 12 }}>
					<Skeleton active paragraph={{ rows: 4 }} title={false} />
					<Typography.Text type="secondary" style={{ fontSize: 12 }}>
						应用正在生成，数据文件生成完成后会自动出现在这里。
					</Typography.Text>
				</div>
			) : null}

			{listError != null && (
				<div style={{ padding: "8px 12px 0" }}>
					<Alert
						showIcon
						type={listError.missing ? "warning" : "error"}
						message="数据文件加载失败"
						description={listError.text}
						action={
							<Button size="small" onClick={() => void loadFiles()}>
								重试
							</Button>
						}
					/>
				</div>
			)}

			{listError == null && files != null && files.length === 0 && !generating ? (
				<div className="nb-pane-placeholder">
					<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={EMPTY_HINT} />
				</div>
			) : null}

			{files != null && files.length > 0 ? (
				<div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
					{truncated ? (
						<Alert
							type="warning"
							showIcon
							banner
							message="部分目录因数量/体积上限被跳过，清单可能不完整。"
							style={{ padding: "2px 12px" }}
						/>
					) : null}
					<div style={{ maxHeight: 200, overflow: "auto", borderBottom: "1px solid var(--nb-border-soft)" }}>
						<List
							size="small"
							dataSource={files}
							renderItem={(file) => (
								<List.Item
									style={{
										paddingInline: 12,
										background: file.path === selectedPath ? "rgba(99, 102, 241, 0.16)" : undefined,
									}}
								>
									<Button
										type="text"
										block
										style={{ height: "auto", padding: "4px 0", textAlign: "left" }}
										onClick={() => void openFile(file)}
									>
										<Space size={8} style={{ width: "100%", minWidth: 0 }}>
											{kindIcon(file.kind)}
											<Typography.Text style={{ fontSize: 12, wordBreak: "break-all" }} title={file.path}>
												{file.path}
											</Typography.Text>
											<Tag style={{ marginInlineStart: "auto" }}>{kindLabel(file.kind)}</Tag>
											<Tag color={file.source === "volume" ? "geekblue" : "default"}>
												{file.source === "volume" ? "数据卷" : "工作区"}
											</Tag>
											<Typography.Text type="secondary" style={{ fontSize: 12 }}>
												{formatBytes(file.size)}
											</Typography.Text>
										</Space>
									</Button>
								</List.Item>
							)}
						/>
					</div>
					<div style={{ flex: 1, minHeight: 0, display: "flex", flexDirection: "column" }}>
						{selected == null ? (
							<div className="nb-pane-placeholder">
								<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="选择上方文件查看数据内容" />
							</div>
						) : null}
						{selected != null && selected.kind === "sqlite" ? (
							<div style={{ padding: 12, overflow: "auto", flex: 1, minHeight: 0 }}>
								<SqliteExplorer key={selected.path} projectId={project.id} file={selected} />
							</div>
						) : null}
						{selected != null && selected.kind !== "sqlite" ? (
							<>
								<div className="nb-code-viewer-head">
									<span className="nb-code-path" title={selected.path}>
										{selected.path}
									</span>
									<span>{formatBytes(content?.size ?? selected.size)}</span>
								</div>
								{contentLoading ? (
									<div className="nb-pane-placeholder">
										<Spin />
									</div>
								) : null}
								{contentError != null ? (
									<div style={{ padding: 12 }}>
										<Alert showIcon type="warning" message="内容预览不可用" description={contentError} />
									</div>
								) : null}
								{content != null && content.content == null ? (
									<div style={{ padding: 12 }}>
										<Alert
											showIcon
											type="info"
											message="该文件为二进制内容，不支持文本预览，仅展示清单信息。"
										/>
									</div>
								) : null}
								{preview != null ? (
									<>
										{content?.truncated ? (
											<Alert
												type="warning"
												showIcon
												banner
												message="文件较大，仅展示截断内容。"
												style={{ padding: "2px 12px" }}
											/>
										) : null}
										{preview.invalidJson ? (
											<Alert
												type="warning"
												showIcon
												banner
												message="JSON 解析失败，按原文展示。"
												style={{ padding: "2px 12px" }}
											/>
										) : null}
										<TextPreview text={preview.text} />
									</>
								) : null}
							</>
						) : null}
					</div>
				</div>
			) : null}
		</div>
	);
}
