// 平台设置：GET /admin/settings → 覆盖全部 SETTINGS_KEYS 的表单；PUT（幂等键）保存。
// 每个字段标注生效路径与时延（架构 §9 管理台配置生效矩阵）。

import type { PlatformSettings, SettingsKey, TemplateDto } from "@nexbuild/platform-shared";
import { DEFAULT_SETTINGS } from "@nexbuild/platform-shared";
import { Alert, App, Button, Card, Form, Input, InputNumber, Select, Space, Spin, Switch } from "antd";
import { useCallback, useEffect, useState } from "react";
import { fetchSettings, fetchTemplates, updateSettings } from "../api";
import { useReportError } from "../shared";

/**
 * 表单已渲染的设置键 —— 本页覆盖全部 SETTINGS_KEYS（具体数量随契约增长，不再写死数字）。
 * `Record<SettingsKey, true>` 由编译器保证不漏键：契约新增设置键时此处报类型错误，
 * 从而强制补上表单字段（漏键会被 onSave 的 undefined 保护挡下，但页面上看不到该配置）。
 */
const RENDERED_SETTINGS_KEYS: Record<SettingsKey, true> = {
	registration_enabled: true,
	user_model_selection_enabled: true,
	generation_model_source: true,
	gallery_enabled: true,
	platform_public_url: true,
	generation_concurrency: true,
	max_active_turns_per_user: true,
	max_active_previews_per_user: true,
	max_active_previews_total: true,
	preview_idle_timeout_minutes: true,
	preview_smoke_enabled: true,
	preview_port_min: true,
	preview_port_max: true,
	release_port_min: true,
	release_port_max: true,
	default_template_key: true,
	turn_end_build_gate: true,
	turn_end_build_timeout_minutes: true,
	turn_end_visual_review: true,
	turn_end_visual_polish: true,
	app_error_rate_alert_percent: true,
	rsi_enabled: true,
	rsi_auto_promote: true,
	rsi_eval_model_id: true,
	rsi_canary_percent: true,
	rsi_min_cases: true,
};

/** 端口段键（联动校验用）。 */
type PortKey = "preview_port_min" | "preview_port_max" | "release_port_min" | "release_port_max";

/**
 * 端口段联动校验（与后端 validateSettingsConsistency 同规则）：段内有序 + 预览/发布两段不重叠。
 * 规则工厂形式能拿到整组 getFieldValue，配 dependencies 让关联字段变更时一并重校验，
 * 避免修好一处后旧错误残留。
 */
function portRangeRules(key: PortKey) {
	return [
		{ required: true, message: "请输入端口号（1024-65535）" },
		({ getFieldValue }: { getFieldValue: (name: string) => unknown }) => ({
			validator: async (_rule: unknown, value: number | undefined): Promise<void> => {
				if (value === undefined) return;
				const pick = (name: PortKey): number | undefined =>
					name === key ? value : (getFieldValue(name) as number | undefined);
				const pMin = pick("preview_port_min");
				const pMax = pick("preview_port_max");
				const rMin = pick("release_port_min");
				const rMax = pick("release_port_max");
				if (
					pMin !== undefined &&
					pMax !== undefined &&
					pMin > pMax &&
					(key === "preview_port_min" || key === "preview_port_max")
				) {
					throw new Error("预览端口段起始必须不大于结束");
				}
				if (
					rMin !== undefined &&
					rMax !== undefined &&
					rMin > rMax &&
					(key === "release_port_min" || key === "release_port_max")
				) {
					throw new Error("发布端口段起始必须不大于结束");
				}
				if (
					pMin !== undefined &&
					pMax !== undefined &&
					rMin !== undefined &&
					rMax !== undefined &&
					pMin <= rMax &&
					rMin <= pMax
				) {
					throw new Error("预览与发布端口段不能重叠");
				}
			},
		}),
	];
}

