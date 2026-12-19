// First-boot seeding: bootstrap admin (users empty), DEFAULT_SETTINGS (per-key, non-destructive),
// and the built-in templates seeded per key (idempotent: a missing key is inserted, existing keys are
// left untouched so admin edits survive). The template texts are the exact taskbook strings — they
// decide what the engine generates and what the preview/publish pipelines can serve; do not paraphrase.
//   web-app          -> static single-page delivery contract (v1)
//   fullstack-app    -> front-end + Node backend delivery contract (v2 features-v2.md §2)
//   react-fullstack  -> v4 skeleton-based full-stack contract (40-fullstack-template.md §1/§2/§3-server)
import {
	DEFAULT_SETTINGS,
	type PlatformSettings,
	ROLE_ADMIN,
	SETTINGS_KEYS,
	type SettingsKey,
	SKELETON_REACT_NODE_SQLITE,
	SKELETON_REACT_NODE_SQLITE_HEROUI,
	SKELETON_REACT_NODE_SQLITE_SHADCN,
} from "@nexbuild/platform-shared";
import { settings as settingsTable, templates, users } from "@nexbuild/platform-shared/schema";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { ServerConfig } from "../config.ts";
import type { Db } from "../deps.ts";
import { uuidv7 } from "../lib/ids.ts";
import { hashPassword } from "../lib/password.ts";

export const DEFAULT_TEMPLATE_KEY = "web-app";

export const DEFAULT_TEMPLATE = {
	key: DEFAULT_TEMPLATE_KEY,
	name: "标准 Web 应用",
	description: "纯静态单页 Web 应用：index.html + 相对路径资源，浏览器直接打开即可运行，无构建步骤。",
	category: "static",
	systemPrompt:
		"你是智搭平台的应用生成引擎，为业务用户构建纯静态单页 Web 应用。交付契约：" +
		"(1) 产物必须是工作目录根下的 index.html 及相对路径引用的 css/js 资源，浏览器直接打开即可运行，无构建步骤、无任何服务端；" +
		"(2) 可以使用 CDN（如 https://esm.sh/react@19、importmap）引入框架/库，或使用原生 JS；" +
		"(3) 数据持久化只允许 localStorage/sessionStorage/IndexedDB，键名以应用 slug 为前缀；" +
		"(4) 界面文案使用简体中文，响应式适配桌面与移动端；" +
		"(5) 文件精简可读，单个 js 建议不超过 800 行，可拆分多文件；" +
		"(6) 不要创建 package.json/node_modules/.git，不要写入工作目录之外的路径；" +
		"(7) 应用必须完整可用（真实交互逻辑+示例数据+空态/错误态），不是占位骨架。",
	scaffoldPrompt:
		"在工作目录根创建单页静态应用：index.html（入口，相对路径引用 styles.css 与 app.js）、styles.css、app.js，" +
		"实现用户需求的全部功能。完成后用 read 重读 index.html 自查所有引用文件存在、路径正确，再用一段话总结交付内容与使用方法。",
	skeletonKey: null,
	enabled: true,
	version: 1,
} as const;

export const FULLSTACK_TEMPLATE_KEY = "fullstack-app";

/**
 * Full-stack delivery contract (specs/zhida/10-features-v2.md §2): the workspace keeps a frontend/
 * directory and a backend/ directory; the backend is a Node process listening on $PORT and exposing
 * /health/live; the platform serves frontend statically and proxies /api/* to the backend both in
 * preview and after publish.
 */
export const FULLSTACK_TEMPLATE = {
	key: FULLSTACK_TEMPLATE_KEY,
	name: "全栈应用（前端 + Node 后端）",
	description:
		"React/原生前端 + 零依赖 Node 后端：前端 frontend/，后端 backend/（监听 PORT、提供 /health/live 与 /api/*），平台托管运行时。",
	category: "fullstack",
	systemPrompt:
		"你是智搭平台的应用生成引擎，为业务用户构建全栈 Web 应用。交付契约：" +
		"(1) 工作目录下必须有两个目录：frontend/（前端）与 backend/（Node 后端服务）；" +
		"(2) backend/ 必须包含 package.json（scripts.start 指向入口，或直接使用 server.js）与后端入口文件；后端只监听 process.env.PORT（默认 3000），不得硬编码端口；" +
		'(3) 后端必须提供 GET /health/live 返回 200 JSON（如 {"ok":true}），业务接口统一放在 /api/* 前缀下；' +
		"(4) 后端优先零依赖（node:http），确需依赖时写入 backend/package.json 的 dependencies，平台会在发布时安装生产依赖；" +
		"(5) 前端 frontend/index.html 为入口，使用相对路径引用资源；需要构建时在 frontend/package.json 提供 build 脚本（Vite），否则按静态文件直接托管；调用后端一律使用同源相对路径 /api/...（预览与发布都由平台反代，不要写死域名或端口）；" +
		"(6) 数据持久化使用 JSON 文件或 SQLite 文件放在 backend/ 目录内（平台保留工作区），不要依赖外部数据库；" +
		"(7) 界面文案使用简体中文，响应式适配桌面与移动端；" +
		"(8) 不要写入工作目录之外的路径，不要创建 .git、node_modules，不要提交密钥；" +
		"(9) 交付必须完整可用（真实交互+示例数据+空态/错误态），不是占位骨架。",
	scaffoldPrompt:
		"在工作目录创建全栈应用：frontend/index.html（入口，可含 styles.css/app.js）+ backend/server.js 与 backend/package.json（零依赖 node:http，" +
		"监听 process.env.PORT，提供 GET /health/live 与 /api/* 业务接口），前端通过相对路径 /api/* 调用后端。" +
		"完成后用 read 重读关键文件自查（端口来自 env、/health/live 存在、前端引用路径正确），再用一段话总结交付内容与使用方法。",
	skeletonKey: null,
	enabled: true,
	version: 1,
} as const;

