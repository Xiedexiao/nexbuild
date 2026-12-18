// 首页（妙搭风格）：中央大输入框 + 模板选择 + 示例 prompt + “我的应用”网格。
import {
	AppstoreOutlined,
	ArrowUpOutlined,
	CloseOutlined,
	DeleteOutlined,
	EditOutlined,
	FileTextOutlined,
	InboxOutlined,
	MoreOutlined,
	PaperClipOutlined,
	ReloadOutlined,
} from "@ant-design/icons";
import type { ProjectDto, TemplateOptionDto } from "@nexbuild/platform-shared";
import { App, Button, Dropdown, Empty, Input, Modal, Select, Skeleton, Tag, Tooltip, Typography } from "antd";
import type { ChangeEvent, ComponentRef } from "react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { useNavigate, useSearchParams } from "react-router-dom";
import {
	archiveProject,
	createProject,
	listProjects,
	listTemplates,
	purgeProject,
	updateProject,
} from "../../api/resources";
import { type DocAttachment, fileToDocAttachment, isDocFile, MAX_DOC_BYTES, MAX_DOCS } from "../../lib/doc-attachments";
import { isEmbed } from "../../lib/embed";
import CountUp from "../../vendor/react-bits/CountUp";
import { ProjectLogo } from "./project-logo";
import { errorText, projectStatusTag, relativeTime } from "./util";

const EXAMPLE_PROMPTS = [
	"做一个团队每周工作计划看板，支持任务拖拽排期和按人筛选",
	"做一个客户预约登记工具，客户自选时间段，我查看每天的安排",
	"做一个活动报名页，支持填写报名表单并导出名单",
	"做一个个人记账本，按月统计收支并展示图表",
];

/** 平台默认模板的说明行：不可选中，仅提示“不指定模板”的含义。 */
const DEFAULT_TEMPLATE_OPTION = { value: "__platform_default__", label: "平台默认模板（不指定）", disabled: true };

const TEMPLATE_CATEGORY_LABELS: Record<string, string> = {
	static: "静态站",
	fullstack: "全栈应用",
	design: "视觉风格",
	domain: "行业场景",
	shadcn: "Shadcn UI",
	heroui: "HeroUI",
};

function templateCategoryLabel(category: string | null): string {
	if (category === null || category === "") return "";
	return TEMPLATE_CATEGORY_LABELS[category] ?? category;
}