export default function SettingsPage() {
	const { message } = App.useApp();
	const report = useReportError();
	const [form] = Form.useForm<PlatformSettings>();

	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [templates, setTemplates] = useState<TemplateDto[]>([]);
	const [saving, setSaving] = useState(false);
	const [current, setCurrent] = useState<PlatformSettings | null>(null);

	const load = useCallback(async () => {
		setLoading(true);
		try {
			const settings = await fetchSettings();
			setCurrent(settings);
			form.setFieldsValue(settings);
			setLoadError(null);
		} catch (err) {
			setLoadError(report(err));
		} finally {
			setLoading(false);
		}
	}, [form, report]);

	useEffect(() => {
		void load();
		// Template options are best-effort: settings must stay usable if the list fails.
		fetchTemplates()
			.then(setTemplates)
			.catch(() => setTemplates([]));
	}, [load]);

	const onSave = async (values: PlatformSettings) => {
		if (current == null) {
			message.warning("平台设置尚未加载成功，不能保存（避免用默认值覆盖线上配置）");
			return;
		}
		// 只传变更键（updateSettingsRequest 为非空 record；PUT 为部分更新语义）。
		// 键集合取自 RENDERED_SETTINGS_KEYS（编译期保证 == SETTINGS_KEYS）；表单未渲染的键
		// values[key] 为 undefined，此处跳过，避免把线上值覆盖成 undefined。
		const patch: Partial<PlatformSettings> = {};
		const unsupported: SettingsKey[] = [];
		for (const key of Object.keys(RENDERED_SETTINGS_KEYS) as SettingsKey[]) {
			const next = values[key];
			if (next === undefined) continue;
			// GET /admin/settings 只返回服务端契约认识的键（mergeSettings 用 DEFAULT_SETTINGS 兜底，
			// 故已知键必在）。旧构建不认识的新键（如上线前的 gallery_enabled）不参与 patch：
			// 服务端 validateSettingsPatch 对 unknown key 整体拒绝，带上它会让整次保存失败。
			if (!(key in current)) {
				if (!Object.is(next, DEFAULT_SETTINGS[key])) unsupported.push(key);
				continue;
			}
			if (!Object.is(next, current[key])) (patch as Record<string, unknown>)[key] = next;
		}
		if (unsupported.length > 0) {
			message.warning(`当前服务端未返回这些配置项，已跳过：${unsupported.join("、")}（需服务端升级后生效）`);
		}
		if (Object.keys(patch).length === 0) {
			message.info(unsupported.length > 0 ? "没有可保存的变更" : "设置未变更");
			return;
		}
		setSaving(true);
		try {
			await updateSettings(patch);
			message.success("已保存，即时生效");
			void load();
		} catch (err) {
			report(err);
		} finally {
			setSaving(false);
		}
	};

	const onReset = () => {
		if (current != null) form.setFieldsValue(current);
	};

	if (loading && loadError == null) {
		return (
			<div style={{ padding: 64, textAlign: "center" }}>
				<Spin size="large" />
			</div>
		);
	}

	return (
		<Space direction="vertical" size={16} style={{ width: "100%" }}>
			<Alert
				type="info"
				showIcon
				message="配置生效路径（架构 §9）"
				description="开关/公共 URL：api 每请求读取（5s 缓存），约 5 秒生效；生成模型来源：api 即时生效、生成侧下一轮生效；应用市场开关：/gallery 每次请求读取，即时生效；并发与配额：保存后广播 worker，即时生效；用户启停/角色：即时生效；预览空闲超时：worker 定时扫描，分钟级生效；预览总配额与端口段：保存后即时读取，端口改动只影响之后启动的预览；模型与模板内容：下一轮生成生效（见各自管理页）。"
			/>
			{loadError != null && (
				<Alert type="error" showIcon message="平台设置加载失败" description={loadError} closable />
			)}
			<Form<PlatformSettings>
				form={form}
				layout="vertical"
				initialValues={DEFAULT_SETTINGS}
				onFinish={(values) => void onSave(values)}
				disabled={saving}
				style={{ maxWidth: 720 }}
			>
				<Card size="small" title="注册与功能开关" style={{ marginBottom: 16 }}>
					<Form.Item
						name="registration_enabled"
						label="开放注册"
						valuePropName="checked"
						extra="默认关闭。开启后登录页显示注册入口且 /auth/register 放行；关闭后入口隐藏、接口返回 403；约 5 秒生效（api 每请求读取，带 5s 缓存）"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="user_model_selection_enabled"
						label="允许用户选择模型"
						valuePropName="checked"
						extra="关闭后会话只能使用默认模型，模型选择器只显示默认模型且切换接口返回 403；约 5 秒生效"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="generation_model_source"
						label="生成模型来源"
						rules={[{ required: true, message: "请选择生成模型来源" }]}
						extra="决定生成、模型选择器与新会话默认模型用哪套模型：当前模式=桌面端按工号同步的模型目录（desktop:*）参与，顺序按部署环境变量 NB_MODEL_PRIORITY（默认按人优先、网关兜底）；管理员配置的模型=只使用「供应商与模型」页里共享/手动供应商下的模型，桌面按人目录的模型完全不参与。下一轮生成生效；已显式选择桌面模型的会话会回到管理台默认模型。"
					>
						<Select
							options={[
								{ value: "current", label: "当前模式（桌面按人目录 + 管理台模型）" },
								{ value: "admin", label: "管理员配置的模型（仅共享/手动供应商）" },
							]}
						/>
					</Form.Item>
					<Form.Item
						name="gallery_enabled"
						label="开启应用市场"
						valuePropName="checked"
						extra="开启后，可见性为公开的已发布应用会出现在应用市场。即时生效（/gallery 每次请求读取该开关；api 设置缓存最长 5 秒）"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="platform_public_url"
						label="平台公共 URL"
						rules={[{ required: true, message: "请输入平台公共 URL" }]}
						extra="用于拼接发布应用 /apps/{slug} 等对外链接；约 5 秒生效"
					>
						<Input placeholder="http://localhost:3100" />
					</Form.Item>
				</Card>

				<Card size="small" title="生成与配额" style={{ marginBottom: 16 }}>
					<Form.Item
						name="generation_concurrency"
						label="生成并发上限"
						rules={[{ required: true, message: "请输入生成并发上限" }]}
						extra="worker 的 BullMQ 并发数；保存后经 Redis 广播即时生效"
					>
						<InputNumber min={1} max={16} style={{ width: 160 }} />
					</Form.Item>
					<Form.Item
						name="max_active_turns_per_user"
						label="每用户最大活跃生成轮次"
						rules={[{ required: true, message: "请输入每用户最大活跃轮次" }]}
						extra="入队时校验（跨项目累计），超限返回 QUOTA_EXCEEDED；即时生效"
					>
						<InputNumber min={1} max={32} style={{ width: 160 }} />
					</Form.Item>
					<Form.Item
						name="max_active_previews_per_user"
						label="每用户最大活跃预览数"
						rules={[{ required: true, message: "请输入每用户最大活跃预览数" }]}
						extra="启动预览时校验；即时生效；0 = 禁止启动新预览"
					>
						<InputNumber min={0} max={100} style={{ width: 160 }} />
					</Form.Item>
					<Form.Item
						name="max_active_previews_total"
						label="全平台活跃预览总上限"
						rules={[{ required: true, message: "请输入全平台活跃预览总上限" }]}
						extra="所有用户合计的活跃预览上限；0 = 不限制；超限时启动新预览返回 429（幂等重试与版本切换不受影响）；即时生效；当前活跃数见管理概览页"
					>
						<InputNumber min={0} max={10000} style={{ width: 160 }} />
					</Form.Item>
					<Form.Item
						name="preview_idle_timeout_minutes"
						label="预览空闲超时（分钟）"
						rules={[{ required: true, message: "请输入预览空闲超时" }]}
						extra="无心跳超过该时长自动停止预览；worker 定时扫描，分钟级生效"
					>
						<InputNumber min={1} max={1440} style={{ width: 160 }} />
					</Form.Item>
					<Form.Item
						name="preview_smoke_enabled"
						label="预览浏览器冒烟"
						valuePropName="checked"
						extra="开启后，预览就绪会用无头 Chromium 打开页面做冒烟检查（JS 错误、资源加载失败、根节点挂载），结果展示在时间线；worker 每次预览就绪时读取，约 5 秒生效；浏览器缺失/启动失败自动跳过，不影响预览"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="turn_end_build_gate"
						label="轮末编译门"
						valuePropName="checked"
						extra="开启后，构建型项目每轮收尾强制执行 npm run build，失败自动要求模型修复一次（最多一轮）；worker 每轮读取，下一轮生效"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="turn_end_build_timeout_minutes"
						label="编译门超时（分钟）"
						rules={[{ required: true, message: "请输入编译门超时" }]}
						extra="单次 npm run build 的最长执行时间，超时按失败处理；worker 每轮读取，下一轮生效"
					>
						<InputNumber min={1} max={20} style={{ width: 160 }} />
					</Form.Item>
					<Form.Item
						name="turn_end_visual_review"
						label="轮末视觉验收"
						valuePropName="checked"
						extra="构建通过后启动临时预览，检查桌面/窄屏布局溢出、可访问性并（模型支持视觉时）截图评分，结果写入轮次结果与自改进观测；浏览器不可用时自动跳过；下一轮生效"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="turn_end_visual_polish"
						label="视觉问题自动 polish"
						valuePropName="checked"
						extra="视觉验收发现具体问题或评分偏低时，自动追加一轮界面修复并重新构建/复评（每轮最多一次）；下一轮生效"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="app_error_rate_alert_percent"
						label="应用错误率告警阈值（%）"
						rules={[{ required: true, message: "请输入告警阈值" }]}
						extra="窗口内访问量达标且 5xx 错误率超过该值时，管理台产生告警；约 5 秒生效"
					>
						<InputNumber min={1} max={100} style={{ width: 160 }} />
					</Form.Item>
				</Card>

				<Card size="small" title="容量与端口（高级）" style={{ marginBottom: 16 }}>
					<Space size={16} wrap>
						<Form.Item
							name="preview_port_min"
							label="预览端口段起始"
							rules={portRangeRules("preview_port_min")}
							dependencies={["preview_port_max", "release_port_min", "release_port_max"]}
						>
							<InputNumber min={1024} max={65535} style={{ width: 160 }} />
						</Form.Item>
						<Form.Item
							name="preview_port_max"
							label="预览端口段结束"
							rules={portRangeRules("preview_port_max")}
							dependencies={["preview_port_min", "release_port_min", "release_port_max"]}
						>
							<InputNumber min={1024} max={65535} style={{ width: 160 }} />
						</Form.Item>
					</Space>
					<Space size={16} wrap>
						<Form.Item
							name="release_port_min"
							label="发布运行时端口段起始"
							rules={portRangeRules("release_port_min")}
							dependencies={["release_port_max", "preview_port_min", "preview_port_max"]}
						>
							<InputNumber min={1024} max={65535} style={{ width: 160 }} />
						</Form.Item>
						<Form.Item
							name="release_port_max"
							label="发布运行时端口段结束"
							rules={portRangeRules("release_port_max")}
							dependencies={["release_port_min", "preview_port_min", "preview_port_max"]}
						>
							<InputNumber min={1024} max={65535} style={{ width: 160 }} />
						</Form.Item>
					</Space>
					<div style={{ color: "rgba(0, 0, 0, 0.45)", fontSize: 12, lineHeight: 1.6 }}>
						端口段是单节点的物理容量：纯前端预览每个占 1 个端口，全栈项目每个占 2 个（web + api）； 调大预览段（如
						4100-5099）可提升单节点并发预览上限。改动只影响之后启动的预览； 节点显式设置了
						PREVIEW_PORT_MIN/MAX、RELEASE_PORT_MIN/MAX 环境变量的部署以环境变量为准 （多节点/HA
						节点的宿主端口发布依赖环境变量）。
					</div>
				</Card>

				<Card size="small" title="模板默认值" style={{ marginBottom: 16 }}>
					<Form.Item
						name="default_template_key"
						label="默认模板"
						rules={[{ required: true, message: "请选择默认模板" }]}
						extra="新建项目未指定模板时使用；约 5 秒生效（项目创建时绑定 template key）"
					>
						<Select
							showSearch
							optionFilterProp="label"
							placeholder="选择默认模板"
							notFoundContent={templates.length === 0 ? "暂无模板（先在模板管理中创建）" : undefined}
							options={templates.map((template) => ({
								value: template.key,
								label: `${template.name}（${template.key}）`,
							}))}
						/>
					</Form.Item>
				</Card>

				<Card size="small" title="RSI 飞轮（生成质量自改进）" style={{ marginBottom: 16 }}>
					<Form.Item
						name="rsi_enabled"
						label="开启 RSI 飞轮"
						valuePropName="checked"
						extra="开启后管理台可触发失败挖掘/配对评估/晋升；默认关闭（安全开关）"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="rsi_auto_promote"
						label="评估通过后自动晋升"
						valuePropName="checked"
						extra="默认关闭：评估通过的候选需在「自改进」页人工确认后再晋升；开启后自动评估+晋升"
					>
						<Switch checkedChildren="开" unCheckedChildren="关" />
					</Form.Item>
					<Form.Item
						name="rsi_eval_model_id"
						label="RSI 提案/评估模型行 ID"
						extra="填写 nb_models.id；留空则使用默认启用模型"
					>
						<Input placeholder="留空 = 默认启用模型" allowClear />
					</Form.Item>
					<Form.Item
						name="rsi_canary_percent"
						label="晋升灰度比例（%）"
						rules={[{ required: true, message: "请输入灰度比例" }]}
						extra="0 = 直接切为 active；1-100 = 按项目哈希分流到候选版本，生产失败率劣化时自动回滚"
					>
						<InputNumber min={0} max={100} style={{ width: 160 }} />
					</Form.Item>
					<Form.Item
						name="rsi_min_cases"
						label="晋升门禁最少评估 case 数"
						rules={[{ required: true, message: "请输入最少 case 数" }]}
						extra="评估集（seed + 线上失败沉淀）不足该数量时直接拒绝晋升"
					>
						<InputNumber min={1} max={50} style={{ width: 160 }} />
					</Form.Item>
				</Card>

				<Space>
					<Button type="primary" htmlType="submit" loading={saving} disabled={current == null}>
						保存
					</Button>
					<Button onClick={onReset} disabled={saving || current == null}>
						重置为已保存值
					</Button>
				</Space>
			</Form>
		</Space>
	);
}
