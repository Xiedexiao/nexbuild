// 左侧会话信息栏：项目标题 + 双状态徽标（项目状态 / 本轮运行状态）+ 由时间线投影实时统计的
// 2x2 数据卡（轮次 / 消息 / 文件 / tokens）+ 预览与代码快捷入口 + 创建时间与描述。
import { ClockCircleOutlined, CodeOutlined, EyeOutlined } from "@ant-design/icons";
import type { ProjectDto } from "@nexbuild/platform-shared";
import { Button, Tag } from "antd";
import { useMemo } from "react";
import CountUp from "../../../vendor/react-bits/CountUp";
import { formatDateTime, projectStatusTag, runStateLabel } from "../util";
import type { RunState, TimelineItem } from "./projection";

export interface SidePanelProps {
	project: ProjectDto;
	/** 会话标题优先、回退项目名后的展示标题。 */
	projectName: string;
	runState: RunState | null;
	turnActive: boolean;
	items: TimelineItem[];
	onOpenPreview: () => void;
	onOpenCode: () => void;
}

interface StatTile {
	label: string;
	value: number;
	compact?: boolean;
}

function compactNumber(value: number): string {
	return value >= 1000 ? `${(value / 1000).toFixed(1)}k` : String(value);
}

/** 运行徽标语调：进行中脉冲、成功/失败着色、其余静默。 */
function runTone(runState: RunState | null, turnActive: boolean): string {
	if (turnActive) return "live";
	if (runState === "succeeded" || runState === "preview_ready") return "ok";
	if (runState === "failed" || runState === "cancelled") return "bad";
	return "idle";
}

export function SidePanel({
	project,
	projectName,
	runState,
	turnActive,
	items,
	onOpenPreview,
	onOpenCode,
}: SidePanelProps) {
	const stats = useMemo(() => {
		let turns = 0;
		let messages = 0;
		let tokens = 0;
		const files = new Set<string>();
		for (const item of items) {
			if (item.kind === "turn-completed" || item.kind === "turn-failed" || item.kind === "turn-cancelled") {
				turns += 1;
			}
			// tokens 按每次成功的模型调用实时累加（agent.message.completed 携带 usage，含历史回放），
			// 生成过程中即增长，不再等 turn-completed。
			if (item.kind === "assistant-message" && item.usage !== null) {
				tokens += item.usage.inputTokens + item.usage.outputTokens;
			}
			if (item.kind === "user-message" || item.kind === "assistant-message") messages += 1;
			if (item.kind === "files") {
				for (const file of item.files) files.add(file.path);
			}
		}
		// 进行中的本轮还没有 turn-completed 条目，单独计入。
		if (turnActive) turns += 1;
		return { turns, messages, tokens, files: files.size };
	}, [items, turnActive]);

	const status = projectStatusTag(project.status);
	const tiles: StatTile[] = [
		{ label: "轮次", value: stats.turns },
		{ label: "消息", value: stats.messages },
		{ label: "文件", value: stats.files },
		{ label: "Tokens", value: stats.tokens, compact: true },
	];

	return (
		<>
			<div className="nb-side-title">{projectName}</div>
			<div className="nb-side-tags">
				<Tag color={status.color} style={{ marginInlineEnd: 0 }}>
					{status.label}
				</Tag>
				{/* 项目状态与本轮运行状态文案相同时（如都叫"失败"）只留一个，避免并排重复 */}
				{runStateLabel(runState) !== status.label && (
					<span className="nb-side-run" data-tone={runTone(runState, turnActive)}>
						<span className="nb-side-run-dot" />
						{runStateLabel(runState)}
					</span>
				)}
			</div>
			<div className="nb-side-stats">
				{tiles.map((tile) => (
					<div className="nb-side-stat" key={tile.label}>
						<span className="nb-side-stat-value">
							{tile.compact === true ? compactNumber(tile.value) : <CountUp to={tile.value} duration={0.8} />}
						</span>
						<span className="nb-side-stat-label">{tile.label}</span>
					</div>
				))}
			</div>
			<div className="nb-side-actions">
				<Button size="small" icon={<EyeOutlined />} onClick={onOpenPreview}>
					预览
				</Button>
				<Button size="small" icon={<CodeOutlined />} onClick={onOpenCode}>
					代码
				</Button>
			</div>
			<div className="nb-side-meta">
				<div className="nb-side-row">
					<ClockCircleOutlined style={{ color: "var(--nb-text-3)" }} />
					<span className="nb-side-label">创建于</span>
					<span>{formatDateTime(project.createdAt)}</span>
				</div>
			</div>
			{project.description !== null && project.description !== "" && (
				<div className="nb-side-desc">{project.description}</div>
			)}
		</>
	);
}
