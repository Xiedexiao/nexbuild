// 应用市场 /gallery（F4）：GET /gallery 卡片网格（名称/描述/作者/发布时间）。
// “打开”在新标签页访问 /apps/{slug}/；市场关闭或暂无公开应用时展示空状态。
import {
	AppstoreOutlined,
	ArrowLeftOutlined,
	ForkOutlined,
	LinkOutlined,
	ReloadOutlined,
	SearchOutlined,
	UserOutlined,
} from "@ant-design/icons";
import type { GalleryAppDto } from "@nexbuild/platform-shared";
import { App as AntApp, Button, Empty, Input, Skeleton, Tag, Tooltip, Typography } from "antd";
import { useCallback, useEffect, useMemo, useState } from "react";
import { useNavigate } from "react-router-dom";
import { forkProject, listGallery } from "../../api/resources";
import { openExternal } from "../../lib/embed-bridge";
import { relUrl } from "../../lib/rel-url";
import { ProjectLogo } from "./project-logo";
import { errorText, relativeTime } from "./util";

export function GalleryPage() {
	const { message } = AntApp.useApp();
	const navigate = useNavigate();
	const [apps, setApps] = useState<GalleryAppDto[] | null>(null);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [forkingId, setForkingId] = useState<string | null>(null);
	const [keyword, setKeyword] = useState("");

	const load = useCallback(async () => {
		setLoadError(null);
		try {
			setApps(await listGallery());
		} catch (err) {
			setLoadError(errorText(err));
			setApps(null);
		}
	}, []);

	useEffect(() => {
		void load();
	}, [load]);

	const visibleApps = useMemo(() => {
		const needle = keyword.trim().toLowerCase();
		if (needle === "") return apps ?? [];
		return (apps ?? []).filter((app) =>
			`${app.name} ${app.description ?? ""} ${app.ownerName ?? ""} ${app.templateKey ?? ""}`
				.toLowerCase()
				.includes(needle),
		);
	}, [apps, keyword]);

	const open = useCallback((app: GalleryAppDto) => {
		// app.url 为服务端 DTO 的根相对 /apps/{slug}/，与字面量兑底一并经 relUrl 相对化（window.open 直接可用）。
		openExternal(relUrl(app.url || `/apps/${app.slug}/`));
	}, []);

	/** F5 复刻：fork 成自己的项目并跳进工作台；源码在首个生成轮载入。 */
	const onFork = useCallback(
		async (app: GalleryAppDto) => {
			setForkingId(app.projectId);
			try {
				const created = await forkProject(app.projectId);
				message.success(`已基于「${app.name}」创建项目「${created.name}」，在对话区描述你的定制需求即可开始`);
				navigate(`/p/${created.id}`);
			} catch (err) {
				message.error(`复刻失败：${errorText(err)}`);
			} finally {
				setForkingId(null);
			}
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
					<h1>应用市场</h1>
					<p>平台上已公开的应用。把你自己的项目设为公开并发布后，也会出现在这里。</p>
				</div>
				<Button icon={<ReloadOutlined />} onClick={() => void load()}>
					刷新
				</Button>
			</div>

			{apps !== null && apps.length > 0 && (
				<div className="nb-page-toolbar">
					<Input
						className="nb-page-search"
						allowClear
						prefix={<SearchOutlined style={{ color: "var(--nb-text-3)" }} />}
						placeholder="搜索应用、作者或模板"
						value={keyword}
						onChange={(event) => setKeyword(event.target.value)}
					/>
					<span className="nb-page-result-count">{visibleApps.length} 个应用</span>
				</div>
			)}

			{apps === null && loadError === null && <Skeleton active paragraph={{ rows: 4 }} />}
			{loadError !== null && (
				<Empty
					image={Empty.PRESENTED_IMAGE_SIMPLE}
					description={
						<Typography.Text type="secondary">
							应用市场加载失败：{loadError}
							<br />
							应用市场可能未开启或暂时不可用，你仍可正常创建与发布自己的应用。
						</Typography.Text>
					}
				>
					<Button icon={<ReloadOutlined />} onClick={() => void load()}>
						重试
					</Button>
				</Empty>
			)}
			{apps !== null && loadError === null && apps.length === 0 && (
				<Empty
					image={
						<span className="nb-empty-icon">
							<AppstoreOutlined />
						</span>
					}
					description={
						<Typography.Text type="secondary">
							应用市场暂无公开应用：可能尚未开启，或还没有人公开自己的应用。
							<br />
							在项目工作台把可见性切到“公开”并发布，即可让其他人在此看到它。
						</Typography.Text>
					}
				>
					<Button type="primary" onClick={() => navigate("/")}>
						去创建应用
					</Button>
				</Empty>
			)}
			{apps !== null && loadError === null && apps.length > 0 && visibleApps.length === 0 && (
				<Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="没有匹配的应用，换个关键词试试。" />
			)}
			{visibleApps.length > 0 && (
				<div className="nb-card-grid">
					{visibleApps.map((app) => (
						<div className="nb-card nb-gallery-card" key={app.projectId}>
							<div className="nb-card-cover">
								{app.hasLogo ? (
									<ProjectLogo projectId={app.projectId} hasLogo size={44} radius={10} />
								) : (
									<span className="nb-card-cover-letter" aria-hidden>
										<AppstoreOutlined />
									</span>
								)}
								<span className="nb-card-cover-badge">公开</span>
							</div>
							<div className="nb-card-body">
								<div className="nb-card-head">
									<span className="nb-card-title">{app.name}</span>
									{app.source === "nexbuild" && (
										<Tag variant="filled" color="blue">
											NexBuild
										</Tag>
									)}
									{app.templateKey !== null && app.templateKey !== "" && (
										<Tag variant="filled" color="geekblue">
											{app.templateKey}
										</Tag>
									)}
								</div>
								<div className="nb-card-desc">{app.description || "作者还没有填写应用说明"}</div>
								<div className="nb-card-foot">
									<span className="nb-card-meta">
										<UserOutlined /> {app.ownerName || "匿名"} ·{" "}
										{relativeTime(app.publishedAt ?? app.updatedAt)}
									</span>
									<Tooltip title="以该应用的源码创建属于你的项目，继续定制开发">
										<Button
											icon={<ForkOutlined />}
											loading={forkingId === app.projectId}
											onClick={() => void onFork(app)}
										>
											复刻
										</Button>
									</Tooltip>
									<Button type="primary" icon={<LinkOutlined />} onClick={() => open(app)}>
										打开
									</Button>
								</div>
							</div>
						</div>
					))}
				</div>
			)}
		</div>
	);
}