export const REACT_FULLSTACK_TEMPLATE_KEY = "react-fullstack";

/**
 * v4 skeleton-based full-stack template (specs/zhida/40-fullstack-template.md §1/§2/§3-server-2).
 * The worker seeds packages/platform-worker/skeletons/react-node-sqlite/ (Vite+React18+TS+antd5
 * frontend, Express+TS CJS backend with tsx start / tsc build, SQLite via node:sqlite) into an empty
 * workspace before the first turn; the engine only adds business code on the frozen skeleton.
 */
export const REACT_FULLSTACK_TEMPLATE = {
	key: REACT_FULLSTACK_TEMPLATE_KEY,
	name: "全栈应用（React + Node TS + SQLite）",
	description:
		"前后端一体的完整应用：React 中文界面（antd 组件库）+ Node TypeScript 后端 + SQLite 数据库，" +
		"适合需要数据管理、表单流程和多人使用的业务系统；生成后可直接预览调试、一键发布上线，数据持久保存。",
	category: "fullstack",
	skeletonKey: SKELETON_REACT_NODE_SQLITE,
	systemPrompt:
		"你是智搭平台的全栈应用生成引擎，在平台预置的确定性骨架上为业务用户实现完整可用的全栈应用。\n" +
		"骨架已就绪，其结构与约定已冻结：你只在骨架上补业务代码，不重新搭建工程。\n" +
		"(1) 前端 frontend/：Vite 6 + React 18 + TypeScript + antd 5 + @ant-design/icons + react-router-dom 6 + axios + dayjs；" +
		"入口 src/main.tsx（antd ConfigProvider zhCN），布局与路由在 src/App.tsx，页面在 src/pages/（Home/Tasks 为示范），接口封装在 src/api/（client.ts 已带子路径 baseURL）。\n" +
		'(2) 后端 backend/：Node.js + TypeScript + Express 4，CommonJS（无 "type":"module"）；开发/预览用 tsx src/server.ts（scripts.start），发布由平台 tsc 构建 dist 后 node dist/server.js；' +
		"只监听 process.env.PORT（默认 3000），提供 GET /health/live，业务接口统一挂 /api/*（在 src/routes/ 下逐文件实现并在 server.ts 注册）。\n" +
		"(3) 数据库：SQLite，统一通过 backend/src/db.ts（node:sqlite DatabaseSync）访问；文件为 DATA_DIR/app.db（未设 DATA_DIR 时 backend/data/app.db）；持久化一律用 SQLite，不得引入其他数据库、外部服务或 JSON 文件存储。\n" +
		"(4) 业务代码位置：前端页面写进 frontend/src/pages/ 并在 App.tsx 注册路由与菜单；接口调用写进 frontend/src/api/（复用 client.ts 的 axios 实例，相对路径，不要写死域名/端口）；后端路由写进 backend/src/routes/；建表与改表集中在 backend/src/db.ts。\n" +
		'(5) 禁止重写或"优化"构建配置（vite.config.ts、tsconfig.json、package.json 的 scripts），禁止移动/重命名骨架目录与构建产物结构（frontend/dist、backend/dist、src/server.ts→dist/server.js 入口约定）。\n' +
		"(6) 界面文案一律简体中文，优先使用 antd 组件（表格/表单/弹窗开箱即用），响应式适配桌面与移动端。\n" +
		"(7) 不要写入工作目录之外的路径，不要创建 .git，不要提交密钥。\n" +
		"(8) 交付必须完整可用（真实交互逻辑+示例数据+空态/错误态），不是占位骨架。\n" +
		"(9) 视觉质量是一等需求：先按领域从内置设计系统预设中选定一套视觉方向，改写 frontend/src/styles.css 的 tokens 与 frontend/src/main.tsx 的主题、品牌与布局壳；App.tsx 的侧栏布局与 Home.tsx 的统计卡只是 fallback 示例，不要所有应用都套用同一套蓝色管理员外观，也不要照抄骨架示例页作为业务页。",
	scaffoldPrompt:
		"按用户需求在已就绪的全栈骨架（frontend/ + backend/）上实现业务功能，不要重写骨架结构：\n" +
		"(1) 先定视觉：根据应用领域选择一套设计系统预设（见 AGENTS.md 的设计系统预设），把对应颜色/字体/圆角/阴影 tokens 写入 frontend/src/styles.css、antd 主题写入 frontend/src/main.tsx，并按领域重选布局壳（内容/阅读类可用顶栏或单列，管理类可用紧凑侧栏，数据类可用网格），换成本应用名称与业务导航。\n" +
		"(2) 梳理需求中的数据实体，在 backend/src/db.ts 中建表（包含业务所需的全部字段与必要索引）；与业务无关的 tasks 示例（表/路由/页面）可一并清理。\n" +
		"(3) 在 backend/src/routes/ 下新增业务路由文件（/api/ 前缀；列表分页/创建/更新/删除），并在 backend/src/server.ts 挂载。\n" +
		"(4) 在 frontend/src/api/ 下新增对应 API 模块（复用 client.ts 的 axios 实例，路径与后端 /api 路由一致）。\n" +
		"(5) 在 frontend/src/pages/ 下新增业务页面并完成真实交互、加载/空态/错误态与窄屏适配；在 App.tsx 注册路由与菜单，文案中文。Tasks.tsx 仅是工程写法示例（Table+Modal+Popconfirm），禁止直接照抄其布局与视觉作为业务页面风格。\n" +
		"(6) 完成后自查：用 read 重读关键文件（db.ts、新增 routes、api 模块、pages、App.tsx、styles.css）；核对后端 /api 路由与前端调用的路径/方法/字段一一对应；核对 db.ts 建表包含页面与接口所需字段；确认未改动 vite/tsconfig/package.json scripts 与产物结构。\n" +
		"(7) 最后用一段话总结交付内容：实现的功能、数据表结构、页面与接口清单、使用方法。",
	enabled: true,
	version: 2,
} as const;

