// 右侧 Inspector：Tabs 预览 / 代码 / 数据库 / 发布（与 smart-build 的工作区侧栏一致）。
// tab 由父级受控（时间线卡片可激活对应 tab；顶栏「发布」按钮切到发布页签）。
import { CodeOutlined, DatabaseOutlined, EyeOutlined, RocketOutlined } from "@ant-design/icons";
import type { ProjectDto } from "@nexbuild/platform-shared";
import { Tabs } from "antd";
import { CodeTab } from "./code-tab";
import { DatabaseTab } from "./database-tab";
import { PreviewTab } from "./preview-tab";
import type { PreviewRestartState } from "./projection";
import { ReleasesTab } from "./releases-tab";

export type InspectorTab = "preview" | "code" | "database" | "releases";

export interface InspectorProps {
	project: ProjectDto;
	activeTab: InspectorTab;
	onTabChange: (tab: InspectorTab) => void;
	timelinePreview: { id: string; url: string; state: "ready" | "stopped" } | null;
	fileSignal: number;
	releaseSignal: number;
	codeFocus: { path: string; nonce: number } | null;
	/** 递增触发预览（重）启动：时间线“打开预览”按钮在预览非 ready 时用它拉起预览。 */
	previewStartNonce: number;
	/** worker 预览启动进度（step=preview 的最新 progress 消息），启动面板展示当前步骤。 */
	previewProgress: string | null;
	/** "预览指定快照"请求（时间线"预览此轮"/发布页"预览此版本"发起）：nonce 变化触发快照版本切换。 */
	previewSnapshot: { snapshotId: string; nonce: number } | null;
	/** 发布页"预览此版本"：请求用快照启动预览并切到预览页签（工作台提供）。 */
	onPreviewSnapshot: (snapshotId: string) => void;
	/** preview.backend.restart 投影：后端热重启状态条（透传给 PreviewTab，修复项 2）。 */
	previewRestart: PreviewRestartState | null;
	/** 发布流程里同步了项目可见性 → 回写工作台（顶栏开关随之更新）。 */
	onProjectChange?: (project: ProjectDto) => void;
}

export function Inspector({
	project,
	activeTab,
	onTabChange,
	timelinePreview,
	fileSignal,
	releaseSignal,
	codeFocus,
	previewStartNonce,
	previewProgress,
	previewSnapshot,
	onPreviewSnapshot,
	previewRestart,
	onProjectChange,
}: InspectorProps) {
	return (
		<Tabs
			activeKey={activeTab}
			onChange={(key) => onTabChange(key as InspectorTab)}
			size="small"
			items={[
				{
					key: "preview",
					label: (
						<span>
							<EyeOutlined /> 预览
						</span>
					),
					children: (
						<PreviewTab
							project={project}
							timelinePreview={timelinePreview}
							fileSignal={fileSignal}
							startNonce={previewStartNonce}
							previewProgress={previewProgress}
							snapshotRequest={previewSnapshot}
							restart={previewRestart}
						/>
					),
				},
				{
					key: "code",
					label: (
						<span>
							<CodeOutlined /> 代码
						</span>
					),
					children: (
						<CodeTab
							projectId={project.id}
							fileSignal={fileSignal}
							focus={codeFocus}
							active={activeTab === "code"}
						/>
					),
				},
				{
					key: "database",
					label: (
						<span>
							<DatabaseOutlined /> 数据库
						</span>
					),
					children: <DatabaseTab project={project} fileSignal={fileSignal} />,
				},
				{
					key: "releases",
					label: (
						<span>
							<RocketOutlined /> 发布
						</span>
					),
					children: (
						<ReleasesTab
							project={project}
							releaseSignal={releaseSignal}
							onPreviewSnapshot={onPreviewSnapshot}
							onProjectChange={onProjectChange}
						/>
					),
				},
			]}
		/>
	);
}
