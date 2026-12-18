// 模板管理：表格（key/name/category/skeletonKey/version/enabled/更新时间）+ 编辑/新建抽屉
// （systemPrompt、scaffoldPrompt 两个大 TextArea，等宽字体 rows 12）。
// 生效路径（架构 §9）：项目创建时绑定 template key；worker 每 turn 重读模板内容 → 下一轮生效。
import { PlusOutlined } from "@ant-design/icons";
import type { TemplateDto } from "@nexbuild/platform-shared";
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
	Space,
	Switch,
	Table,
	Tag,
	Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import type { CreateTemplateInput, UpdateTemplateInput } from "../api";
import { createTemplate, deleteTemplate, fetchTemplates, updateTemplate } from "../api";
import { formatDateTime, MONO_STYLE, useReportError } from "../shared";

interface TemplateFormValues {
	key?: string;
	name: string;
	description?: string;
	category?: string;
	skeletonKey?: string;
	enabled: boolean;
	systemPrompt: string;
	scaffoldPrompt: string;
}

type TemplateDraft = TemplateDto | "new" | null;

export default function TemplatesPage() {
	const { message } = App.useApp();
	const report = useReportError();

	const [templates, setTemplates] = useState<TemplateDto[]>([]);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [reloadKey, setReloadKey] = useState(0);
	const [draft, setDraft] = useState<TemplateDraft>(null);
	const [saving, setSaving] = useState(false);
	const [form] = Form.useForm<TemplateFormValues>();

	const reload = useCallback(() => setReloadKey((key) => key + 1), []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 仅作手动刷新触发器，不在 effect 体内读取
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		fetchTemplates()
			.then((list) => {
				if (cancelled) return;
				setTemplates(list);
				setLoadError(null);
			})
			.catch((err) => {
				if (cancelled) return;
				setTemplates([]);
				setLoadError(report(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [reloadKey, report]);

	const openDrawer = (target: TemplateDraft) => {
		form.resetFields();
		if (target != null && target !== "new") {
			form.setFieldsValue({
				key: target.key,
				name: target.name,
				description: target.description ?? undefined,
				category: target.category ?? undefined,
				skeletonKey: target.skeletonKey ?? undefined,
				enabled: target.enabled,
				systemPrompt: target.systemPrompt,
				scaffoldPrompt: target.scaffoldPrompt,
			});
		} else {
			form.setFieldsValue({ enabled: true });
		}
		setDraft(target);
	};

	const onSave = async () => {
		let values: TemplateFormValues;
		try {
			values = await form.validateFields();
		} catch {
			return;
		}
		setSaving(true);
		try {
			// 空输入 → null：创建时列为空；编辑时显式清除已保存的骨架（服务端按 !== undefined 更新）
			const skeletonKey = values.skeletonKey?.trim() ? values.skeletonKey.trim() : null;
			if (draft === "new") {
				const input: CreateTemplateInput = {
					key: (values.key ?? "").trim(),
					name: values.name.trim(),
					description: values.description?.trim() ? values.description.trim() : undefined,
					category: values.category?.trim() ? values.category.trim() : undefined,
					skeletonKey,
					enabled: values.enabled,
					systemPrompt: values.systemPrompt,
					scaffoldPrompt: values.scaffoldPrompt,
				};
				await createTemplate(input);
				message.success(`模板 ${input.key} 已创建（下一轮生成生效）`);
			} else if (draft != null) {
				const input: UpdateTemplateInput = {
					name: values.name.trim(),
					description: values.description?.trim() ? values.description.trim() : undefined,
					category: values.category?.trim() ? values.category.trim() : undefined,
					skeletonKey,
					enabled: values.enabled,
					systemPrompt: values.systemPrompt,
					scaffoldPrompt: values.scaffoldPrompt,
				};
				await updateTemplate(draft.id, input);
				message.success("模板已保存（版本号 +1，下一轮生成生效）");
			}
			setDraft(null);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setSaving(false);
		}
	};

	const onToggleEnabled = async (row: TemplateDto, enabled: boolean) => {
		try {
			await updateTemplate(row.id, { enabled });
			message.success(enabled ? "模板已启用" : "模板已停用（新建项目不可再选择）");
			reload();
		} catch (err) {
			report(err);
		}
	};

	const onDelete = async (row: TemplateDto) => {
		try {
			await deleteTemplate(row.id);
			message.success(`模板 ${row.key} 已删除`);
			reload();
		} catch (err) {
			report(err); // 409：已被项目引用的模板不可删除，请先停用
		}
	};

	const editing = draft != null && draft !== "new" ? draft : null;

	const columns: TableColumnsType<TemplateDto> = [
		{
			title: "Key",
			dataIndex: "key",
			width: 160,
			render: (value: string) => <Tag style={MONO_STYLE}>{value}</Tag>,
		},
		{ title: "名称", dataIndex: "name", width: 180 },
		{
			title: "分类",
			dataIndex: "category",
			width: 120,
			render: (value: string | null) => value ?? "—",
		},
		{
			title: "骨架",
			dataIndex: "skeletonKey",
			width: 160,
			render: (value: string | null) => (value ? <Tag style={MONO_STYLE}>{value}</Tag> : "—"),
		},
		{
			title: "版本",
			dataIndex: "version",
			width: 90,
			render: (version: number) => <Tag color="purple">v{version}</Tag>,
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
			width: 130,
			render: (_, row) => (
				<Space size={0}>
					<Button type="link" size="small" onClick={() => openDrawer(row)}>
						编辑
					</Button>
					<Popconfirm
						title={`删除模板 ${row.key}？`}
						description="删除后不可恢复；已被项目引用的模板服务端会拒绝删除，请改用停用。"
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
				message="模板内容在下一轮生成生效；项目创建时绑定 template key。"
				description="worker 每个生成轮次重读模板的 systemPrompt/scaffoldPrompt；已有项目按其绑定的 key 取最新内容，内容变更会使版本号 +1。"
			/>
			{loadError != null && (
				<Alert type="error" showIcon message="模板列表加载失败" description={loadError} closable />
			)}
			<Card
				size="small"
				title={`模板（${templates.length}）`}
				extra={
					<Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => openDrawer("new")}>
						新建模板
					</Button>
				}
			>
				<Table<TemplateDto>
					rowKey="id"
					size="middle"
					loading={loading}
					columns={columns}
					dataSource={templates}
					pagination={false}
					scroll={{ x: 1100 }}
				/>
			</Card>

			<Drawer
				title={editing ? `编辑模板 ${editing.key}（v${editing.version}）` : "新建模板"}
				width={760}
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
					<Form.Item
						name="key"
						label="Template Key"
						rules={[
							{ required: true, message: "请输入模板 key" },
							{ pattern: /^[a-z0-9-]+$/, message: "仅限小写字母、数字与连字符" },
							{ max: 64, message: "最长 64 个字符" },
						]}
						extra={editing ? "key 在项目创建时绑定，创建后不可修改" : "唯一标识，如 web-app；创建后不可修改"}
					>
						<Input placeholder="web-app" style={MONO_STYLE} disabled={editing != null} />
					</Form.Item>
					<Row gutter={16}>
						<Col span={12}>
							<Form.Item
								name="name"
								label="名称"
								rules={[
									{ required: true, message: "请输入名称" },
									{ max: 64, message: "最长 64 个字符" },
								]}
							>
								<Input placeholder="如：Web 应用" />
							</Form.Item>
						</Col>
						<Col span={12}>
							<Form.Item name="category" label="分类" rules={[{ max: 64, message: "最长 64 个字符" }]}>
								<Input placeholder="如：通用 / 全栈（可选）" />
							</Form.Item>
						</Col>
					</Row>
					<Form.Item
						name="skeletonKey"
						label="骨架（skeletonKey）"
						rules={[
							{ pattern: /^[a-z0-9-]+$/, message: "仅限小写字母、数字与连字符" },
							{ max: 64, message: "最长 64 个字符" },
						]}
						extra={
							<Typography.Text type="secondary">
								{
									"填写后，新项目工作区为空时会先播种对应的确定性骨架（packages/platform-worker/skeletons/{key}/），引擎在骨架上写业务"
								}
							</Typography.Text>
						}
					>
						<Input placeholder="留空 = 引擎从零生成；内置：react-node-sqlite" style={MONO_STYLE} />
					</Form.Item>
					<Form.Item name="description" label="描述" rules={[{ max: 2000, message: "最长 2000 个字符" }]}>
						<Input.TextArea rows={2} placeholder="模板用途说明（展示给用户选择）" />
					</Form.Item>
					<Form.Item name="enabled" label="启用" valuePropName="checked">
						<Switch />
					</Form.Item>
					<Form.Item
						name="systemPrompt"
						label="系统提示词（systemPrompt）"
						rules={[{ required: true, message: "请输入系统提示词" }]}
						extra={
							<Typography.Text type="secondary">作为生成引擎的系统提示词，每轮生成开始时重读</Typography.Text>
						}
					>
						<Input.TextArea rows={12} style={MONO_STYLE} placeholder="你是 NexBuild 平台的应用生成助手……" />
					</Form.Item>
					<Form.Item
						name="scaffoldPrompt"
						label="脚手架提示词（scaffoldPrompt）"
						rules={[{ required: true, message: "请输入脚手架提示词" }]}
						extra={
							<Typography.Text type="secondary">
								首轮生成时拼接在用户需求之前，描述工程结构与约束
							</Typography.Text>
						}
					>
						<Input.TextArea
							rows={12}
							style={MONO_STYLE}
							placeholder="工作区为 Vite + React + TypeScript 项目根……"
						/>
					</Form.Item>
				</Form>
			</Drawer>
		</Space>
	);
}
