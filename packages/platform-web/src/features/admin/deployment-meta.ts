// 发布与运行（v3 部署管理）的中文文案 / Tag 颜色 / 状态元数据。
// 状态枚举 import 自冻结契约（platform-shared/constants）；health 联合类型取自 DeploymentDto，
// 契约未导出常量数组，故只在此处做展示映射，不复制业务枚举。
import type {
	DeploymentAction,
	DeploymentDesiredState,
	DeploymentObservedState,
	DeploymentOperationState,
	ReleaseState,
} from "@nexbuild/platform-shared";
import type { DeploymentHealth } from "./api";

export interface StateMeta {
	label: string;
	color: string;
	hint: string;
}

export const DESIRED_STATE_META: Record<DeploymentDesiredState, StateMeta> = {
	online: { label: "期望上线", color: "processing", hint: "控制面意图：容器应处于运行状态（协调器会修复偏差）" },
	offline: { label: "期望下线", color: "default", hint: "控制面意图：容器应停止，/apps/{slug} 返回 503" },
	deleted: { label: "期望删除", color: "error", hint: "控制面意图：容器（可选数据卷）已移除" },
};

export const OBSERVED_STATE_META: Record<DeploymentObservedState, StateMeta> = {
	running: { label: "运行中", color: "success", hint: "Docker 实测容器处于运行状态" },
	stopped: { label: "已停止", color: "warning", hint: "容器存在但已停止" },
	missing: { label: "不存在", color: "default", hint: "Docker 中找不到该容器（未部署或已被删除）" },
	failed: { label: "失败", color: "error", hint: "容器退出/启动失败，详见最近错误" },
	unknown: { label: "未知", color: "default", hint: "部署器尚未回写实测状态" },
};

export const HEALTH_META: Record<DeploymentHealth, StateMeta> = {
	healthy: { label: "健康", color: "success", hint: "容器健康检查 GET /health/live 通过" },
	unhealthy: { label: "不健康", color: "error", hint: "健康检查未通过" },
	starting: { label: "启动中", color: "processing", hint: "容器已启动，等待健康检查就绪" },
	none: { label: "无", color: "default", hint: "无健康检查结果（未运行或镜像无健康检查）" },
};

export const OPERATION_STATE_META: Record<DeploymentOperationState, StateMeta> = {
	queued: { label: "排队中", color: "default", hint: "已写入操作记录并入队，等待部署器执行" },
	running: { label: "执行中", color: "processing", hint: "部署器正在执行该动作" },
	succeeded: { label: "成功", color: "success", hint: "动作执行成功" },
	failed: { label: "失败", color: "error", hint: "动作执行失败，详见错误信息" },
};

/** 行内动作 → 中文按钮文案、确认文案与危险标记。 */
export const ACTION_META: Record<DeploymentAction, { label: string; confirm: string; danger: boolean }> = {
	deploy: { label: "上线", confirm: "将该版本上线（部署器拉镜像、建容器并等待健康检查）？", danger: false },
	redeploy: { label: "重部署", confirm: "用同一镜像重建容器？运行中的容器会被替换，期间短暂不可用。", danger: false },
	restart: { label: "重启", confirm: "重启容器？期间 /apps/{slug} 短暂不可用。", danger: false },
	start: { label: "启动", confirm: "启动容器？", danger: false },
	stop: { label: "下线", confirm: "下线后容器停止，/apps/{slug} 返回 503；数据卷保留，可随时上线。", danger: true },
	remove: { label: "删除", confirm: "删除部署容器？默认保留数据卷。", danger: true },
	backup: { label: "备份", confirm: "触发一次数据卷备份？", danger: false },
};

/** 回滚版本选择里的版本状态文案（与「发布管理」页的标签一致，仅用于下拉选项）。 */
export const RELEASE_STATE_LABEL: Record<ReleaseState, string> = {
	building: "构建中",
	pending_review: "待审核",
	active: "线上",
	failed: "失败",
	superseded: "历史版本",
	offline: "已下线",
	rejected: "已驳回",
};

/** 镜像摘要短显示（sha256:abcd… → abcd…），hover 展示全量。 */
export function shortDigest(digest: string | null | undefined, length = 12): string | null {
	if (digest == null || digest === "") return null;
	const value = digest.startsWith("sha256:") ? digest.slice("sha256:".length) : digest;
	return value.length > length ? value.slice(0, length) : value;
}

/** 期望/实测是否一致（漂移徽标的文案依据）。 */
export function driftDetail(row: {
	desiredState: DeploymentDesiredState;
	observedState: DeploymentObservedState;
	health: DeploymentHealth;
}): string {
	return `期望 ${DESIRED_STATE_META[row.desiredState]?.label ?? row.desiredState} / 实测 ${
		OBSERVED_STATE_META[row.observedState]?.label ?? row.observedState
	} / 健康 ${HEALTH_META[row.health]?.label ?? row.health}`;
}