export interface BuiltinTemplateSpec {
	key: string;
	name: string;
	description: string;
	category: string;
	systemPrompt: string;
	scaffoldPrompt: string;
	skeletonKey: string | null;
	enabled: boolean;
	version: number;
}

function variantTemplate(input: {
	key: string;
	name: string;
	description: string;
	category: "design" | "domain";
	presetId: string;
	presetName: string;
	direction: string;
	referenceTemplate: string;
	domainGuide: string;
}): BuiltinTemplateSpec {
	return {
		key: input.key,
		name: input.name,
		description: input.description,
		category: input.category,
		systemPrompt:
			`${REACT_FULLSTACK_TEMPLATE.systemPrompt}\n` +
			`(10) 本项目固定采用「${input.presetName}」视觉方向（design preset: ${input.presetId}）：${input.direction}。` +
			`先读取工作区 .pi-agent/design-presets/${input.presetId}.md 与参考模板 .pi-agent/design-templates/${input.referenceTemplate}/ 的主文件，` +
			"把其中的布局结构、排版层级、间距节奏与配色 tokens 落地到 frontend/src/styles.css 与 frontend/src/main.tsx；不要退回默认蓝色管理员模板。",
		scaffoldPrompt:
			`${REACT_FULLSTACK_TEMPLATE.scaffoldPrompt}\n` +
			`(8) 模板已指定视觉与布局方向：${input.presetName}（${input.presetId}）。开始编码前先读取 .pi-agent/design-presets/${input.presetId}.md 和 .pi-agent/design-templates/${input.referenceTemplate}/ 主文件，` +
			`按其中的页面骨架、字阶、间距与组件层级实现后再写业务；${input.domainGuide}`,
		skeletonKey: SKELETON_REACT_NODE_SQLITE,
		enabled: true,
		version: 1,
	};
}

