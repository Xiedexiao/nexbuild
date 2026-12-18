// 模型与供应商：上半供应商表格（编辑/测试连通/删除/启用开关 + 新增抽屉），
// 下半模型表格（编辑/测试/删除/启用开关/设为默认 + 新增抽屉）。
// 生效路径（架构 §9）：worker 每 turn 物化 models.json/auth.json → 下一轮生成即生效。
import { PlusOutlined } from "@ant-design/icons";
import type { ProviderDto } from "@nexbuild/platform-shared";
import { PROVIDER_APIS } from "@nexbuild/platform-shared";
import type { TableColumnsType } from "antd";
import {
	Alert,
	App,
	Button,
	Card,
	Collapse,
	Drawer,
	Form,
	Input,
	InputNumber,
	Modal,
	Popconfirm,
	Radio,
	Select,
	Space,
	Switch,
	Table,
	Tag,
	Tooltip,
	Typography,
} from "antd";
import { useCallback, useEffect, useState } from "react";
import type { AdminModelDto, CreateModelInput, CreateProviderInput, UpdateProviderInput } from "../api";
import {
	applyModelProfile,
	cleanupAutoProviders,
	createModel,
	createProvider,
	deleteModel,
	deleteProvider,
	fetchModels,
	fetchProviders,
	mergeDesktopProviders,
	setDefaultModel,
	testModel,
	testProvider,
	updateModel,
	updateProvider,
} from "../api";
import { formatNumber, MONO_STYLE, useReportError } from "../shared";

// 下拉按用户习惯显示短协议名（chat / responses / messages…），提交值仍为冻结枚举。
const API_LABELS: Record<string, string> = {
	"openai-completions": "chat（OpenAI 兼容 /chat/completions）",
	"openai-responses": "responses（OpenAI /responses，gpt-5/o 系列）",
	"anthropic-messages": "messages（Anthropic /v1/messages；baseUrl 结尾的 /v1 会自动去除）",
	"google-generative-ai": "generateContent（Gemini，baseUrl 含 /v1beta）",
	"mistral-conversations": "chat（Mistral /chat/completions）",
};
// 表格 Tag 用的极简名；悬停显示完整说明与原始枚举值。
const API_SHORT: Record<string, string> = {
	"openai-completions": "chat",
	"openai-responses": "responses",
	"anthropic-messages": "messages",
	"google-generative-ai": "generateContent",
	"mistral-conversations": "chat·mistral",
};
const API_OPTIONS = PROVIDER_APIS.map((value) => ({
	value,
	label: API_LABELS[value] ?? value,
}));

interface ProviderFormValues {
	name: string;
	api: (typeof PROVIDER_APIS)[number];
	baseUrl: string;
	apiKey?: string;
	enabled: boolean;
}

interface ModelFormValues {
	providerId: string;
	modelId: string;
	displayName: string;
	contextWindow: number;
	/** 最大输出 token（写入 params.maxTokens；留空则由 worker 回退到 8192） */
	maxTokens?: number | null;
	/** JSON 对象文本（可选）；表单项校验保证为合法 JSON 对象或空。 */
	params?: string;
	enabled: boolean;
	isDefault: boolean;
	/** 思考档位（写入 params.thinking 或 params.thinkingLevel；"default" 表示都不写） */
	thinking: string;
	/** 最大思考 token（params.thinkingBudget）；留空清除。 */
	thinkingBudget?: number | null;
	/** 是否支持视觉（params.supportsVision）。 */
	supportsVision?: boolean;
}

/** 与 worker 的 THINKING_LEVELS（pi --thinking）一致；独立于 on/off 开关的细粒度档位。 */
const THINKING_LEVELS = ["minimal", "low", "medium", "high", "xhigh", "max"] as const;

/** 表单思考档位 → params 键：default 都不写；on/off 写 params.thinking；精细档写 params.thinkingLevel。 */
function mergeThinking(params: Record<string, unknown>, thinking: string): Record<string, unknown> {
	const out = { ...params };
	delete out.thinking;
	delete out.thinkingLevel;
	if (thinking === "on" || thinking === "off") out.thinking = thinking;
	else if (thinking !== "default") out.thinkingLevel = thinking;
	return out;
}

/** 表单最大输出 token → params.maxTokens：独立表单项优先于 JSON 里的同名键；留空则删除该键。 */
function mergeMaxTokens(
	params: Record<string, unknown>,
	maxTokens: number | null | undefined,
): Record<string, unknown> {
	const out = { ...params };
	delete out.maxTokens;
	if (typeof maxTokens === "number" && maxTokens > 0) out.maxTokens = Math.floor(maxTokens);
	return out;
}

/** 已存 params → 表单最大输出 token。 */
function maxTokensOf(params: Record<string, unknown> | undefined): number | undefined {
	const value = params?.maxTokens;
	return typeof value === "number" && Number.isFinite(value) && value > 0 ? value : undefined;
}

