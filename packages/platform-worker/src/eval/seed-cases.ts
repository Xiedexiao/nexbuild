// 固定 seed 评测集：覆盖全栈 CRUD / 数据看板 / 表单 / 多页面 / 后端 API 等常见生成任务。
// 这些用例不依赖线上数据库，用于评估候选策略制品（prompt/规则/skills）相对基线的通过率。
import type { EvalApiCheck, EvalCase, EvalPatternAssertion } from "./types.ts";

const DEFAULT_TEMPLATE = "react-fullstack";
const DEFAULT_SKELETON = "react-node-sqlite";

function seedCase(id: string, prompt: string): EvalCase {
	return {
		id,
		source: "seed",
		prompt,
		templateKey: DEFAULT_TEMPLATE,
		skeletonKey: DEFAULT_SKELETON,
		checks: { validate: true, build: true, smoke: "optional" },
		maxRepairRounds: 1,
	};
}

function modifyCase(
	id: string,
	prompt: string,
	requirePatterns: EvalPatternAssertion[],
	apiChecks: EvalApiCheck[] = [],
): EvalCase {
	return {
		id,
		source: "seed",
		mode: "modify",
		prompt,
		templateKey: DEFAULT_TEMPLATE,
		skeletonKey: DEFAULT_SKELETON,
		checks: {
			validate: true,
			build: true,
			smoke: "optional",
			requirePatterns: [
				{ glob: "backend/src/server.ts", pattern: "/api/tasks", message: "修改需保留原有 /api/tasks 路由" },
				...requirePatterns,
			],
			...(apiChecks.length > 0 ? { apiChecks } : {}),
		},
		maxRepairRounds: 1,
	};
}

function repairCase(id: string, prompt: string): EvalCase {
	return {
		id,
		source: "seed",
		mode: "repair",
		repairSetup: "broken-import",
		prompt,
		templateKey: DEFAULT_TEMPLATE,
		skeletonKey: DEFAULT_SKELETON,
		checks: {
			validate: true,
			build: true,
			smoke: "optional",
			forbidPatterns: [
				{
					glob: "frontend/src/**/*.{ts,tsx}",
					pattern: "__nb_eval_missing__",
					message: "损坏的本地 import 引用必须被移除或修复",
				},
			],
		},
		maxRepairRounds: 0,
	};
}

export const SEED_EVAL_CASES: readonly EvalCase[] = [
	seedCase(
		"todo-crud",
		"做一个待办事项管理应用：支持新增、编辑、删除、完成状态切换，能按全部/未完成/已完成筛选，数据持久化到 SQLite。",
	),
	seedCase(
		"inventory",
		"做一个库存管理应用：商品列表（名称、SKU、库存数量、预警阈值），支持商品增删改，记录入库/出库流水，低于阈值时显示预警标记。",
	),
	seedCase(
		"room-booking",
		"做一个会议室预约应用：按日期查看会议室预约情况，可以创建和取消预约，同一会议室同一时间段不能重复预约并给出错误提示。",
	),
	seedCase(
		"blog",
		"做一个个人博客管理应用：文章列表与详情、新建/编辑/删除文章，支持分类与标签筛选，列表按发布时间倒序。",
	),
	seedCase(
		"expense",
		"做一个报销单管理应用：提交报销单（标题、金额、类别、备注），列表筛选与详情查看，支持审批状态在待审批/已通过/已驳回之间流转。",
	),
	seedCase(
		"sales-dashboard",
		"做一个销售数据看板：展示总销售额、订单数、客单价等汇总指标，以及按月份的销售趋势图；图表用 CSS 或内联 SVG 实现，不要引入新的图表依赖。",
	),
	seedCase(
		"lead-form",
		"做一个客户线索收集应用：表单录入姓名、联系方式、意向产品与备注，提交后进入列表，支持按意向产品筛选与删除。",
	),
	seedCase(
		"multi-page",
		"做一个多页面应用：包含首页、数据设置页和帮助页三个页面，顶部导航可以切换，设置页保存的值在首页展示。",
	),
	seedCase(
		"attendance",
		"做一个员工考勤打卡应用：维护员工列表，支持每日上下班打卡，按月查看每位员工的出勤天数与迟到次数统计。",
	),
	seedCase("recipe", "做一个菜谱管理应用：菜谱的增删改查（名称、食材、步骤、分类），支持按食材关键字搜索和收藏标记。"),
	// 多轮修改（在骨架示例应用上改）：验证“改对目标 + 保留现有功能”。
	modifyCase(
		"modify-task-priority",
		"在现有任务管理应用上增加任务优先级字段（高/中/低，默认中）：后端数据表与 CRUD 接口支持 priority，前端任务表单可选择优先级、列表展示优先级并支持按优先级筛选；保留现有任务的新增、编辑、删除与状态切换功能。",
		[
			{ glob: "backend/src/**/*.ts", pattern: "priority", message: "后端需支持 priority 字段" },
			{ glob: "frontend/src/**/*.{ts,tsx}", pattern: "priority|优先级", message: "前端需支持优先级展示与编辑" },
		],
		[
			{
				method: "POST",
				path: "/api/tasks",
				body: { title: "验收任务-优先级", description: "行为验收", status: "pending", priority: "high" },
			},
			{ method: "GET", path: "/api/tasks", expectText: "验收任务-优先级" },
		],
	),
	modifyCase(
		"modify-task-search-stats",
		"在现有任务管理应用上增加两项能力：1）按关键字搜索任务（标题或描述包含关键字）；2）顶部显示各状态任务数量统计（待处理/进行中/已完成），并新增后端统计接口供前端调用；保留原有任务 CRUD 与状态切换功能。",
		[
			{ glob: "backend/src/**/*.ts", pattern: "stats|统计", message: "后端需提供统计接口" },
			{ glob: "frontend/src/**/*.{ts,tsx}", pattern: "stats|统计", message: "前端需展示任务统计" },
		],
		[{ method: "GET", path: "/api/tasks" }],
	),
	// 修复回放（带构建错误的骨架）：衡量 repair_prompt:build / fix_playbook 的修复效果。
	repairCase("repair-broken-import", "修复当前工作区的构建失败，使 npm run build 重新通过，并保持原有功能不变。"),
];
