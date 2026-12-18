// 工作台顶栏动作（F4/F5）：可见性切换（PATCH /projects/:id {visibility}）+ 源码导出（GET /projects/:id/export）
// + 「发布」入口（v3，对齐 smart-build 顶栏）：未发布 → 直接切到发布页签；已发布 → 下拉可查看/打开应用。
import { CloudDownloadOutlined, GlobalOutlined, LinkOutlined, LockOutlined, RocketOutlined } from "@ant-design/icons";
import type { ProjectDto, Visibility } from "@nexbuild/platform-shared";
import { App, Button, Dropdown, Switch, Tooltip } from "antd";
import { useCallback, useState } from "react";
import { exportProject, updateProjectVisibility } from "../../../api/resources";
import { openAppInDesktop, openExternal } from "../../../lib/embed-bridge";
import { relUrl } from "../../../lib/rel-url";
import { errorText } from "../util";

export interface WorkspaceHeaderActionsProps {
	project: ProjectDto;
	onProjectChange: (project: ProjectDto) => void;
	/** 顶栏「发布」入口：切到右侧 Inspector 的发布页签（并展开/滚动到发布区）。 */
	onOpenReleases: () => void;
}

export function WorkspaceHeaderActions({ project, onProjectChange, onOpenReleases }: WorkspaceHeaderActionsProps) {
	const { message } = App.useApp();
	const [savingVisibility, setSavingVisibility] = useState(false);
	const [exporting, setExporting] = useState(false);

	const isPublic = project.visibility === "public";
	const published = project.activeReleaseId != null;
	const appUrl = relUrl(`/apps/${project.slug}/`);

	const onToggleVisibility = useCallback(
		async (next: boolean) => {
			const visibility: Visibility = next ? "public" : "private";
			setSavingVisibility(true);
			try {
				const updated = await updateProjectVisibility(project.id, visibility);
				// 后端可能只回部分字段：只在可见性上合并，避免覆盖本地状态。
				onProjectChange({ ...project, visibility: updated?.visibility ?? visibility });
				message.success(
					next ? "已设为公开：发布后应用会出现在应用市场" : "已设为私有：仅自己可见，不再出现在应用市场",
				);
			} catch (err) {
				message.error(`切换可见性失败：${errorText(err)}`);
			} finally {
				setSavingVisibility(false);
			}
		},
		[project, onProjectChange, message],
	);

	const onExport = useCallback(async () => {
		setExporting(true);
		try {
			const dto = await exportProject(project.id);
			// 签名下载链接直接以 <a download> 触发，避免 window.open 被拦截。
			// downloadUrl 是服务端根相对 /api/v1/... 链接，经 relUrl 相对化后作为 <a href>，
			// 浏览器按文档 base（挂载点）解析，自动带上任意反代前缀。
			const link = document.createElement("a");
			link.href = relUrl(dto.downloadUrl);
			link.download = dto.fileName;
			link.rel = "noopener";
			document.body.append(link);
			link.click();
			link.remove();
			message.success(`正在下载 ${dto.fileName}`);
		} catch (err) {
			message.error(`导出源码失败：${errorText(err)}`);
		} finally {
			setExporting(false);
		}
	}, [project.id, message]);

	return (
		<>
			{published ? (
				<Dropdown
					menu={{
						items: [
							{ key: "view", icon: <RocketOutlined />, label: "查看发布与部署状态" },
							{ key: "open", icon: <LinkOutlined />, label: "打开已发布应用" },
						],
						onClick: ({ key }) => {
							if (key === "open") {
								// 嵌入态：桌面内部打开（物化工作台）；否则外部浏览器
								if (!openAppInDesktop(project.slug)) openExternal(appUrl);
							} else onOpenReleases();
						},
					}}
				>
					<Button
						className="nb-ws-release-btn"
						type="primary"
						icon={<RocketOutlined />}
						aria-label="查看发布与部署状态"
					>
						已发布 · 查看
					</Button>
				</Dropdown>
			) : (
				<Tooltip title="发布 = 冻结源码 → 构建 → 通过 /apps/{slug}/ 对外服务">
					<Button
						className="nb-ws-release-btn"
						type="primary"
						icon={<RocketOutlined />}
						onClick={onOpenReleases}
						aria-label="发布应用"
					>
						发布
					</Button>
				</Tooltip>
			)}
			<Tooltip
				title={
					isPublic
						? "公开：发布后应用会出现在应用市场，其他人可以打开使用。点击切回私有。"
						: "私有：仅自己可见。设为公开并发布后，应用会出现在应用市场。"
				}
			>
				<span className="nb-ws-visibility">
					{isPublic ? <GlobalOutlined /> : <LockOutlined />}
					<span>{isPublic ? "公开" : "私有"}</span>
					<Switch
						size="small"
						checked={isPublic}
						loading={savingVisibility}
						onChange={(next) => void onToggleVisibility(next)}
						aria-label="应用可见性"
					/>
				</span>
			</Tooltip>
			<Button
				className="nb-ws-export-btn"
				icon={<CloudDownloadOutlined />}
				loading={exporting}
				onClick={() => void onExport()}
				aria-label="导出源码"
			>
				导出源码
			</Button>
		</>
	);
}