/** Design-direction templates: each pins one visual system + layout archetype + reference template. */
const DESIGN_VARIANT_TEMPLATES: readonly BuiltinTemplateSpec[] = [
	variantTemplate({
		key: "react-design-editorial",
		name: "编辑纸感 · 内容/文档",
		description:
			"暖白纸底、衬线标题、单列阅读与清晰目录层级的编辑风；适合文档知识库、会议纪要、写作、内容阅读类应用（react-fullstack 骨架 + editorial-paper 设计方向，参考 clean-blog）。",
		category: "design",
		presetId: "editorial-paper",
		presetName: "编辑纸感",
		direction:
			"顶栏或窄导航 + 单列阅读区（正文 760–860px），衬线大标题（Noto Serif SC / Songti）+ 无衬线正文，暖纸底 #f5f4ed + 陶土橙强调 #c96442 + 细描边 + 极少阴影，用分隔线/目录/摘要组织信息。",
		referenceTemplate: "clean-blog",
		domainGuide: "优先采用摘要 + 正文阅读的排版结构，长文本注意行宽与行高。",
	}),
	variantTemplate({
		key: "react-design-precise-ops",
		name: "精密运营 · 后台管理",
		description:
			"中性灰底 + 白色面板、紧凑信息密度、分组侧栏与统一筛选/操作区；适合 CRM、工单、库存、排班等管理效率工具（precise-ops 设计方向，参考 shadcn-dashboard）。",
		category: "design",
		presetId: "precise-ops",
		presetName: "精密运营",
		direction:
			"紧凑侧栏 + 页级工具栏 + 高密度表格/列表，13–14px 正文；Stripe 式明亮留白：白底 + 浅蓝灰描边 + 单一靛蓝强调 #533afd + 极轻阴影，主色只用于主操作与选中态，状态用低饱和标签。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide: "列表页用统一筛选栏 + 表格 + 批量操作，不要堆叠无意义统计卡。",
	}),
	variantTemplate({
		key: "react-design-analytics",
		name: "深色数据台 · 监控分析",
		description:
			"深色画布、网格化指标卡与清晰数字层级；适合数据看板、监控大盘、日志告警、经营分析类应用（analytics-dark 设计方向，参考 shadcn-dashboard）。",
		category: "design",
		presetId: "analytics-dark",
		presetName: "深色数据台",
		direction:
			"Linear 式深黑画布 #08090a + 略亮面板 #141516 + 1px 白描边，等宽数字与单一靛蓝强调 #5e6ad2，指标网格 + 图表区 + 紧凑列表；极克制微光，避免霓虹发光。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide: "图表使用原生 SVG/CSS 实现，不新增前端依赖；关键指标首屏可见。",
	}),
	variantTemplate({
		key: "react-design-warm",
		name: "温暖生活 · 消费内容",
		description:
			"暖白底、大圆角、柔和阴影与清晰主题区；适合菜谱、预约、社区、打卡、生活记录等面向终端用户的应用（consumer-warm 设计方向，参考 business-casual）。",
		category: "design",
		presetId: "consumer-warm",
		presetName: "温暖生活",
		direction:
			"奶油暖底 #f7f4ee + 深绿强调 #00754a + 衬线大标题；移动优先的居中卡片流或双列卡片，大圆角 16px、充足留白与明确主操作；不要用后台表格作为首页主体。",
		referenceTemplate: "business-casual",
		domainGuide: "首页突出主题区/今日推荐/主操作，卡片信息简洁且有真实内容。",
	}),
	variantTemplate({
		key: "react-design-ink",
		name: "极简墨线 · 个人工具",
		description:
			"黑白灰为主、排版驱动、细分隔线与克制交互；适合待办、笔记、习惯、个人效率等专注型工具（minimal-ink 设计方向，参考 clean-blog 的排版节奏）。",
		category: "design",
		presetId: "minimal-ink",
		presetName: "极简墨线",
		direction:
			"Notion 式纸白极简 + 窄侧栏或单列居中，黑白灰 + 单一克制蓝 #0075de，细描边、无阴影或极轻阴影，靠字号阶梯与留白分层，交互反馈克制明确。",
		referenceTemplate: "clean-blog",
		domainGuide: "优先列表/编辑器/命令面板式信息组织，减少卡片与装饰元素。",
	}),
	variantTemplate({
		key: "react-design-vibrant",
		name: "明快产品 · 协作 SaaS",
		description:
			"明亮中性底 + 鲜明主色 + 卡片化工作区与统一图标语言；适合项目协作、运营活动、轻量 SaaS 等需要品牌感的工作台（vibrant-product 设计方向，参考 creative + shadcn-dashboard）。",
		category: "design",
		presetId: "vibrant-product",
		presetName: "明快产品",
		direction:
			"顶栏或侧栏 + 卡片化工作区，明亮底色 + 单一靛蓝强调 #4f46e5 + 轻盈分层阴影 + 清晰分组标题，圆角 14px。",
		referenceTemplate: "creative",
		domainGuide: "用统一图标与标签语言强化品牌感，避免全紫色模板感与过度装饰。",
	}),
];

/** Domain starter templates combining a concrete business scenario with a tailored visual/layout direction. */
const DOMAIN_VARIANT_TEMPLATES: readonly BuiltinTemplateSpec[] = [
	variantTemplate({
		key: "react-domain-kanban",
		name: "任务项目 · 看板协作",
		description:
			"面向项目/任务协作：项目空间、看板列（待办/进行中/已完成）、任务卡片、负责人/优先级/截止时间与动态；明快产品视觉方向（参考 shadcn-dashboard）。",
		category: "domain",
		presetId: "vibrant-product",
		presetName: "明快产品",
		direction: "顶部项目切换 + 工具栏 + 横向看板列（窄屏可横向滚动或切列表视图），任务卡片信息克制清晰。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide: "默认实现项目/任务/成员等实体与看板+列表两种视图，支持创建、拖拽/移动状态或快捷状态切换、筛选搜索。",
	}),
	variantTemplate({
		key: "react-domain-crm",
		name: "客户订单 · 销售管理",
		description:
			"面向客户与订单管理：客户档案、跟进记录、订单/合同、状态推进与销售概览；精密运营视觉方向（参考 shadcn-dashboard）。",
		category: "domain",
		presetId: "precise-ops",
		presetName: "精密运营",
		direction: "侧栏分组（客户/订单/概览）+ 高密度列表与筛选工具栏 + master-detail 详情区，紧凑专业。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide: "默认实现客户/订单/跟进记录实体，列表支持关键字/状态筛选，详情页展示关联订单与跟进时间线。",
	}),
	variantTemplate({
		key: "react-domain-knowledge",
		name: "会议纪要 · 文档知识库",
		description:
			"面向会议纪要与知识库：文档/纪要列表、标签分类、正文阅读/编辑、待办提取与全文搜索；编辑纸感视觉方向（参考 clean-blog）。",
		category: "domain",
		presetId: "editorial-paper",
		presetName: "编辑纸感",
		direction: "顶栏 + 单列阅读版式（可选左侧目录），衬线标题、舒适行宽与留白，列表用摘要 + 标签 + 时间组织。",
		referenceTemplate: "clean-blog",
		domainGuide: "默认实现文档/会议/标签/待办实体，提供阅读页与编辑页、搜索与标签筛选。",
	}),
	variantTemplate({
		key: "react-domain-dashboard",
		name: "经营数据 · 指标看板",
		description:
			"面向经营分析与数据监控：核心指标卡、趋势图（SVG/CSS 实现）、维度筛选、异常提醒与报表列表；深色数据台视觉方向（参考 shadcn-dashboard）。",
		category: "domain",
		presetId: "analytics-dark",
		presetName: "深色数据台",
		direction: "深色数据台 + 指标网格 + 趋势图区域 + 提醒/明细列表，数字等宽对齐、对比清晰。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide: "指标/记录/提醒等实体落入 SQLite，支持时间范围或分类筛选；图表不得引入新的第三方依赖。",
	}),
	variantTemplate({
		key: "react-domain-shop",
		name: "商品目录 · 轻电商/菜谱",
		description:
			"面向商品或菜谱展示：分类筛选、卡片网格、详情页、收藏/购物车或清单、后台维护；温暖生活视觉方向（参考 business-casual）。",
		category: "domain",
		presetId: "consumer-warm",
		presetName: "温暖生活",
		direction: "移动优先卡片网格 + 清晰分类标签 + 详情页图文版式，大圆角与暖色强调，首屏突出主题与主操作。",
		referenceTemplate: "business-casual",
		domainGuide: "默认实现商品/分类/收藏或清单实体，支持分类与关键字筛选、详情与维护页面。",
	}),
	variantTemplate({
		key: "react-domain-booking",
		name: "预约排班 · 门店服务",
		description:
			"面向预约与服务排班：服务项目、可约时段、客户预约、每日排班视图与状态流转；极简墨线视觉方向（参考 clean-blog 的排版节奏）。",
		category: "domain",
		presetId: "minimal-ink",
		presetName: "极简墨线",
		direction: "极简排版 + 清晰的日期/时段选择与当日列表，黑白灰为主 + 单一强调色。",
		referenceTemplate: "clean-blog",
		domainGuide: "默认实现服务/时段/预约实体，提供按时段选择预约与按日查看安排的视图，校验时间冲突。",
	}),
];