export function HomePage() {
	const { message, modal } = App.useApp();
	const navigate = useNavigate();
	const [searchParams] = useSearchParams();
	const [draft, setDraft] = useState("");
	const [appName, setAppName] = useState("");
	const [templateKey, setTemplateKey] = useState<string | null>(searchParams.get("template"));
	const [templates, setTemplates] = useState<TemplateOptionDto[]>([]);
	const [templatesLoading, setTemplatesLoading] = useState(true);
	const [creating, setCreating] = useState(false);
	const [projects, setProjects] = useState<ProjectDto[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [renameTarget, setRenameTarget] = useState<ProjectDto | null>(null);
	const [renameValue, setRenameValue] = useState("");
	const composerRef = useRef<ComponentRef<typeof Input.TextArea>>(null);
	// 文档附件（F8）：需求说明等随首轮 prompt 一起发给模型。
	const [docs, setDocs] = useState<DocAttachment[]>([]);
	const docInputRef = useRef<HTMLInputElement>(null);

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			setProjects(await listProjects());
		} catch (err) {
			setLoadError(errorText(err));
			setProjects(null);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	// 模板列表 best-effort：失败时保持“平台默认模板”，不阻塞创建流程。
	useEffect(() => {
		let cancelled = false;
		listTemplates()
			.then((list) => {
				if (!cancelled) setTemplates(list);
			})
			.catch(() => {})
			.finally(() => {
				if (!cancelled) setTemplatesLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, []);

	const templateOptions = useMemo(() => {
		const options = templates.map((template) => {
			const category = templateCategoryLabel(template.category);
			return {
				value: template.key,
				label: category ? `${template.name}（${category}）` : template.name,
				title: template.description ?? template.name,
			};
		});
		// 预选模板不在列表中（列表未加载/已下线）时补一条，避免选择器显示空值。
		if (templateKey !== null && !templates.some((template) => template.key === templateKey)) {
			options.push({ value: templateKey, label: templateKey, title: templateKey });
		}
		return [DEFAULT_TEMPLATE_OPTION, ...options];
	}, [templates, templateKey]);

	const submit = useCallback(async () => {
		const prompt = draft.trim();
		if (prompt === "" || creating) return;
		setCreating(true);
		try {
			const name = appName.trim();
			const project = await createProject(prompt, {
				...(name === "" ? {} : { name }),
				...(templateKey === null ? {} : { templateKey }),
				...(docs.length > 0
					? { files: docs.map((doc) => ({ fileName: doc.fileName, dataBase64: doc.dataBase64 })) }
					: {}),
			});
			navigate(`/p/${project.id}`);
		} catch (err) {
			message.error(`创建失败：${errorText(err)}`);
		} finally {
			setCreating(false);
		}
	}, [draft, appName, templateKey, docs, creating, navigate, message]);

	const addDocFiles = useCallback(
		(files: File[]) => {
			void (async () => {
				const accepted: DocAttachment[] = [];
				let overflow = 0;
				for (const file of files) {
					if (!isDocFile(file)) {
						message.warning(`不支持的文档格式：${file.name}（仅支持 txt / md / docx）`);
						continue;
					}
					if (file.size > MAX_DOC_BYTES) {
						message.warning(`文档超过 ${Math.round(MAX_DOC_BYTES / 1_000_000)}MB，已忽略：${file.name}`);
						continue;
					}
					if (docs.length + accepted.length + 1 > MAX_DOCS) {
						overflow += 1;
						continue;
					}
					accepted.push(await fileToDocAttachment(file));
				}
				if (overflow > 0) message.warning(`一次最多附带 ${MAX_DOCS} 份文档`);
				if (accepted.length > 0) setDocs((prev) => [...prev, ...accepted].slice(0, MAX_DOCS));
			})();
		},
		[message, docs.length],
	);

	const onDocInputChange = useCallback(
		(event: ChangeEvent<HTMLInputElement>) => {
			const files = Array.from(event.target.files ?? []);
			if (files.length > 0) addDocFiles(files);
			event.target.value = ""; // 允许再次选择同一文件
		},
		[addDocFiles],
	);

	const onArchive = useCallback(
		(project: ProjectDto) => {
			modal.confirm({
				title: "归档项目",
				content: `确定归档「${project.name}」吗？归档后不再显示在列表中，代码与发布保留。`,
				okText: "归档",
				okButtonProps: { danger: true },
				cancelText: "取消",
				onOk: async () => {
					try {
						await archiveProject(project.id);
						message.success("已归档");
						setProjects((prev) => (prev ?? []).filter((p) => p.id !== project.id));
					} catch (err) {
						message.error(`归档失败：${errorText(err)}`);
						throw err;
					}
				},
			});
		},
		[modal, message],
	);

	const onPurge = useCallback(
		(project: ProjectDto) => {
			modal.confirm({
				title: "彻底删除项目",
				content: `确定彻底删除「${project.name}」吗？会话、代码与工作区文件将清除，不可恢复。若该应用已发布上线，线上应用与访问地址将继续保留运行，不受影响。`,
				okText: "彻底删除",
				okButtonProps: { danger: true },
				cancelText: "取消",
				onOk: async () => {
					try {
						await purgeProject(project.id);
						message.success("已彻底删除");
						setProjects((prev) => (prev ?? []).filter((p) => p.id !== project.id));
					} catch (err) {
						message.error(`删除失败：${errorText(err)}`);
						throw err;
					}
				},
			});
		},
		[modal, message],
	);

	const onRenameOk = useCallback(async () => {
		if (renameTarget === null) return;
		const name = renameValue.trim();
		if (name === "") {
			message.warning("名称不能为空");
			return;
		}
		try {
			const updated = await updateProject(renameTarget.id, { name });
			setProjects((prev) => (prev ?? []).map((p) => (p.id === updated.id ? { ...p, name: updated.name } : p)));
			setRenameTarget(null);
			message.success("已重命名");
		} catch (err) {
			message.error(`重命名失败：${errorText(err)}`);
		}
	}, [renameTarget, renameValue, message]);

	const visibleProjects = (projects ?? []).filter((p) => p.status !== "archived");
	const publishedCount = visibleProjects.filter((p) => p.status === "published").length;

	const composerCard = (
		<div className="nb-home-composer">
			{docs.length > 0 && (
				<div className="nb-composer-docs">
					{docs.map((doc) => (
						<span
							key={doc.fileName}
							className="nb-composer-doc"
							title={`${doc.fileName}（${Math.ceil(doc.size / 1024)}KB）`}
						>
							<FileTextOutlined className="nb-composer-doc-icon" />
							<span className="nb-composer-doc-name">{doc.fileName}</span>
							<button
								type="button"
								className="nb-composer-doc-remove"
								aria-label="移除文档"
								onClick={() => setDocs((prev) => prev.filter((d) => d.fileName !== doc.fileName))}
							>
								<CloseOutlined />
							</button>
						</span>
					))}
				</div>
			)}
			<Input.TextArea
				ref={composerRef}
				value={draft}
				onChange={(e) => setDraft(e.target.value)}
				onKeyDown={(e) => {
					if (e.key === "Enter" && !e.shiftKey && !e.nativeEvent.isComposing) {
						e.preventDefault();
						void submit();
					}
				}}
				placeholder="描述你想构建的应用，回车生成。例如：做一个预约管理应用，客户能选择时间，我能查看每天的安排。"
				autoSize={{ minRows: 3, maxRows: 8 }}
				variant="borderless"
				maxLength={20000}
				disabled={creating}
			/>
			<div className="nb-home-composer-bar">
				<div className="nb-home-composer-tools">
					<input
						ref={docInputRef}
						type="file"
						accept=".txt,.md,.markdown,.docx"
						multiple
						hidden
						onChange={onDocInputChange}
					/>
					<Tooltip title="上传文档（txt / md / docx），需求说明等内容会一并发给模型">
						<Button
							type="text"
							icon={<PaperClipOutlined />}
							disabled={creating || docs.length >= MAX_DOCS}
							onClick={() => docInputRef.current?.click()}
							aria-label="上传文档"
						/>
					</Tooltip>
					<Input
						className="nb-home-name"
						placeholder="应用名称（可选）"
						maxLength={64}
						value={appName}
						disabled={creating}
						onChange={(e) => setAppName(e.target.value)}
						onKeyDown={(e) => {
							if (e.key === "Enter" && !e.nativeEvent.isComposing) {
								e.preventDefault();
								void submit();
							}
						}}
					/>
					<Tooltip title="模板决定生成应用的技术形态与初始结构；不选则用平台默认模板">
						<Select
							className="nb-home-template"
							placeholder="平台默认模板"
							allowClear
							loading={templatesLoading}
							value={templateKey ?? undefined}
							options={templateOptions}
							optionFilterProp="label"
							showSearch
							disabled={creating}
							onChange={(value: string | undefined) => setTemplateKey(value ?? null)}
						/>
					</Tooltip>
					<Button type="text" icon={<AppstoreOutlined />} onClick={() => navigate("/templates")}>
						浏览模板
					</Button>
				</div>
				<div className="nb-home-composer-actions">
					<span className="nb-home-hint">
						{draft.trim() ? "Enter 生成 · Shift + Enter 换行" : "从一个真实场景开始"}
					</span>
					<Button
						className="nb-home-send"
						type="primary"
						icon={creating ? undefined : <ArrowUpOutlined />}
						loading={creating}
						disabled={draft.trim() === ""}
						onClick={() => void submit()}
					>
						开始构建
					</Button>
				</div>
			</div>
		</div>
	);

	return (
		<div className={isEmbed() ? "nb-home nb-home-embed" : "nb-home"}>
			{!isEmbed() && (
				<div className="nb-home-hero">
					<h1>你想构建什么应用？</h1>
					<p>用一句话描述需求，NexBuild 会生成一个可预览、可发布的应用，再和你一起继续完善。</p>
				</div>
			)}

			<div className="nb-hero-frame">{composerCard}</div>

			<div className="nb-examples" role="group" aria-label="示例需求">
				{EXAMPLE_PROMPTS.map((example) => (
					<button
						key={example}
						type="button"
						className="nb-example-card"
						onClick={() => {
							setDraft(example);
							composerRef.current?.focus();
						}}
					>
						{example}
					</button>
				))}
			</div>

			<div className="nb-section-title">
				<div className="nb-section-heading">
					<h2>我的应用</h2>
					{projects !== null && loadError === null && (
						<div className="nb-home-stats" role="status" aria-label="应用统计">
							<span className="nb-stat">
								<CountUp to={visibleProjects.length} duration={0.6} className="nb-stat-value accent" />
								<span className="nb-stat-label">全部</span>
							</span>
							<span className="nb-stat">
								<CountUp to={publishedCount} duration={0.6} className="nb-stat-value" />
								<span className="nb-stat-label">已发布</span>
							</span>
							<span className="nb-stat">
								<CountUp to={templates.length} duration={0.6} className="nb-stat-value" />
								<span className="nb-stat-label">可用模板</span>
							</span>
						</div>
					)}
				</div>
				<Button type="text" icon={<ReloadOutlined />} onClick={() => void load()} aria-label="刷新应用列表">
					刷新
				</Button>
			</div>

			{projects === null && loadError === null && (
				<div className="nb-project-grid" role="status" aria-label="正在加载应用">
					{["first", "second", "third"].map((key) => (
						<div className="nb-project-card nb-project-skeleton" key={key}>
							<Skeleton active title={{ width: "55%" }} paragraph={{ rows: 2 }} />
						</div>
					))}
				</div>
			)}
			{loadError !== null && (
				<Empty
					image={Empty.PRESENTED_IMAGE_SIMPLE}
					description={
						<Typography.Text type="secondary">
							加载失败：{loadError}
							<br />
							请确认平台服务已启动
						</Typography.Text>
					}
				>
					<Button icon={<ReloadOutlined />} onClick={() => void load()}>
						重试
					</Button>
				</Empty>
			)}
			{projects !== null && loadError === null && visibleProjects.length === 0 && (
				<Empty
					image={
						<span className="nb-empty-icon">
							<InboxOutlined />
						</span>
					}
					description={
						<Typography.Text type="secondary">
							还没有应用。在上方输入框描述你的第一个想法，回车即可开始生成。
						</Typography.Text>
					}
				/>
			)}
			{projects !== null && loadError === null && visibleProjects.length > 0 && (
				<div className="nb-project-grid">
					{visibleProjects.map((project) => {
						const status = projectStatusTag(project.status);
						return (
							<div
								key={project.id}
								className="nb-project-card"
								onClick={() => navigate(`/p/${project.id}`)}
								onKeyDown={(e) => {
									if (e.key === "Enter" || e.key === " ") {
										e.preventDefault();
										navigate(`/p/${project.id}`);
									}
								}}
								role="button"
								tabIndex={0}
							>
								<div className="nb-project-card-name">
									<ProjectLogo projectId={project.id} hasLogo={project.hasLogo} size={18} />
									<span className="nb-project-card-title">{project.name}</span>
									<span onClick={(e) => e.stopPropagation()} onKeyDown={(e) => e.stopPropagation()}>
										<ProjectCardMenu
											onRename={() => {
												setRenameTarget(project);
												setRenameValue(project.name);
											}}
											onArchive={() => onArchive(project)}
											onPurge={() => onPurge(project)}
										/>
									</span>
								</div>
								<div className="nb-project-card-desc">{project.description || project.templateKey || "—"}</div>
								<div className="nb-project-card-meta">
									<Tag color={status.color} style={{ marginInlineEnd: 0 }}>
										{status.label}
									</Tag>
									<span>{relativeTime(project.updatedAt)}</span>
								</div>
							</div>
						);
					})}
				</div>
			)}

			<Modal
				title="重命名项目"
				open={renameTarget !== null}
				onOk={() => void onRenameOk()}
				onCancel={() => setRenameTarget(null)}
				okText="保存"
				cancelText="取消"
				destroyOnHidden
			>
				<Input
					value={renameValue}
					onChange={(e) => setRenameValue(e.target.value)}
					maxLength={64}
					placeholder="项目名称"
					onPressEnter={() => void onRenameOk()}
				/>
			</Modal>
		</div>
	);
}

function ProjectCardMenu({
	onRename,
	onArchive,
	onPurge,
}: {
	onRename: () => void;
	onArchive: () => void;
	onPurge: () => void;
}) {
	return (
		<Dropdown
			trigger={["click"]}
			menu={{
				items: [
					{ key: "rename", icon: <EditOutlined />, label: "重命名", onClick: onRename },
					{ key: "archive", icon: <InboxOutlined />, label: "归档", danger: true, onClick: onArchive },
					{ key: "purge", icon: <DeleteOutlined />, label: "彻底删除", danger: true, onClick: onPurge },
				],
			}}
		>
			<Button type="text" size="small" icon={<MoreOutlined />} aria-label="项目操作" />
		</Dropdown>
	);
}