/** params JSON 文本框不展示由独立表单项管理的键，避免两处值冲突。 */
function paramsText(params: Record<string, unknown> | undefined): string {
	if (!params) return "";
	const rest = { ...params };
	delete rest.maxTokens;
	delete rest.thinking;
	delete rest.thinkingLevel;
	delete rest.thinkingBudget;
	delete rest.supportsVision;
	return Object.keys(rest).length > 0 ? JSON.stringify(rest, null, 2) : "";
}

/** 合并独立能力表单项（输出/思考/思考预算/视觉）进 params。 */
function mergeCapabilities(
	params: Record<string, unknown>,
	values: { maxTokens?: number | null; thinking?: string; thinkingBudget?: number | null; supportsVision?: boolean },
): Record<string, unknown> {
	let out = mergeMaxTokens(params, values.maxTokens ?? null);
	out = mergeThinking(out, values.thinking ?? "default");
	if (values.thinkingBudget == null) delete out.thinkingBudget;
	else out.thinkingBudget = Math.floor(values.thinkingBudget);
	if (values.supportsVision !== undefined) out.supportsVision = values.supportsVision;
	return out;
}

/** 表单校验器已保证 text 为合法 JSON 对象或空；空 → {}（createModelRequest 的默认值）。 */
function parseModelParams(text: string | undefined): Record<string, unknown> {
	const trimmed = text?.trim();
	if (!trimmed) return {};
	return JSON.parse(trimmed) as Record<string, unknown>;
}

/** 已存 params → 表单档位：thinkingLevel 优先，其次 thinking on/off，否则 default。 */
function thinkingLevelOf(params: Record<string, unknown> | undefined): string {
	const level = params?.thinkingLevel;
	if (typeof level === "string" && (THINKING_LEVELS as readonly string[]).includes(level)) return level;
	if (params?.thinking === "on" || params?.thinking === "off") return params.thinking;
	return "default";
}

/** params 表单项校验：允许留空；非空必须是可解析的 JSON 对象（非数组/标量）。 */
function validateParamsJson(_rule: unknown, value: string | undefined): Promise<void> {
	const trimmed = value?.trim();
	if (!trimmed) return Promise.resolve();
	let parsed: unknown;
	try {
		parsed = JSON.parse(trimmed);
	} catch {
		return Promise.reject(new Error("不是合法的 JSON"));
	}
	if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
		return Promise.reject(new Error('必须是 JSON 对象，如 {"temperature": 0.7}'));
	}
	return Promise.resolve();
}

type ProviderDraft = ProviderDto | "new" | null;
type ModelDraft = AdminModelDto | "new" | null;