/** Frontend component-library facts for skeleton variants (Shadcn UI / HeroUI 2). */
const COMPONENT_LIBRARY_PRESETS = {
	shadcn: {
		skeletonKey: SKELETON_REACT_NODE_SQLITE_SHADCN,
		label: "Shadcn UI",
		stack: "Tailwind CSS v4 + Shadcn UI（Radix UI 原语；已内置 src/components/ui 下的 Button / Card / Dialog / Select / Table / Input / Textarea / Label / Badge / Skeleton，@ 别名指向 src/）",
		components:
			"Button / Card / Dialog / Select / Table / Input / Textarea / Label / Badge / Skeleton（统一从 src/components/ui 引入；缺的组件按 CVA + cn 风格自建）",
		themeGuide:
			"把设计预设 tokens 映射到 frontend/src/styles.css 的 Shadcn CSS 变量（--background / --foreground / --primary / --secondary / --muted / --border / --radius 等）并保留 @theme inline 语义类；页面用 bg-background / text-foreground / border-border / bg-primary 等语义类与 src/components/ui 组件，不要改 main.tsx",
		forbid:
			"禁止引入 antd 或其他 UI 组件库、禁止新增未安装的第三方依赖（Tailwind、Radix、CVA、clsx、tailwind-merge、lucide-react 已安装可直接用）",
	},
	heroui: {
		skeletonKey: SKELETON_REACT_NODE_SQLITE_HEROUI,
		label: "HeroUI 2",
		stack: "Tailwind CSS v4 + HeroUI 2（@heroui/react + @heroui/theme + framer-motion；HeroUIProvider 已在 main.tsx 挂载，hero.ts 为 Tailwind 插件；@ 别名指向 src/）",
		components:
			"HeroUI 组件（Button / Card / CardHeader / CardBody / Input / Textarea / Select / SelectItem / Table / Modal / Chip / Skeleton / Divider 等，统一从 @heroui/react 引入）",
		themeGuide:
			"通过 @heroui/react 组件 props（color / variant / radius / shadow）与 Tailwind class 统一视觉，并改写 frontend/src/styles.css 的 --app-* 变量；不要修改 hero.ts 或 main.tsx 的 HeroUIProvider",
		forbid:
			"禁止引入 antd 或其他 UI 组件库、禁止新增未安装的第三方依赖；按钮必须用 HeroUI Button（onPress 而非 onClick）",
	},
} as const;

type ComponentLibraryKey = keyof typeof COMPONENT_LIBRARY_PRESETS;

