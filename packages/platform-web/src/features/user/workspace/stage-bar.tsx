// 活跃任务状态条：只在真实任务进行中展示当前阶段、最新活动与耗时；回合结束立即退出，
// 完成结果由时间线的 turn-completed 摘要承担，避免阶段条与完成卡重复。
import { HourglassOutlined, LoadingOutlined } from "@ant-design/icons";
import { useEffect, useState } from "react";
import { formatDuration } from "../util";
import type { RunState, TimelineItem } from "./projection";

const TOOL_VERB: Record<string, string> = {
	bash: "执行",
	edit: "编辑",
	find: "查找",
	grep: "搜索",
	ls: "浏览",
	read: "读取",
	write: "写入",
};

function latestActivity(items: TimelineItem[]): string | null {
	for (let index = items.length - 1; index >= 0; index--) {
		const item = items[index];
		if (item.kind === "tool") {
			if (item.state !== "running") continue;
			const verb = TOOL_VERB[item.tool] ?? item.tool;
			const target = item.argsSummary ?? item.path ?? "";
			return `${verb}${target ? ` ${target}` : "…"}`;
		}
		if (item.kind === "status") return item.text;
		if (item.kind === "files") return `已更新 ${item.files.length} 个文件`;
		if (item.kind === "reasoning" && item.streaming) return "正在梳理实现思路";
		if (item.kind === "assistant-message" && item.streaming) return "正在撰写回复";
	}
	return null;
}

const STATE_TEXT: Partial<Record<RunState, { title: string; waiting: string }>> = {
	queued: { title: "等待执行", waiting: "任务已进入队列" },
	starting: { title: "正在启动", waiting: "正在准备项目上下文" },
	running: { title: "正在生成", waiting: "正在处理请求" },
	waiting_user: { title: "等待你的回答", waiting: "请在下方选择或输入回答" },
	preview_ready: { title: "预览已就绪", waiting: "正在完成本轮任务" },
};

export interface StageBarProps {
	runState: RunState | null;
	turnActive: boolean;
	currentTurnId: string | null;
	/** 当前活跃轮的入队时刻（ISO，服务端事件时间）：计时基准，刷新/切页回来续算不归零。 */
	turnStartedAt: string | null;
	items: TimelineItem[];
}

export function StageBar({ runState, turnActive, currentTurnId, turnStartedAt, items }: StageBarProps) {
	const [elapsed, setElapsed] = useState(0);
	const startedAtMs = turnStartedAt !== null ? Date.parse(turnStartedAt) : null;

	useEffect(() => {
		if (!turnActive || currentTurnId === null) return;
		const base = startedAtMs !== null && Number.isFinite(startedAtMs) ? startedAtMs : Date.now();
		const tick = () => setElapsed(Math.max(0, Date.now() - base));
		tick();
		const timer = window.setInterval(tick, 1000);
		return () => window.clearInterval(timer);
	}, [turnActive, currentTurnId, startedAtMs]);

	if (!turnActive || runState === null) return null;
	const stateText = STATE_TEXT[runState] ?? { title: "正在处理", waiting: "等待最新进展" };
	const activity = latestActivity(items) ?? stateText.waiting;
	const Icon = runState === "queued" ? HourglassOutlined : LoadingOutlined;

	return (
		<div className="nb-stage-bar" data-state={runState} role="status">
			<span className="nb-stage-live-icon" aria-hidden>
				<Icon spin={runState !== "queued"} />
			</span>
			<div className="nb-stage-copy">
				<span className="nb-stage-current">{stateText.title}</span>
				{/* key 随活动变化重挂载，触发淡入过渡，避免文字生硬跳变。 */}
				<span key={activity} className="nb-stage-activity" title={activity}>
					{activity}
				</span>
			</div>
			<span className="nb-stage-timer">{elapsed > 0 ? formatDuration(elapsed) : ""}</span>
			<span className="nb-stage-progress" aria-hidden />
		</div>
	);
}