export default function ModelsPage() {
	const { message } = App.useApp();
	const report = useReportError();

	const [providers, setProviders] = useState<ProviderDto[]>([]);
	const [models, setModels] = useState<AdminModelDto[]>([]);
	const [loading, setLoading] = useState(false);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [reloadKey, setReloadKey] = useState(0);
	const [testingKey, setTestingKey] = useState<string | null>(null);
	const [saving, setSaving] = useState(false);

	const [providerDraft, setProviderDraft] = useState<ProviderDraft>(null);
	const [providerForm] = Form.useForm<ProviderFormValues>();
	const [modelDraft, setModelDraft] = useState<ModelDraft>(null);
	const [modelForm] = Form.useForm<ModelFormValues>();

	const reload = useCallback(() => setReloadKey((key) => key + 1), []);

	// biome-ignore lint/correctness/useExhaustiveDependencies: reloadKey 仅作手动刷新触发器，不在 effect 体内读取
	useEffect(() => {
		let cancelled = false;
		setLoading(true);
		Promise.all([fetchProviders(), fetchModels()])
			.then(([providerList, modelList]) => {
				if (cancelled) return;
				setProviders(providerList);
				setModels(modelList);
				setLoadError(null);
			})
			.catch((err) => {
				if (cancelled) return;
				setProviders([]);
				setModels([]);
				setLoadError(report(err));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [reloadKey, report]);

	// ---------- provider actions ----------

	const openProviderDrawer = (draft: ProviderDraft) => {
		providerForm.resetFields();
		if (draft != null && draft !== "new") {
			providerForm.setFieldsValue({
				name: draft.name,
				api: API_OPTIONS.some((option) => option.value === draft.api)
					? (draft.api as (typeof PROVIDER_APIS)[number])
					: "openai-completions",
				baseUrl: draft.baseUrl,
				apiKey: undefined,
				enabled: draft.enabled,
			});
		} else {
			providerForm.setFieldsValue({ api: "openai-completions", enabled: true });
		}
		setProviderDraft(draft);
	};

	const onProviderSave = async () => {
		let values: ProviderFormValues;
		try {
			values = await providerForm.validateFields();
		} catch {
			return;
		}
		setSaving(true);
		try {
			if (providerDraft === "new") {
				const input: CreateProviderInput = {
					name: values.name.trim(),
					api: values.api,
					baseUrl: values.baseUrl.trim(),
					apiKey: values.apiKey ? values.apiKey : undefined,
					enabled: values.enabled,
				};
				await createProvider(input);
				message.success("供应商已创建（下一轮生成生效）");
			} else if (providerDraft != null) {
				const input: UpdateProviderInput = {
					name: values.name.trim(),
					api: values.api,
					baseUrl: values.baseUrl.trim(),
					enabled: values.enabled,
				};
				// Blank apiKey means "keep unchanged" — the server never returns plaintext keys.
				if (values.apiKey) input.apiKey = values.apiKey;
				await updateProvider(providerDraft.id, input);
				message.success("供应商已更新（下一轮生成生效）");
			}
			setProviderDraft(null);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setSaving(false);
		}
	};

	const onProviderToggle = async (row: ProviderDto, enabled: boolean) => {
		try {
			await updateProvider(row.id, { enabled });
			message.success(enabled ? "供应商已启用" : "供应商已停用");
			reload();
		} catch (err) {
			report(err);
		}
	};

	const onProviderDelete = async (row: ProviderDto) => {
		try {
			await deleteProvider(row.id);
			message.success(`供应商 ${row.name} 已删除`);
			reload();
		} catch (err) {
			report(err); // 409: models still reference this provider
		}
	};

	// ---------- 网关收敛：合并桌面模型 / 清理空桌面供应商 ----------
	const [mergeOpen, setMergeOpen] = useState(false);
	const [mergeTarget, setMergeTarget] = useState<string | undefined>(undefined);
	const [merging, setMerging] = useState(false);
	const [cleaning, setCleaning] = useState(false);

	const onMergeDesktop = async () => {
		if (mergeTarget === undefined) {
			message.warning("请选择目标共享供应商");
			return;
		}
		setMerging(true);
		try {
			const result = await mergeDesktopProviders(mergeTarget);
			message.success(`已合并到 ${result.target}：迁移 ${result.moved} 个模型、去重 ${result.deduped} 个`);
			setMergeOpen(false);
			setMergeTarget(undefined);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setMerging(false);
		}
	};

	const onCleanupAuto = async () => {
		setCleaning(true);
		try {
			const result = await cleanupAutoProviders();
			message.success(
				result.deleted.length > 0 ? `已清理 ${result.deleted.length} 个空桌面供应商` : "没有可清理的空桌面供应商",
			);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setCleaning(false);
		}
	};

	// ---------- 模型能力批量配置（按 modelId 一次应用到所有副本） ----------
	const [selectedModelKeys, setSelectedModelKeys] = useState<string[]>([]);
	const [profileOpen, setProfileOpen] = useState(false);
	const [profileSyncAll, setProfileSyncAll] = useState(true);
	const [profileSaving, setProfileSaving] = useState(false);
	const [profileTargets, setProfileTargets] = useState<string[]>([]);
	const [profileForm] = Form.useForm();

	const selectedModels = models.filter((m) => selectedModelKeys.includes(m.id));
	const profileModels = models.filter((m) => profileTargets.includes(m.modelId));

	/** 打开“一次配置”弹窗：目标为若干 modelId（单行配置传一个，批量传多个）。 */
	const openProfileFor = (modelIds: string[]) => {
		const first = models.find((m) => m.modelId === modelIds[0]);
		const params = (first?.params ?? {}) as Record<string, unknown>;
		const thinking =
			params.thinking === "on" || params.thinking === "off"
				? (params.thinking as string)
				: typeof params.thinkingLevel === "string"
					? params.thinkingLevel
					: "default";
		profileForm.setFieldsValue({
			contextWindow: first?.contextWindow,
			maxTokens: maxTokensOf(params),
			thinking,
			thinkingBudget: typeof params.thinkingBudget === "number" ? params.thinkingBudget : undefined,
			supportsVision: params.supportsVision !== false,
		});
		setProfileTargets(modelIds);
		setProfileSyncAll(true);
		setProfileOpen(true);
	};

	const onProfileSave = async () => {
		const values = await profileForm.validateFields();
		setProfileSaving(true);
		try {
			if (profileSyncAll) {
				let updated = 0;
				for (const modelId of profileTargets) {
					const r = await applyModelProfile({
						modelId,
						contextWindow: values.contextWindow,
						maxTokens: values.maxTokens ?? null,
						thinking: values.thinking,
						thinkingBudget: values.thinkingBudget ?? null,
						supportsVision: values.supportsVision,
					});
					updated += r.updated;
				}
				message.success(`已按模型 ID 应用配置：${profileTargets.length} 个模型、共 ${updated} 个副本`);
			} else {
				for (const row of profileModels) {
					let params: Record<string, unknown> = { ...((row.params ?? {}) as Record<string, unknown>) };
					params = mergeMaxTokens(params, values.maxTokens ?? null);
					params = mergeThinking(params, values.thinking);
					if (values.thinkingBudget == null) delete params.thinkingBudget;
					else params.thinkingBudget = values.thinkingBudget;
					params.supportsVision = values.supportsVision;
					await updateModel(row.id, { contextWindow: values.contextWindow, params });
				}
				message.success(`已更新 ${profileModels.length} 个选中模型`);
			}
			setProfileOpen(false);
			setSelectedModelKeys([]);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setProfileSaving(false);
		}
	};

	const onProviderTest = async (row: ProviderDto) => {
		setTestingKey(`provider:${row.id}`);
		try {
			const result = await testProvider(row.id);
			if (result.ok) message.success(`连通正常${result.message ? `：${result.message}` : ""}`);
			else message.error(`连通失败：${result.message ?? "未知错误"}`);
		} catch (err) {
			report(err);
		} finally {
			setTestingKey(null);
		}
	};

	// ---------- model actions ----------

	const openModelDrawer = (draft: ModelDraft) => {
		modelForm.resetFields();
		if (draft != null && draft !== "new") {
			modelForm.setFieldsValue({
				providerId: draft.providerId,
				modelId: draft.modelId,
				displayName: draft.displayName,
				contextWindow: draft.contextWindow,
				maxTokens: maxTokensOf(draft.params),
				params: paramsText(draft.params),
				thinking: thinkingLevelOf(draft.params),
				thinkingBudget: typeof draft.params?.thinkingBudget === "number" ? draft.params.thinkingBudget : undefined,
				supportsVision: draft.params?.supportsVision !== false,
				enabled: draft.enabled,
				isDefault: draft.isDefault,
			});
		} else {
			modelForm.setFieldsValue({
				...(providers.length === 1 ? { providerId: providers[0].id } : {}),
				contextWindow: 128000,
				maxTokens: 16384,
				params: "",
				thinking: "default",
				thinkingBudget: undefined,
				supportsVision: true,
				enabled: true,
				isDefault: false,
			});
		}
		setModelDraft(draft);
	};

	const onModelSave = async () => {
		let values: ModelFormValues;
		try {
			values = await modelForm.validateFields();
		} catch {
			return;
		}
		setSaving(true);
		try {
			if (modelDraft === "new") {
				const input: CreateModelInput = {
					providerId: values.providerId,
					modelId: values.modelId.trim(),
					displayName: values.displayName.trim(),
					contextWindow: values.contextWindow,
					params: mergeCapabilities(parseModelParams(values.params), values),
					enabled: values.enabled,
					isDefault: values.isDefault,
				};
				await createModel(input);
				// 新建即落档案：后续同 modelId 副本/新用户自动继承。
				await applyModelProfile({
					modelId: input.modelId,
					contextWindow: values.contextWindow,
					maxTokens: values.maxTokens ?? null,
					thinking: values.thinking ?? "default",
					thinkingBudget: values.thinkingBudget ?? null,
					supportsVision: values.supportsVision ?? true,
				});
				message.success("模型已创建（下一轮生成生效）");
			} else if (modelDraft != null) {
				// 行级字段（名称/启用/默认/高级 params）只改本行；能力字段按 modelId 应用到所有副本+落档案。
				await updateModel(modelDraft.id, {
					modelId: values.modelId.trim(),
					displayName: values.displayName.trim(),
					contextWindow: values.contextWindow,
					params: mergeCapabilities(parseModelParams(values.params), values),
					enabled: values.enabled,
					isDefault: values.isDefault,
				});
				await applyModelProfile({
					modelId: values.modelId.trim(),
					contextWindow: values.contextWindow,
					maxTokens: values.maxTokens ?? null,
					thinking: values.thinking ?? "default",
					thinkingBudget: values.thinkingBudget ?? null,
					supportsVision: values.supportsVision ?? true,
				});
				message.success("模型已更新：能力配置已同步到所有同模型 ID 副本（下一轮生成生效）");
			}
			setModelDraft(null);
			reload();
		} catch (err) {
			report(err);
		} finally {
			setSaving(false);
		}
	};

	const onModelToggle = async (row: AdminModelDto, enabled: boolean) => {
		try {
			await updateModel(row.id, { enabled });
			message.success(enabled ? "模型已启用" : "模型已停用");
			reload();
		} catch (err) {
			report(err);
		}
	};

	const onModelDelete = async (row: AdminModelDto) => {
		try {
			await deleteModel(row.id);
			message.success(`模型 ${row.displayName} 已删除`);
			reload();
		} catch (err) {
			report(err);
		}
	};

	const onModelTest = async (row: AdminModelDto) => {
		setTestingKey(`model:${row.id}`);
		try {
			const result = await testModel(row.id);
			if (result.ok) message.success(`连通正常${result.message ? `：${result.message}` : ""}`);
			else message.error(`连通失败：${result.message ?? "未知错误"}`);
		} catch (err) {
			report(err);
		} finally {
			setTestingKey(null);
		}
	};

	const onSetDefault = async (row: AdminModelDto) => {
		try {
			await setDefaultModel(row.id);
			message.success(`默认模型已切换为 ${row.displayName}（用于新会话）`);
			reload();
		} catch (err) {
			report(err);
		}
	};

	// ---------- tables ----------

	// 网关模式下“供应商=连接、桌面按人供应商=凭证作用域”：把桌面自动同步的按人供应商
	// 折叠到独立分组，主表只留共享/手动/网关自动供应商，避免“每人一个供应商”的视觉混乱。
	const isDesktopProvider = (p: ProviderDto): boolean => p.name.startsWith("desktop:");
	const desktopProviders = providers.filter(isDesktopProvider);
	const coreProviders = providers.filter((p) => !isDesktopProvider(p));
	const desktopGatewayUrl = desktopProviders[0]?.baseUrl ?? "";

	const providerColumns: TableColumnsType<ProviderDto> = [
		{ title: "名称", dataIndex: "name", width: 160 },
		{
			title: "来源",
			dataIndex: "name",
			width: 110,
			render: (name: string) =>
				name.startsWith("desktop:") ? (
					<Tag>桌面·按人</Tag>
				) : name === "newapi-auto" ? (
					<Tag color="cyan">网关·自动</Tag>
				) : (
					<Tag color="green">手动/共享</Tag>
				),
		},
		{
			title: "API 类型",
			dataIndex: "api",
			width: 200,
			render: (value: string) => (
				<Tooltip title={`${API_LABELS[value] ?? value}｜枚举值：${value}`}>
					<Tag color="geekblue">{API_SHORT[value] ?? value}</Tag>
				</Tooltip>
			),
		},
		{
			title: "Base URL",
			dataIndex: "baseUrl",
			ellipsis: true,
			render: (value: string) => (
				<Typography.Text style={MONO_STYLE} copyable={{ text: value }}>
					{value}
				</Typography.Text>
			),
		},
		{
			title: "API Key",
			dataIndex: "apiKeyMasked",
			width: 140,
			render: (mask: string | null, row) =>
				mask ? (
					<Typography.Text style={MONO_STYLE}>{mask}</Typography.Text>
				) : row.hasApiKey ? (
					<Tag>已配置</Tag>
				) : (
					<Typography.Text type="secondary">未配置</Typography.Text>
				),
		},
		{
			title: "启用",
			dataIndex: "enabled",
			width: 80,
			render: (enabled: boolean, row) => (
				<Switch size="small" checked={enabled} onChange={(checked) => void onProviderToggle(row, checked)} />
			),
		},
		{
			title: "操作",
			key: "actions",
			width: 200,
			render: (_, row) => (
				<Space size={0}>
					<Button type="link" size="small" onClick={() => openProviderDrawer(row)}>
						编辑
					</Button>
					<Button
						type="link"
						size="small"
						loading={testingKey === `provider:${row.id}`}
						onClick={() => void onProviderTest(row)}
					>
						测试连通
					</Button>
					<Popconfirm
						title={`删除供应商 ${row.name}？`}
						description="若仍有模型引用该供应商，将被拒绝（409）。"
						okText="删除"
						cancelText="取消"
						okButtonProps={{ danger: true }}
						onConfirm={() => void onProviderDelete(row)}
					>
						<Button type="link" size="small" danger>
							删除
						</Button>
					</Popconfirm>
				</Space>
			),
		},
	];

	const providerNameById = new Map(providers.map((provider) => [provider.id, provider.name]));

	const modelColumns: TableColumnsType<AdminModelDto> = [
		{ title: "显示名", dataIndex: "displayName", width: 200 },
		{
			title: "供应商",
			dataIndex: "providerName",
			width: 140,
			render: (value: string, row) => value ?? providerNameById.get(row.providerId) ?? "—",
		},
		{
			title: "模型 ID",
			dataIndex: "modelId",
			ellipsis: true,
			render: (value: string) => <Typography.Text style={MONO_STYLE}>{value}</Typography.Text>,
		},
		{
			title: "上下文窗口",
			dataIndex: "contextWindow",
			width: 120,
			align: "right",
			render: (value: number) => formatNumber(value),
		},
		{
			title: "最大输出",
			key: "maxTokens",
			width: 110,
			align: "right",
			render: (_value: unknown, row) => {
				const maxTokens = maxTokensOf(row.params);
				return maxTokens !== undefined ? (
					formatNumber(maxTokens)
				) : (
					<Typography.Text type="secondary">8,192（默认）</Typography.Text>
				);
			},
		},
		{
			title: "启用",
			dataIndex: "enabled",
			width: 80,
			render: (enabled: boolean, row) => (
				<Switch size="small" checked={enabled} onChange={(checked) => void onModelToggle(row, checked)} />
			),
		},
		{
			title: "默认",
			dataIndex: "isDefault",
			width: 110,
			render: (isDefault: boolean, row) => (
				<Space size={6}>
					<Radio
						checked={isDefault}
						disabled={isDefault}
						onChange={() => void onSetDefault(row)}
						aria-label={`设 ${row.displayName} 为默认模型`}
					/>
					{isDefault ? <Tag color="blue">默认</Tag> : null}
				</Space>
			),
		},
		{
			title: "操作",
			key: "actions",
			width: 210,
			render: (_, row) => (
				<Space size={0}>
					<Button type="link" size="small" onClick={() => openProfileFor([row.modelId])}>
						配置
					</Button>
					<Button type="link" size="small" onClick={() => openModelDrawer(row)}>
						编辑
					</Button>
					<Button
						type="link"
						size="small"
						loading={testingKey === `model:${row.id}`}
						onClick={() => void onModelTest(row)}
					>
						测试
					</Button>
					<Popconfirm
						title={`删除模型 ${row.displayName}？`}
						okText="删除"
						cancelText="取消"
						okButtonProps={{ danger: true }}
						onConfirm={() => void onModelDelete(row)}
					>
						<Button type="link" size="small" danger>
							删除
						</Button>
					</Popconfirm>
				</Space>
			),
		},
	];

	const editingProvider = providerDraft != null && providerDraft !== "new" ? providerDraft : null;

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Alert
				type="info"
				showIcon
				message="模型配置在下一次生成轮次生效；默认模型用于新会话。"
				description="网关模式下供应商代表一条连接（Base URL + 协议），上下文/最大输出/思考等参数由平台按模型托管；桌面端按工号自动同步的供应商只是凭证作用域（已折叠到下方分组），网页端默认模型请挂在共享/手动供应商下。API Key 加密存储仅显示掩码；连通性测试会发起一次真实最小请求。"
			/>
			{loadError != null && (
				<Alert type="error" showIcon message="模型/供应商加载失败" description={loadError} closable />
			)}

			<Card
				size="small"
				title="供应商"
				extra={
					<Space size={8}>
						{desktopProviders.length > 0 && (
							<>
								<Button size="small" onClick={() => setMergeOpen(true)}>
									合并桌面模型到共享网关
								</Button>
								<Popconfirm
									title="清理空的桌面按人供应商？"
									description="仅删除已无模型的 desktop:* 供应商（合并/收敛后的凭证壳或失效残留）；仍挂模型的不动。"
									okText="清理"
									cancelText="取消"
									onConfirm={() => void onCleanupAuto()}
								>
									<Button size="small" loading={cleaning}>
										清理空桌面供应商
									</Button>
								</Popconfirm>
							</>
						)}
						<Button type="primary" size="small" icon={<PlusOutlined />} onClick={() => openProviderDrawer("new")}>
							新增供应商
						</Button>
					</Space>
				}
			>
				<Table<ProviderDto>
					rowKey="id"
					size="middle"
					loading={loading}
					columns={providerColumns}
					dataSource={coreProviders}
					pagination={false}
					scroll={{ x: 1000 }}
				/>
			</Card>

			{desktopProviders.length > 0 && (
				<Collapse
					size="small"
					items={[
						{
							key: "desktop",
							label: `桌面端按人同步（自动创建 · ${desktopProviders.length} 个凭证作用域${desktopGatewayUrl ? ` · ${desktopGatewayUrl}` : ""}）`,
							children: (
								<Space direction="vertical" size={12} style={{ width: "100%" }}>
									<Alert
										type="info"
										showIcon
										message="这些是桌面端按工号自动同步的凭证作用域，指向同一个模型网关，并非独立网关；可编辑/测试/删除，删除后桌面端下次同步会重建。"
									/>
									<Table<ProviderDto>
										rowKey="id"
										size="small"
										loading={loading}
										columns={providerColumns}
										dataSource={desktopProviders}
										pagination={false}
										scroll={{ x: 1000 }}
									/>
								</Space>
							),
						},
					]}
				/>
			)}

			<Card
				size="small"
				title="模型"
				extra={
					<Space size={8}>
						<Button
							size="small"
							disabled={selectedModelKeys.length === 0}
							onClick={() => openProfileFor([...new Set(selectedModels.map((m) => m.modelId))])}
						>
							批量配置能力{selectedModelKeys.length > 0 ? `（${selectedModelKeys.length}）` : ""}
						</Button>
						<Tooltip title={providers.length === 0 ? "请先创建供应商" : undefined}>
							<Button
								type="primary"
								size="small"
								icon={<PlusOutlined />}
								disabled={providers.length === 0}
								onClick={() => openModelDrawer("new")}
							>
								新增模型
							</Button>
						</Tooltip>
					</Space>
				}
			>
				<Table<AdminModelDto>
					rowKey="id"
					size="middle"
					loading={loading}
					columns={modelColumns}
					dataSource={models}
					pagination={false}
					scroll={{ x: 1080 }}
					rowSelection={{
						selectedRowKeys: selectedModelKeys,
						onChange: (keys) => setSelectedModelKeys(keys as string[]),
					}}
				/>
				<Typography.Text type="secondary" style={{ display: "block", marginTop: 8 }}>
					点任意行的“配置”即按模型 ID
					一次配置所有副本并保存为默认档案（新用户/新副本自动继承）；勾选多行再点“批量配置能力”可一次配置多个模型。“编辑”仅改本行名称/启用/默认/高级参数。
				</Typography.Text>
			</Card>

			<Drawer
				title={editingProvider ? `编辑供应商 ${editingProvider.name}` : "新增供应商"}
				width={520}
				open={providerDraft != null}
				onClose={() => setProviderDraft(null)}
				forceRender
				extra={
					<Space>
						<Button onClick={() => setProviderDraft(null)}>取消</Button>
						<Button type="primary" loading={saving} onClick={() => void onProviderSave()}>
							保存
						</Button>
					</Space>
				}
			>
				<Form form={providerForm} layout="vertical">
					<Form.Item
						name="name"
						label="名称"
						rules={[
							{ required: true, message: "请输入供应商名称" },
							{ max: 64, message: "最长 64 个字符" },
						]}
					>
						<Input placeholder="如：OpenAI / Anthropic / 自建网关" />
					</Form.Item>
					<Form.Item name="api" label="API 类型" rules={[{ required: true, message: "请选择 API 类型" }]}>
						<Select options={API_OPTIONS} />
					</Form.Item>
					<Form.Item
						name="baseUrl"
						label="Base URL"
						rules={[
							{ required: true, message: "请输入 Base URL" },
							{ type: "url", message: "请输入合法的 URL" },
						]}
						extra="OpenAI 兼容服务通常以 /v1 结尾，如 https://api.openai.com/v1"
					>
						<Input placeholder="https://api.example.com/v1" style={MONO_STYLE} />
					</Form.Item>
					<Form.Item
						name="apiKey"
						label="API Key"
						rules={[{ max: 512, message: "最长 512 个字符" }]}
						extra={
							editingProvider
								? `当前 ${editingProvider.apiKeyMasked ?? "未配置"}；留空表示保持不变。加密存储，仅回显掩码。`
								: "加密存储，仅回显掩码；留空表示该供应商无需密钥。"
						}
					>
						<Input.Password
							placeholder={editingProvider ? "留空保持不变" : "sk-..."}
							autoComplete="new-password"
						/>
					</Form.Item>
					<Form.Item name="enabled" label="启用" valuePropName="checked" extra="停用后该供应商下的模型不可用">
						<Switch />
					</Form.Item>
				</Form>
			</Drawer>

			<Drawer
				title={modelDraft != null && modelDraft !== "new" ? `编辑模型 ${modelDraft.displayName}` : "新增模型"}
				width={520}
				open={modelDraft != null}
				onClose={() => setModelDraft(null)}
				forceRender
				extra={
					<Space>
						<Button onClick={() => setModelDraft(null)}>取消</Button>
						<Button type="primary" loading={saving} onClick={() => void onModelSave()}>
							保存
						</Button>
					</Space>
				}
			>
				<Form form={modelForm} layout="vertical">
					<Form.Item name="providerId" label="供应商" rules={[{ required: true, message: "请选择供应商" }]}>
						<Select
							placeholder="选择供应商"
							disabled={modelDraft != null && modelDraft !== "new"}
							options={providers.map((provider) => ({
								value: provider.id,
								label: `${provider.name}（${provider.api}）`,
							}))}
						/>
					</Form.Item>
					<Form.Item
						name="modelId"
						label="模型 ID"
						rules={[
							{ required: true, message: "请输入模型 ID" },
							{ max: 128, message: "最长 128 个字符" },
						]}
						extra="供应商侧的真实模型标识，同一供应商下不可重复"
					>
						<Input placeholder="如：gpt-4o / claude-sonnet-4-5" style={MONO_STYLE} />
					</Form.Item>
					<Form.Item
						name="displayName"
						label="显示名"
						rules={[
							{ required: true, message: "请输入显示名" },
							{ max: 128, message: "最长 128 个字符" },
						]}
					>
						<Input placeholder="展示给用户选择的名称" />
					</Form.Item>
					<Form.Item
						name="contextWindow"
						label="上下文窗口"
						rules={[{ required: true, message: "请输入上下文窗口" }]}
					>
						<InputNumber min={1024} max={10_000_000} step={1024} style={{ width: 200 }} />
					</Form.Item>
					<Form.Item
						name="maxTokens"
						label="最大输出 token"
						extra="单次回复的输出上限（写入 params.maxTokens）。留空时默认 8192，生成整套应用通常不够，建议 16384–32768；不要超过模型/服务端允许的上限。保存后下一轮生效。"
					>
						<InputNumber
							min={256}
							max={1_000_000}
							step={1024}
							placeholder="8192（默认）"
							style={{ width: 200 }}
						/>
					</Form.Item>
					<Form.Item
						name="thinking"
						label="思考档位"
						extra="精细档经引擎 --thinking 传递，由 pi 映射到各协议（Anthropic thinking budget、OpenAI reasoning_effort 等；模型/协议不支持时被忽略）；强制开/关写入 params.thinking（vLLM/SGLang 的 enable_thinking）。保存后下一轮生效。"
					>
						<Select
							options={[
								{ value: "default", label: "跟随模型默认" },
								{ value: "off", label: "强制关闭（更快，推荐指令跟随类模型）" },
								{ value: "on", label: "强制开启（模型默认思考档）" },
								...THINKING_LEVELS.map((level) => ({
									value: level,
									label: `精细档：${level}`,
								})),
							]}
						/>
					</Form.Item>
					<Form.Item
						name="thinkingBudget"
						label="最大思考 token"
						extra="封顶推理占用、给正文留配额（thinking_budget / thinking_token_budget 透传，OpenAI 兼容网关生效）；留空不限。保存后按模型 ID 同步所有副本。"
					>
						<InputNumber min={0} max={1_000_000} step={1024} style={{ width: 200 }} placeholder="不限" />
					</Form.Item>
					<Form.Item
						name="supportsVision"
						label="支持视觉（图片输入）"
						valuePropName="checked"
						extra="关闭后引擎丢弃 prompt 图片（models.json input 降为 text）。保存后按模型 ID 同步所有副本。"
					>
						<Switch />
					</Form.Item>
					<Form.Item
						name="params"
						label="模型参数（params，可选）"
						rules={[{ validator: validateParamsJson }]}
						extra='JSON 对象，物化进引擎参数，如 {"temperature": 0.7}；留空为 {}。保存后下一轮生成生效。'
					>
						<Input.TextArea rows={6} style={MONO_STYLE} placeholder='{"temperature": 0.7}' />
					</Form.Item>
					<Form.Item name="enabled" label="启用" valuePropName="checked">
						<Switch />
					</Form.Item>
					<Form.Item
						name="isDefault"
						label="设为默认模型"
						valuePropName="checked"
						extra="默认模型用于新会话；服务端会自动清除其他模型的默认标记（下一轮生成生效）"
					>
						<Switch />
					</Form.Item>
				</Form>
			</Drawer>

			<Modal
				title="合并桌面模型到共享网关"
				open={mergeOpen}
				onCancel={() => setMergeOpen(false)}
				onOk={() => void onMergeDesktop()}
				confirmLoading={merging}
				okText="合并"
				cancelText="取消"
			>
				<Space direction="vertical" size={12} style={{ width: "100%" }}>
					<Typography.Text type="secondary">
						把各 desktop:* 供应商下的模型迁移到选定的共享网关供应商（重复 modelId
						自动去重），桌面供应商保留为空凭证壳，可再用“清理空桌面供应商”移除。迁移后网页/桌面统一走共享网关。
					</Typography.Text>
					<Select
						style={{ width: "100%" }}
						placeholder="选择目标共享供应商"
						value={mergeTarget}
						onChange={(value) => setMergeTarget(value)}
						options={coreProviders.map((p) => ({ value: p.id, label: `${p.name}（${p.baseUrl}）` }))}
					/>
				</Space>
			</Modal>

			<Modal
				title="批量配置模型能力"
				open={profileOpen}
				onCancel={() => setProfileOpen(false)}
				onOk={() => void onProfileSave()}
				confirmLoading={profileSaving}
				okText="应用"
				cancelText="取消"
				width={560}
			>
				<Space direction="vertical" size={12} style={{ width: "100%" }}>
					<Typography.Text type="secondary">
						目标 {profileTargets.length} 个模型 ID（{profileModels.length} 行副本）。应用后配置会保存为该模型 ID
						的默认档案：不仅刷现有所有副本，今后新用户同步/新增的同 ID
						模型也自动继承，无需重复配置。关闭“同步所有副本”则只改这些副本（不落入档案）。
					</Typography.Text>
					<Space align="center">
						<Switch checked={profileSyncAll} onChange={setProfileSyncAll} />
						<Typography.Text>同步到所有同模型 ID 的副本（推荐）</Typography.Text>
					</Space>
					<Form form={profileForm} layout="vertical">
						<Form.Item
							name="contextWindow"
							label="上下文窗口"
							rules={[{ required: true, message: "请输入上下文窗口" }]}
						>
							<InputNumber min={1024} max={10_000_000} step={1024} style={{ width: 200 }} />
						</Form.Item>
						<Form.Item name="maxTokens" label="最大输出 token" extra="留空表示清除自定义、回退默认。">
							<InputNumber
								min={256}
								max={1_000_000}
								step={1024}
								style={{ width: 200 }}
								placeholder="8192（默认）"
							/>
						</Form.Item>
						<Form.Item name="thinking" label="思考开关 / 档位">
							<Select
								options={[
									{ value: "default", label: "跟随模型默认" },
									{ value: "off", label: "强制关闭" },
									{ value: "on", label: "强制开启" },
									...THINKING_LEVELS.map((level) => ({ value: level, label: `精细档：${level}` })),
								]}
							/>
						</Form.Item>
						<Form.Item
							name="thinkingBudget"
							label="最大思考 token"
							extra="封顶推理占用（thinking_budget 透传，网关/协议支持时生效）；留空清除。"
						>
							<InputNumber min={0} max={1_000_000} step={1024} style={{ width: 200 }} placeholder="不限" />
						</Form.Item>
						<Form.Item name="supportsVision" label="支持视觉（图片输入）" valuePropName="checked">
							<Switch />
						</Form.Item>
					</Form>
				</Space>
			</Modal>
		</Space>
	);
}