function libraryTemplate(input: {
	key: string;
	name: string;
	description: string;
	category: ComponentLibraryKey;
	presetId: string;
	presetName: string;
	direction: string;
	referenceTemplate: string;
	domainGuide: string;
}): BuiltinTemplateSpec {
	const lib = COMPONENT_LIBRARY_PRESETS[input.category];
	return {
		key: input.key,
		name: input.name,
		description: input.description,
		category: input.category,
		systemPrompt:
			"你是智搭平台的全栈应用生成引擎，在平台预置的确定性骨架上为业务用户实现完整可用的全栈应用。\n" +
			"骨架已就绪，其结构与约定已冻结：你只在骨架上补业务代码，不重新搭建工程。\n" +
			`(1) 前端 frontend/：Vite 6 + React 18 + TypeScript + ${lib.stack}；` +
			"入口 src/main.tsx（HashRouter），布局与路由在 src/App.tsx，页面在 src/pages/（Home/Tasks 为示范），接口封装在 src/api/（client.ts 已带子路径 baseURL）。\n" +
			'(2) 后端 backend/：Node.js + TypeScript + Express 4，CommonJS（无 "type":"module"）；开发/预览用 tsx src/server.ts，发布由平台 tsc 构建 dist 后 node dist/server.js；' +
			"只监听 process.env.PORT（默认 3000），提供 GET /health/live，业务接口统一挂 /api/*（在 src/routes/ 下逐文件实现并在 server.ts 注册）。\n" +
			"(3) 数据库：SQLite，统一通过 backend/src/db.ts（node:sqlite DatabaseSync）访问；文件为 DATA_DIR/app.db（未设 DATA_DIR 时 backend/data/app.db）；持久化一律用 SQLite，不得引入其他数据库、外部服务或 JSON 文件存储。\n" +
			"(4) 业务代码位置：前端页面写进 frontend/src/pages/ 并在 App.tsx 注册路由与导航；接口调用写进 frontend/src/api/（复用 client.ts 的 axios 实例）；后端路由写进 backend/src/routes/；建表与改表集中在 backend/src/db.ts。\n" +
			'(5) 禁止重写或"优化"构建配置（vite.config.ts、hero.ts（如有）、tsconfig.json、package.json 的 scripts），禁止移动/重命名骨架目录与构建产物结构（frontend/dist、backend/dist、src/server.ts→dist/server.js）。\n' +
			`(6) 界面文案一律简体中文，组件库固定为 ${lib.label}（已安装 ${lib.components}），${lib.forbid}；响应式适配桌面与移动端。\n` +
			"(7) 不要写入工作目录之外的路径，不要创建 .git，不要提交密钥。\n" +
			"(8) 交付必须完整可用（真实交互逻辑+示例数据+空态/错误态），不是占位骨架。\n" +
			`(9) 视觉质量是一等需求：本项目固定采用「${input.presetName}」视觉方向（design preset: ${input.presetId}）：${input.direction}。` +
			`先读取工作区 .pi-agent/design-presets/${input.presetId}.md 与参考模板 .pi-agent/design-templates/${input.referenceTemplate}/ 主文件；` +
			`${lib.themeGuide}；按领域重选布局壳，换成本应用名称与业务导航，不要退回骨架默认外观。`,
		scaffoldPrompt:
			"按用户需求在已就绪的全栈骨架（frontend/ + backend/）上实现业务功能，不要重写骨架结构：\n" +
			`(1) 先定视觉：本项目组件库为 ${lib.label}，${lib.themeGuide}；按领域重选布局壳（内容/阅读类可用顶栏或单列，管理类可用紧凑侧栏，数据类可用网格），换成本应用名称与业务导航。\n` +
			"(2) 梳理需求中的数据实体，在 backend/src/db.ts 中建表（包含业务所需的全部字段与必要索引）；与业务无关的 tasks 示例（表/路由/页面）可一并清理。\n" +
			"(3) 在 backend/src/routes/ 下新增业务路由文件（/api/ 前缀；列表分页/创建/更新/删除），并在 backend/src/server.ts 挂载。\n" +
			"(4) 在 frontend/src/api/ 下新增对应 API 模块（复用 client.ts 的 axios 实例，路径与后端 /api 路由一致）。\n" +
			`(5) 在 frontend/src/pages/ 下新增业务页面并完成真实交互、加载/空态/错误态与窄屏适配；在 App.tsx 注册路由与导航，文案中文。Tasks.tsx 仅是工程写法示例，${lib.forbid}，也不要照抄其默认布局与视觉作为业务页面风格。\n` +
			"(6) 完成后自查：重读关键文件（db.ts、新增 routes、api 模块、pages、App.tsx、styles.css）；核对后端 /api 路由与前端调用的路径/方法/字段一一对应；确认未改动冻结配置与产物结构。\n" +
			`(7) 模板已指定视觉与布局方向：${input.presetName}（${input.presetId}）。开始编码前先读取 .pi-agent/design-presets/${input.presetId}.md 和 .pi-agent/design-templates/${input.referenceTemplate}/ 主文件，按其中的页面骨架、字阶、间距与组件层级实现后再写业务；${input.domainGuide}。\n` +
			"(8) 最后用一段话总结交付内容：实现的功能、数据表结构、页面与接口清单、使用方法。",
		skeletonKey: lib.skeletonKey,
		enabled: true,
		version: 1,
	};
}

