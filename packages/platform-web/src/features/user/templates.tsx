// 模板中心 /templates（F3）：GET /templates 卡片网格（名称/描述/分类/更新时间）。
// “用此模板创建” → 回首页并通过 ?template={key} 预选模板（首页创建项目时带 templateKey）。
import {
	AppstoreOutlined,
	ArrowLeftOutlined,
	EyeOutlined,
	ReloadOutlined,
	SearchOutlined,
	ThunderboltOutlined,
} from "@ant-design/icons";
import type { TemplateOptionDto } from "@nexbuild/platform-shared";
import { App, Button, Empty, Input, Segmented, Skeleton, Tag, Typography } from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { listTemplates } from "../../api/resources";
import { hasTemplatePreview, TemplatePreviewCover, TemplatePreviewModal } from "./template-preview";
import { errorText, relativeTime } from "./util";

const ALL_CATEGORIES = "__all__";

/** 模板分类的展示文案（后台可自定义任意分类字符串；未命中的值原样展示）。 */
const CATEGORY_LABELS: Record<string, string> = {
	static: "静态站",
	fullstack: "全栈应用",
	design: "视觉风格",
	domain: "行业场景",
	shadcn: "Shadcn UI",
	heroui: "HeroUI",
};

function categoryLabel(category: string | null): string {
	if (category === null || category === "") return "";
	return CATEGORY_LABELS[category] ?? category;
}

export function TemplatesPage() {
	const { message } = App.useApp();
	const navigate = useNavigate();
	const [templates, setTemplates] = useState<TemplateOptionDto[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [category, setCategory] = useState<string>(ALL_CATEGORIES);
	const [keyword, setKeyword] = useState("");
	const [previewTemplate, setPreviewTemplate] = useState<TemplateOptionDto | null>(null);

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			setTemplates(await listTemplates());
		} catch (err) {
			setLoadError(errorText(err));
			setTemplates(null);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const categories = useMemo(() => {
		const seen = new Set<string>();
		for (const template of templates ?? []) {
			if (template.category !== null && template.category !== "") seen.add(template.category);
		}
		return [...seen];
	}, [templates]);

	const visible = useMemo(() => {
		const needle = keyword.trim().toLowerCase();
		return (templates ?? []).filter((template) => {
			if (category !== ALL_CATEGORIES && template.category !== category) return false;
			if (needle === "") return true;
			const haystack =
				`${template.name} ${template.key} ${template.description ?? ""} ${categoryLabel(template.category)}`.toLowerCase();
			return haystack.includes(needle);
		});
	}, [templates, category, keyword]);

	const startFromTemplate = useCallback(
		(template: TemplateOptionDto) => {
			message.success(`已选择模板「${template.name}」，描述需求即可生成应用`);
			navigate(`/?template=${encodeURIComponent(template.key)}`);
		},
		[message, navigate],
	);

	return (
		<div className="nb-page">
			<div className="nb-page-head">
				<div>
					<Button type="text" size="small" icon={<ArrowLeftOutlined />} onClick={() => navigate("/")}>
						返回首页
					</Button>
					<h1>模板中心</h1>
					<p>
						模板决定生成应用的技术形态、初始结构与视觉方向（静态站、全栈应用、视觉风格、行业场景，以及 Shadcn UI /
						HeroUI 组件库模板）；选择后可描述需求直接开始生成。
					</p>
				</div>
				<Button icon={<ReloadOutlined />} onClick={() => void load()}>
					刷新
				</Button>
			</div>

			{templates !== null && templates.length > 0 && (
				<div className="nb-page-toolbar">
					{categories.length > 0 && (
						<Segmented
							value={category}
							onChange={(value) => setCategory(value as string)}
							options={[
								{ label: "全部", value: ALL_CATEGORIES },
								...categories.map((item) => ({ label: categoryLabel(item), value: item })),
							]}
						/>
					)}
					<Input
						className="nb-page-search"
						allowClear
						prefix={<SearchOutlined style={{ color: "var(--nb-text-3)" }} />}
						placeholder="搜索模板名称或用途"
						value={keyword}
						onChange={(e) => setKeyword(e.target.value)}
					/>
				</div>
			)}

			{templates === null && loadError === null && <Skeleton active paragraph={{ rows: 4 }} />}
			{loadError !== null && (
				<Empty
					image={Empty.PRESENTED_IMAGE_SIMPLE}
					description={
						<Typography.Text type="secondary">
							模板列表加载失败：{loadError}
							<br />
							仍可直接在首页用平台默认模板创建应用。
						</Typography.Text>
					}
				>
					<Button icon={<ReloadOutlined />} onClick={() => void load()}>
						重试
					</Button>
				</Empty>
			)}
			{templates !== null && loadError === null && templates.length === 0 && (
				<Empty
					image={Empty.PRESENTED_IMAGE_SIMPLE}
					description="平台还没有可用的模板。首页创建应用时会使用平台默认模板。"
				/>
			)}
			{templates !== null && loadError === null && templates.length > 0 && visible.length === 0 && (
				<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的模板，换个关键词或分类试试。" />
			)}
			{visible.length > 0 && (
				<div className="nb-card-grid">
					{visible.map((template) => {
						const previewable = hasTemplatePreview(template.key);
						return (
							<div className="nb-card nb-template-card" key={template.key}>
								{previewable ? (
									<button
										type="button"
										className="nb-card-cover nb-template-cover-btn"
										onClick={() => setPreviewTemplate(template)}
										aria-label={`查看模板效果：${template.name}`}
									>
										<TemplatePreviewCover templateKey={template.key} />
										{template.category !== null && template.category !== "" && (
											<span className="nb-card-cover-badge">{categoryLabel(template.category)}</span>
										)}
										<span className="nb-template-cover-hint">点击查看效果</span>
									</button>
								) : (
									<div className="nb-card-cover">
										<span className="nb-card-cover-letter" aria-hidden>
											<AppstoreOutlined />
										</span>
										{template.category !== null && template.category !== "" && (
											<span className="nb-card-cover-badge">{categoryLabel(template.category)}</span>
										)}
									</div>
								)}
								<div className="nb-card-body">
									<div className="nb-card-head">
										<span className="nb-card-title">{template.name}</span>
										{template.category !== null && template.category !== "" && (
											<Tag color="blue" variant="filled">
												{categoryLabel(template.category)}
											</Tag>
										)}
									</div>
									<div className="nb-card-desc">{template.description || "暂无模板说明"}</div>
									<div className="nb-card-foot">
										<span className="nb-card-meta">
											更新于 {relativeTime(template.updatedAt)} · {template.key}
										</span>
										<div className="nb-template-card-actions">
											{previewable && (
												<Button icon={<EyeOutlined />} onClick={() => setPreviewTemplate(template)}>
													查看效果
												</Button>
											)}
											<Button
												type="primary"
												icon={<ThunderboltOutlined />}
												onClick={() => startFromTemplate(template)}
											>
												用此模板创建
											</Button>
										</div>
									</div>
								</div>
							</div>
						);
					})}
				</div>
			)}
			<TemplatePreviewModal
				template={previewTemplate}
				open={previewTemplate !== null}
				onClose={() => setPreviewTemplate(null)}
				onUse={(template) => {
					setPreviewTemplate(null);
					startFromTemplate(template);
				}}
			/>
		</div>
	);
}
