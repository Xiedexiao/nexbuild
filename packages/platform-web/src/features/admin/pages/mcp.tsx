// MCP 服务管理：worker 每 turn 将启用的 MCP server 物化进工作区 .mcp.json，pi-mcp-adapter
// 按需加载（stdio = 容器内拉起进程；http/sse = 远程直连）。列表 + 编辑抽屉（transport 切换
// stdio / 远程两套表单），env/headers/args 用等宽 JSON 编辑；密钥只在保存时写入，永不回显。
import { PlusOutlined } from "@ant-design/icons";
import type { McpServerDto, McpTransport } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import {
	Alert,
	App,
	Button,
	Card,
	Col,
	Drawer,
	Form,
	Input,
	Popconfirm,
	Row,
	Select,
	Space,
	Switch,
	Table,
	Tag,
	Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import type { CreateMcpServerInput, UpdateMcpServerInput } from "../api";
import { createMcpServer, deleteMcpServer, fetchMcpServers, testMcpServer, updateMcpServer } from "../api";
import { formatDateTime, MONO_STYLE, useReportError } from "../shared";

const TRANSPORT_OPTIONS: { value: McpTransport; label: string }[] = [
	{ value: "stdio", label: "stdio（容器内命令）" },
	{ value: "http", label: "HTTP（远程服务）" },
	{ value: "sse", label: "SSE（远程服务）" },
];

/** JSON 对象编辑（env/headers）：解析失败返回 undefined，由表单校验提示。 */
function parseJsonObject(text: string): Record<string, string> | undefined {
	const trimmed = text.trim();
	if (trimmed === "") return {};
	try {
		const parsed: unknown = JSON.parse(trimmed);
		if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
		const out: Record<string, string> = {};
		for (const [key, value] of Object.entries(parsed)) {
			if (typeof value !== "string") return undefined;
			out[key] = value;
		}
		return out;
	} catch {
		return undefined;
	}
}

/** args 编辑：每行一个参数。 */
function parseArgLines(text: string): string[] {
	const lines = text
		.split("\n")
		.map((line) => line.trim())
		.filter((line) => line !== "");
	return lines;
}

interface McpFormValues {
	name?: string;
	description?: string;
	transport: McpTransport;
	command?: string;
	argsText?: string;
	envText?: string;
	url?: string;
	headersText?: string;
	enabled: boolean;
}

type McpDraft = McpServerDto | "new" | null;

export default function McpServersPage() {
	const { message } = App.useApp();
	const report = useReportError();

	const [servers, setServers] = useState<McpServerDto[]>([]);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [reloadKey, setReloadKey] = useState(0);
	const [draft, setDraft] = useState<McpDraft>(null);
	const [saving, setSaving] = useState(false);
	const [testingId, setTestingId] = useState<string | null>(null);
	const [form] = Form.useForm<McpFormValues>();
	const transport = Form.useWatch("transport", form);

	const reload = useCallback(() => setReloadKey((key) => key + 1), []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 仅作手动刷新触发器，不在 effect 体内读取
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		fetchMcpServers()
			.then((list) => {
				if (cancelled) return;
				setServers(list);
				setLoadError(null);
			})
			.catch((err) => {
				if (cancelled) return;
				setServers([]);
				setLoadError(report(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [reloadKey, report]);

	const openDrawer = (target: McpDraft) => {
		form.resetFields();
		if (target != null && target !== "new") {
			form.setFieldsValue({
				name: target.name,
				description: target.description ?? undefined,
				transport: target.transport,
				command: target.command ?? undefined,
				url: target.url ?? undefined,
				enabled: target.enabled,
			});
		} else {
			form.setFieldsValue({ transport: "stdio", enabled: true });
		}
		setDraft(target);
	};

	const onSave = async () => {
		let values: McpFormValues;
		try {
			values = await form.validateFields();
		} catch {
			return;
		}
		const envText = values.envText ?? "";
		const env = parseJsonObject(envText);
		if (env === undefined) {
			form.setFields([{ name: "envText", errors: ["不是合法的 JSON 对象（键和值都必须是字符串）"] }]);
			return;
		}
		const args = parseArgLines(values.argsText ?? "");
		const headersText = values.headersText ?? "";
		const headers = parseJsonObject(headersText);
		if (headers === undefined) {
			form.setFields([{ name: "headersText", errors: ["不是合法的 JSON 对象（键和值都必须是字符串）"] }]);
			return;
		}
		setSaving(true);
		try {
			if (draft === "new") {
				const input: CreateMcpServerInput = {
					name: (values.name ?? "").trim(),
					description: values.description?.trim() ? values.description.trim() : undefined,
					transport: values.transport,
					command: values.command?.trim() || undefined,
					args: args.length > 0 ? args : undefined,
					env: Object.keys(env).length > 0 ? env : undefined,
					url: values.url?.trim() || undefined,
					headers: Object.keys(headers).length > 0 ? headers : undefined,
					enabled: values.enabled,
				};
				await createMcpServer(input);
				message.success(`MCP 服务 ${input.name} 已创建（下一轮生成生效）`);
			} else if (draft != null) {
				const input: UpdateMcpServerInput = {
					description: values.description?.trim() ? values.description.trim() : undefined,
					transport: values.transport,
					command: values.command?.trim() || undefined,
					args: args.length > 0 ? args : undefined,
					env: Object.keys(env).length > 0 ? env : undefined,
					url: values.url?.trim() || undefined,
					headers: Object.keys(headers).length > 0 ? headers : undefined,
					enabled: values.enabled,
				};
				await updateMcpServer(draft.id, input);
				message.success("MCP 服务已保存（下一轮生成生效）");
			}
			setDraft(null);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setSaving(false);
		}
	};

	const onToggleEnabled = async (row: McpServerDto, enabled: boolean) => {
		try {
			await updateMcpServer(row.id, { enabled });
			message.success(enabled ? "MCP 服务已启用" : "MCP 服务已停用");
			reload();
		} catch (err) {
			report(err);
		}
	};

	const onDelete = async (row: McpServerDto) => {
		try {
			await deleteMcpServer(row.id);
			message.success(`MCP 服务 ${row.name} 已删除`);
			reload();
		} catch (err) {
			report(err);
		}
	};

	const onTest = async (row: McpServerDto) => {
		setTestingId(row.id);
		try {
			const result = await testMcpServer(row.id);
			if (result.ok) {
				message.success(`连接正常：${result.message ?? "ok"}`);
			} else {
				message.warning(`连接失败：${result.message ?? "未知错误"}`);
			}
		} catch (err) {
			report(err);
		} finally {
			setTestingId(null);
		}
	};

	const editing = draft != null && draft !== "new" ? draft : null;

	const columns: TableColumnsType<McpServerDto> = [
		{
			title: "名称",
			dataIndex: "name",
			width: 160,
			render: (value: string) => <Tag style={MONO_STYLE}>{value}</Tag>,
		},
		{ title: "描述", dataIndex: "description", width: 220, render: (v: string | null) => v ?? "—" },
		{
			title: "传输",
			dataIndex: "transport",
			width: 110,
			render: (value: McpTransport) => <Tag color={value === "stdio" ? "blue" : "geekblue"}>{value}</Tag>,
		},
		{
			title: "目标",
			key: "target",
			width: 280,
			render: (_, row) => (
				<Typography.Text style={MONO_STYLE} ellipsis={{ tooltip: true }}>
					{row.transport === "stdio" ? [row.command, ...row.args].filter(Boolean).join(" ") : (row.url ?? "—")}
				</Typography.Text>
			),
		},
		{
			title: "密钥",
			key: "secrets",
			width: 160,
			render: (_, row) => {
				const envCount = row.envKeys.length;
				const headerCount = row.headerKeys.length;
				if (envCount === 0 && headerCount === 0) return "—";
				return (
					<Space size={4} wrap>
						{envCount > 0 && <Tag color="gold">env ×{envCount}</Tag>}
						{headerCount > 0 && <Tag color="gold">headers ×{headerCount}</Tag>}
					</Space>
				);
			},
		},
		{
			title: "启用",
			dataIndex: "enabled",
			width: 80,
			render: (enabled: boolean, row) => (
				<Switch size="small" checked={enabled} onChange={(checked) => void onToggleEnabled(row, checked)} />
			),
		},
		{ title: "更新时间", dataIndex: "updatedAt", width: 180, render: formatDateTime },
		{
			title: "操作",
			key: "actions",
			width: 170,
			render: (_, row) => (
				<Space size={0}>
					<Button type="link" size="small" loading={testingId === row.id} onClick={() => void onTest(row)}>
						测试
					</Button>
					<Button type="link" size="small" onClick={() => openDrawer(row)}>
						编辑
					</Button>
					<Popconfirm
						title={`删除 MCP 服务 ${row.name}？`}
						description="删除后下一轮生成不再注入该服务。"
						okText="删除"
						cancelText="取消"
						okButtonProps={{ danger: true }}
						onConfirm={() => void onDelete(row)}
					>
						<Button type="link" size="small" danger>
							删除
						</Button>
					</Popconfirm>
				</Space>
			),
		},
	];

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Alert
				type="info"
				showIcon
				message="启用的 MCP 服务在下一轮生成生效；引擎按需加载，不占用常驻上下文。"
				description="worker 每个生成轮次把启用的服务写入工作区 .mcp.json，pi-mcp-adapter 在引擎需要时才拉起对应服务。stdio 服务在 worker 容器内执行；密钥（env/headers）加密存储，仅保存时不回显。"
			/>
			{loadError != null && (
				<Alert type="error" showIcon message="MCP 服务列表加载失败" description={loadError} closable />
			)}
			<Card
				size="small"
				title={`MCP 服务（${servers.length}）`}
				extra={
					<Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => openDrawer("new")}>
						新建服务
					</Button>
				}
			>
				<Table<McpServerDto>
					rowKey="id"
					size="middle"
					loading={loading}
					columns={columns}
					dataSource={servers}
					pagination={false}
					scroll={{ x: 1200 }}
				/>
			</Card>

			<Drawer
				title={editing ? `编辑 MCP 服务 ${editing.name}` : "新建 MCP 服务"}
				width={720}
				open={draft != null}
				onClose={() => setDraft(null)}
				forceRender
				extra={
					<Space>
						<Button onClick={() => setDraft(null)}>取消</Button>
						<Button type="primary" loading={saving} onClick={() => void onSave()}>
							保存
						</Button>
					</Space>
				}
			>
				<Form form={form} layout="vertical">
					<Row gutter={16}>
						<Col span={12}>
							<Form.Item
								name="name"
								label="名称（.mcp.json 的 key）"
								rules={[
									{ required: true, message: "请输入名称" },
									{ pattern: /^[a-zA-Z0-9_-]+$/, message: "仅限字母、数字、下划线和连字符" },
									{ max: 64, message: "最长 64 个字符" },
								]}
								extra={editing ? "创建后不可修改" : "唯一标识，如 context7"}
							>
								<Input placeholder="context7" style={MONO_STYLE} disabled={editing != null} />
							</Form.Item>
						</Col>
						<Col span={12}>
							<Form.Item name="transport" label="传输方式" rules={[{ required: true }]}>
								<Select options={TRANSPORT_OPTIONS} />
							</Form.Item>
						</Col>
					</Row>
					<Form.Item name="description" label="描述" rules={[{ max: 512, message: "最长 512 个字符" }]}>
						<Input.TextArea rows={2} placeholder="服务用途说明（可选）" />
					</Form.Item>

					{transport !== "http" && transport !== "sse" && (
						<>
							<Form.Item
								name="command"
								label="命令（worker 容器内执行）"
								rules={[{ required: true, message: "请输入命令" }]}
								extra="如 npx、node 或容器内绝对路径；该进程只在引擎用到时被拉起"
							>
								<Input placeholder="npx" style={MONO_STYLE} />
							</Form.Item>
							<Form.Item
								name="argsText"
								label="参数（每行一个）"
								extra="命令行参数按行拆分，如 -y 与包名各占一行"
							>
								<Input.TextArea rows={3} style={MONO_STYLE} placeholder={"-y\n@upstash/context7-mcp"} />
							</Form.Item>
							<Form.Item
								name="envText"
								label="环境变量（JSON；值加密存储）"
								extra='如 {"API_KEY":"sk-..."}；保存后不再回显'
							>
								<Input.TextArea rows={3} style={MONO_STYLE} placeholder='{"API_KEY":"sk-..."}' />
							</Form.Item>
						</>
					)}

					{transport === "http" && (
						<>
							<Form.Item
								name="url"
								label="服务地址（URL）"
								rules={[{ required: true, message: "请输入 URL" }]}
								extra="Streamable HTTP 端点"
							>
								<Input placeholder="https://mcp.example.com/mcp" style={MONO_STYLE} />
							</Form.Item>
							<Form.Item
								name="headersText"
								label="请求头（JSON；值加密存储）"
								extra='如 {"Authorization":"Bearer ..."}；保存后不再回显'
							>
								<Input.TextArea rows={3} style={MONO_STYLE} placeholder='{"Authorization":"Bearer ..."}' />
							</Form.Item>
						</>
					)}

					{transport === "sse" && (
						<>
							<Form.Item
								name="url"
								label="服务地址（URL）"
								rules={[{ required: true, message: "请输入 URL" }]}
								extra="SSE 端点"
							>
								<Input placeholder="https://mcp.example.com/sse" style={MONO_STYLE} />
							</Form.Item>
							<Form.Item
								name="headersText"
								label="请求头（JSON；值加密存储）"
								extra='如 {"Authorization":"Bearer ..."}；保存后不再回显'
							>
								<Input.TextArea rows={3} style={MONO_STYLE} placeholder='{"Authorization":"Bearer ..."}' />
							</Form.Item>
						</>
					)}

					<Form.Item name="enabled" label="启用" valuePropName="checked">
						<Switch />
					</Form.Item>
				</Form>
			</Drawer>
		</Space>
	);
}