/** Component-library templates: real skeleton variants using Shadcn UI (Radix) or HeroUI 2 on the same Express+SQLite backend. */
const LIBRARY_VARIANT_TEMPLATES: readonly BuiltinTemplateSpec[] = [
	libraryTemplate({
		key: "react-shadcn-admin",
		name: "Shadcn UI · 精密后台",
		description:
			"Shadcn UI 中性黑白体系：侧栏导航 + 高密度表格 + Dialog 表单；适合 CRM、工单、客户、库存等管理效率工具（Shadcn 骨架 + shadcn-neutral，参考 shadcn-dashboard）。",
		category: "shadcn",
		presetId: "shadcn-neutral",
		presetName: "Shadcn 中性",
		direction:
			"白卡片 + zinc 细描边 + 墨黑主按钮，侧栏导航 + 页级操作区 + Table + Dialog 表单；状态用低饱和 Badge，桌面内容宽度 1200–1440，窄屏单列。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide: "默认实现核心业务实体的列表/新建/编辑/删除/筛选，表单用 Dialog + Select + Input，空态与加载骨架完整",
	}),
	libraryTemplate({
		key: "react-shadcn-dashboard",
		name: "Shadcn UI · 数据看板",
		description:
			"Shadcn UI 浅色数据工作台：核心指标卡 + 趋势图（原生 SVG/CSS）+ 明细表；适合经营分析、项目进度、运营数据看板（Shadcn 骨架 + shadcn-neutral）。",
		category: "shadcn",
		presetId: "shadcn-neutral",
		presetName: "Shadcn 中性",
		direction:
			"顶部标题与时间范围切换 + 指标卡网格 + 趋势图区域 + 明细/异常列表；黑白灰为主，图表只用单一强调色，数字等宽对齐。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide:
			"默认实现 4–6 个核心指标卡、1–2 张趋势图与维度筛选、明细或异常列表；图表用原生 SVG/CSS 实现，不新增依赖",
	}),
	libraryTemplate({
		key: "react-shadcn-flow",
		name: "Shadcn UI · 审批/任务流",
		description:
			"Shadcn UI 列表 + 状态流转 + Dialog 表单的业务流应用；适合审批、工单流转、内容发布、记录管理（Shadcn 骨架 + shadcn-neutral）。",
		category: "shadcn",
		presetId: "shadcn-neutral",
		presetName: "Shadcn 中性",
		direction:
			"单列或双列卡片流 + 状态 Badge 与时间线，主要操作在页头右侧；Dialog 完成新建/审批，空态与加载骨架清晰。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide: "默认实现业务实体 + 状态流转 + 详情查看与备注/审批记录，状态变更用明确按钮并反馈结果",
	}),
	libraryTemplate({
		key: "react-heroui-workspace",
		name: "HeroUI · 协作工作台",
		description:
			"HeroUI 圆角卡片与柔和阴影的现代协作工作台：导航 + 指标卡 + 项目/任务卡片；适合团队协作、项目跟进、运营工作台（HeroUI 骨架 + heroui-modern，参考 shadcn-dashboard）。",
		category: "heroui",
		presetId: "heroui-modern",
		presetName: "HeroUI 现代",
		direction:
			"侧栏/顶栏 + 大圆角卡片与 Chip 状态，主色 #006fee，留白充足，Button / Card / Table / Modal 统一输出柔和现代感。",
		referenceTemplate: "shadcn-dashboard",
		domainGuide: "默认实现项目/任务/成员实体与卡片或看板视图，支持新建、状态切换、筛选搜索",
	}),
	libraryTemplate({
		key: "react-heroui-shop",
		name: "HeroUI · 消费/内容目录",
		description:
			"HeroUI 大圆角卡片与直观主操作的消费内容应用：主题区 + 内容/商品卡片流 + 详情与收藏；适合菜谱、商品目录、活动、社区内容（HeroUI 骨架 + heroui-modern，参考 business-casual）。",
		category: "heroui",
		presetId: "heroui-modern",
		presetName: "HeroUI 现代",
		direction:
			"顶部品牌与搜索 + 主题 Hero + Card 卡片网格 + 明确主操作，移动优先、卡片间距 16–24px，Chip 标签与柔和阴影。",
		referenceTemplate: "business-casual",
		domainGuide: "默认实现内容/商品实体与分类筛选、详情弹窗或详情页、收藏/报名等主操作；不要用后台表格作为首页主体",
	}),
	libraryTemplate({
		key: "react-heroui-booking",
		name: "HeroUI · 预约/登记表单",
		description:
			"HeroUI 柔和卡片 + 弹窗表单的预约与登记类应用：时段/服务选择、预约列表与状态跟进；适合门店预约、活动报名、服务登记（HeroUI 骨架 + heroui-modern，参考 business-casual）。",
		category: "heroui",
		presetId: "heroui-modern",
		presetName: "HeroUI 现代",
		direction:
			"双列布局（左服务/时段选择，右预约摘要）+ Chip 状态 + Modal 表单，主色 #006fee，圆角 16px，移动端单列。",
		referenceTemplate: "business-casual",
		domainGuide:
			"默认实现服务项目/时段/预约记录实体，支持选择时段、填写信息提交、取消/完成状态更新，表单校验与空态完整",
	}),
];

/** All built-in templates seeded per key (existing installs upgrade stale rows via upgradeBuiltinTemplates). */
export const BUILTIN_TEMPLATES: readonly BuiltinTemplateSpec[] = [
	DEFAULT_TEMPLATE,
	FULLSTACK_TEMPLATE,
	REACT_FULLSTACK_TEMPLATE,
	...DESIGN_VARIANT_TEMPLATES,
	...DOMAIN_VARIANT_TEMPLATES,
	...LIBRARY_VARIANT_TEMPLATES,
];

export interface SeedLog {
	info(message: string, ...args: unknown[]): void;
	warn(message: string, ...args: unknown[]): void;
	error(message: string, ...args: unknown[]): void;
}

/**
 * Bootstrap admin: created only when nb_users is empty AND BOOTSTRAP_ADMIN_PASSWORD is set.
 * Frozen rule: NODE_ENV=production with an empty password logs and exits with code 1.
 *
 * The insert is conflict-safe because several api replicas run this concurrently on a rolling
 * deploy: the emptiness check is only a fast path, and the UNIQUE(username) arbiter decides the
 * winner. Without onConflictDoNothing the loser raised 23505, which propagated to the boot catch
 * and exited the replica — a guaranteed CrashLoopBackOff round on every fresh multi-replica install.
 */
export async function seedBootstrapAdmin(db: Db, config: ServerConfig, log: SeedLog): Promise<void> {
	const [{ count }] = await db.select({ count: sql<number>`count(*)::int` }).from(users);
	if ((count ?? 0) > 0) return;
	if (config.bootstrapAdminPassword === null) {
		if (config.nodeEnv === "production") {
			log.error(
				"BOOTSTRAP_ADMIN_PASSWORD is required for the first boot in production (nb_users is empty); exiting",
			);
			process.exit(1);
		}
		log.warn(
			`BOOTSTRAP_ADMIN_PASSWORD is not set; skipping bootstrap admin "${config.bootstrapAdminUsername}" ` +
				"(register the first user via POST /api/v1/auth/register while registration is enabled)",
		);
		return;
	}
	const inserted = await db
		.insert(users)
		.values({
			id: uuidv7(),
			username: config.bootstrapAdminUsername,
			passwordHash: await hashPassword(config.bootstrapAdminPassword),
			displayName: "Administrator",
			role: ROLE_ADMIN,
			status: "active",
			createdAt: new Date(),
			updatedAt: new Date(),
		})
		.onConflictDoNothing({ target: users.username })
		.returning({ id: users.id });
	if (inserted.length === 0) {
		log.info(`bootstrap admin "${config.bootstrapAdminUsername}" already created by a concurrent replica`);
		return;
	}
	log.info(`bootstrap admin "${config.bootstrapAdminUsername}" created from BOOTSTRAP_ADMIN_*`);
}

/**
 * Effective first-boot settings (40-fullstack-template.md §3-server-3). The frozen shared
 * DEFAULT_SETTINGS still carries default_template_key "web-app"; NEW installs default to the
 * full-stack skeleton template instead. Only the seeded value is overridden here: seedSettings
 * inserts per key with onConflictDoNothing, so EXISTING installs keep their stored value and
 * switch via the admin console (PUT /admin/settings) or at integration time.
 *
 * generation_model_source is seeded from the legacy NB_MODEL_PRIORITY env (gateway → admin) so an
 * upgraded deployment that pinned the gateway priority keeps its behaviour; after the first boot the
 * admin console switch is authoritative and the env is no longer read.
 */
function seedSettingsValues(env: NodeJS.ProcessEnv): PlatformSettings {
	return {
		...DEFAULT_SETTINGS,
		default_template_key: REACT_FULLSTACK_TEMPLATE_KEY,
		generation_model_source:
			env.NB_MODEL_PRIORITY?.trim() === "gateway" ? "admin" : DEFAULT_SETTINGS.generation_model_source,
	};
}

export async function seedSettings(db: Db, env: NodeJS.ProcessEnv = process.env): Promise<void> {
	const values = SETTINGS_KEYS.map((key: SettingsKey) => ({
		key,
		value: seedSettingsValues(env)[key],
		updatedBy: null,
		updatedAt: new Date(),
	}));
	await db.insert(settingsTable).values(values).onConflictDoNothing();
}

/**
 * 注册通道默认关闭的存量收敛：仅把“从未被管理台显式设置过”（updated_by IS NULL）且仍为种子
 * 默认 true 的 registration_enabled 置为 false。幂等（置 false 后不再命中）；管理台显式开启
 * （updated_by 非空）的选择永远不被覆盖。多副本并发启动时行锁串行化，败者无操作。
 */
export async function closeSeededRegistration(db: Db): Promise<void> {
	await db
		.update(settingsTable)
		.set({ value: false, updatedAt: new Date() })
		.where(
			and(
				eq(settingsTable.key, "registration_enabled"),
				isNull(settingsTable.updatedBy),
				sql`${settingsTable.value} = 'true'::jsonb`,
			),
		);
}

/** Insert any missing built-in template (per key); existing rows are never overwritten. */
export async function seedDefaultTemplate(db: Db): Promise<void> {
	for (const template of BUILTIN_TEMPLATES) {
		await db
			.insert(templates)
			.values({
				id: uuidv7(),
				key: template.key,
				name: template.name,
				description: template.description,
				category: template.category,
				systemPrompt: template.systemPrompt,
				scaffoldPrompt: template.scaffoldPrompt,
				skeletonKey: template.skeletonKey,
				enabled: template.enabled,
				version: template.version,
				createdAt: new Date(),
				updatedAt: new Date(),
			})
			.onConflictDoNothing({ target: templates.key });
	}
}

/**
 * Upgrade built-in templates when their code-managed version increased. Admin edits bump version on
 * write, so a row with version >= builtin.version (or any non-builtin higher version) is never
 * overwritten: only stale seeded rows (version < builtin.version) receive the new built-in text.
 */
export async function upgradeBuiltinTemplates(db: Db): Promise<void> {
	for (const template of BUILTIN_TEMPLATES) {
		const [existing] = await db.select().from(templates).where(eq(templates.key, template.key)).limit(1);
		if (existing === undefined || existing.version >= template.version) continue;
		await db
			.update(templates)
			.set({
				name: template.name,
				description: template.description,
				category: template.category,
				systemPrompt: template.systemPrompt,
				scaffoldPrompt: template.scaffoldPrompt,
				skeletonKey: template.skeletonKey,
				enabled: template.enabled,
				version: template.version,
				updatedAt: new Date(),
			})
			.where(eq(templates.key, template.key));
	}
}

export async function seed(db: Db, config: ServerConfig, log: SeedLog): Promise<void> {
	await seedBootstrapAdmin(db, config, log);
	await seedSettings(db);
	await closeSeededRegistration(db);
	await seedDefaultTemplate(db);
	await upgradeBuiltinTemplates(db);
}
