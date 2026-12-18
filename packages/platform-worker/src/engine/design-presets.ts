// 前端视觉设计系统预设：给模型可落地的视觉方向（成套 tokens + 布局原型 + 组件语言），
// 替代"自由发挥"和动辄数十 KB 的抽象规则。目录在 AGENTS.md 中简要注入，完整预设物化到
// 工作区 .pi-agent/design-presets/ 供按需读取；目标是每次生成先选一套贴合领域的方案再写页面。
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

// src/engine and dist/engine both resolve bundled design references from the package root.
const BUNDLED_DESIGN_TEMPLATES_DIR = fileURLToPath(new URL("../../design-templates/", import.meta.url));

export interface DesignPreset {
	id: string;
	name: string;
	/** 适合的应用领域。 */
	bestFor: string;
	/** 布局原型与关键视觉特征（3-5 条）。 */
	layoutAndSignature: readonly string[];
	/** 直接可写入 frontend/src/styles.css 的令牌建议（可按领域微调）。 */
	tokensCss: string;
	/** antd ConfigProvider theme.token/组件建议。 */
	antdThemeHint: string;
}

export const DESIGN_PRESETS: readonly DesignPreset[] = [
	{
		id: "editorial-paper",
		name: "编辑纸感（Editorial Paper）",
		bestFor: "会议纪要、文档知识库、内容阅读、写作、审批流",
		layoutAndSignature: [
			"顶栏 + 单列阅读区（正文最大宽度 760–860px），不要侧栏 + 统计卡仪表盘",
			"衬线大标题（Noto Serif SC / Songti / Georgia）+ 无衬线正文，标题行高 1.15–1.3",
			"暖纸底 #f5f4ed + 陶土橙强调色 #c96442 + 细描边 + 12px 圆角，几乎无阴影",
			"用分隔线、标签、留白形成层级；时间线/目录/摘要卡作为信息组织手段",
		],
		tokensCss: `:root {
  --app-bg: #f5f4ed;
  --app-surface: #faf9f5;
  --app-border: #e2dfd5;
  --app-border-soft: #ebe9e0;
  --app-text-1: #141413;
  --app-text-2: #3d3d3a;
  --app-text-3: #5e5d59;
  --app-accent: #c96442;
  --app-accent-weak: rgba(201, 100, 66, 0.1);
  --app-success: #2f7a4f;
  --app-warning: #a15c1a;
  --app-danger: #b5483d;
  --app-radius: 12px;
  --app-shadow: 0 1px 2px rgba(20, 20, 19, 0.04);
  --app-font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
  --app-font-heading: "Noto Serif SC", Georgia, "Songti SC", "STSong", "SimSun", serif;
}`,
		antdThemeHint:
			"colorPrimary 用陶土橙 #c96442，borderRadius 12，colorBgLayout 用 --app-bg，colorBgContainer 用 --app-surface，fontFamily 用正文栈；标题衬线字用 --app-font-heading，Table 表头浅纸色、边框收敛。",
	},
	{
		id: "precise-ops",
		name: "精密运营（Precise Ops）",
		bestFor: "后台管理、CRM、工单、库存、排班等效率工具",
		layoutAndSignature: [
			"左侧 200–228px 导航（或紧凑顶栏）+ 顶部页级操作区，内容区最大宽度 1280–1440",
			"13–14px 高信息密度表格/列表；筛选、搜索、批量操作放在同一工具栏，减少卡片堆叠",
			"Stripe 式明亮留白：白底 #ffffff / 背景 #f6f9fc + 浅蓝灰描边 #e5edf5 + 单一靛蓝强调 #533afd + 极轻阴影",
			"状态用低饱和标签/圆点表达；关键数字用等宽数字与紧凑指标条（不要大号营销标题）",
		],
		tokensCss: `:root {
  --app-bg: #f6f9fc;
  --app-surface: #ffffff;
  --app-border: #e5edf5;
  --app-border-soft: #eef3f9;
  --app-text-1: #061b31;
  --app-text-2: #273951;
  --app-text-3: #64748d;
  --app-accent: #533afd;
  --app-accent-weak: rgba(83, 58, 253, 0.08);
  --app-success: #0f7b5f;
  --app-warning: #a15c00;
  --app-danger: #c53030;
  --app-radius: 8px;
  --app-shadow: 0 1px 2px rgba(6, 27, 49, 0.04), 0 8px 24px rgba(6, 27, 49, 0.04);
  --app-font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
}`,
		antdThemeHint:
			"colorPrimary #533afd，borderRadius 8，colorBgLayout #f6f9fc，colorBgContainer #ffffff，colorBorder #e5edf5，Table headerBg #f8fbfe，size 偏 small/compact，Menu itemBorderRadius 6。",
	},
	{
		id: "analytics-dark",
		name: "深色数据台（Analytics Dark）",
		bestFor: "监控大盘、指标分析、日志/告警、实时数据类工具",
		layoutAndSignature: [
			"深色画布 + 顶栏或极窄侧栏，主区域网格化组织指标卡与图表区（2–3 列自适应）",
			"Linear 式深黑 #08090a + 略亮面板 #141516 + 1px 白描边（rgba(255,255,255,.08)）+ 单一靛蓝强调 #5e6ad2",
			"数字用 tabular-nums、等宽对齐，状态用亮色小圆点 + 文本；极克制微光，不要霓虹发光",
			"图表/趋势区留足呼吸感；空态与加载用骨架块，不闪烁",
		],
		tokensCss: `:root {
  --app-bg: #08090a;
  --app-surface: #141516;
  --app-surface-2: #1c1d20;
  --app-border: rgba(255, 255, 255, 0.1);
  --app-border-soft: rgba(255, 255, 255, 0.06);
  --app-text-1: #f7f8f8;
  --app-text-2: #d0d6e0;
  --app-text-3: #8a8f98;
  --app-accent: #5e6ad2;
  --app-accent-weak: rgba(94, 106, 210, 0.16);
  --app-success: #4ade80;
  --app-warning: #fbbf24;
  --app-danger: #f87171;
  --app-radius: 12px;
  --app-shadow: 0 8px 30px rgba(0, 0, 0, 0.35);
  --app-font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
}`,
		antdThemeHint:
			'可给 ConfigProvider 传 theme.algorithm = theme.darkAlgorithm（import { theme } from "antd"），colorPrimary #5e6ad2，colorBgContainer #141516，colorBgLayout #08090a，colorBorder rgba(255,255,255,.1)。',
	},
	{
		id: "consumer-warm",
		name: "温暖生活（Consumer Warm）",
		bestFor: "菜谱、健身、旅行、社区、生活记录、轻电商等面向终端用户的应用",
		layoutAndSignature: [
			"移动优先的单列 / 居中双列卡片流，顶部品牌区 + 底部或顶部主操作",
			"奶油暖底 #f7f4ee + 深绿强调 #00754a + 衬线大标题，大圆角 16px、柔和阴影、留白充足",
			"首屏有明确的主题区/今日推荐/主操作，而不是表格",
			"图标与标签统一圆润风格；图片用真实主题插图或 CSS 插画占位，不堆渐变球",
		],
		tokensCss: `:root {
  --app-bg: #f7f4ee;
  --app-surface: #ffffff;
  --app-border: #e3ddd1;
  --app-border-soft: #ede8df;
  --app-text-1: #1d1d1b;
  --app-text-2: #4b4b45;
  --app-text-3: #7b786f;
  --app-accent: #00754a;
  --app-accent-weak: rgba(0, 117, 74, 0.09);
  --app-success: #00754a;
  --app-warning: #b26a00;
  --app-danger: #c33d32;
  --app-radius: 16px;
  --app-shadow: 0 10px 30px rgba(31, 30, 27, 0.07);
  --app-font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
  --app-font-heading: "Noto Serif SC", Georgia, "Songti SC", "STSong", serif;
}`,
		antdThemeHint:
			"colorPrimary #00754a，borderRadius 12，colorBgLayout #f7f4ee，colorBorder #e3ddd1；标题字用 --app-font-heading，优先使用自定义卡片/列表而非重型 Table。",
	},
	{
		id: "minimal-ink",
		name: "极简墨线（Minimal Ink）",
		bestFor: "笔记、待办、工具类、个人效率、开发辅助等强调专注的应用",
		layoutAndSignature: [
			"单列居中或窄侧栏，黑白灰为主，仅用一个强调色标记主操作/焦点",
			"排版驱动：清晰的标题字号阶梯、细分隔线、充足留白，不做装饰性卡片",
			"交互元素轻量（文字按钮 + 细描边），悬停/聚焦反馈明确克制",
			"列表/编辑器/命令面板类界面为主，信息层级靠字体与间距而非色块",
		],
		tokensCss: `:root {
  --app-bg: #ffffff;
  --app-surface: #ffffff;
  --app-border: rgba(0, 0, 0, 0.1);
  --app-border-soft: rgba(0, 0, 0, 0.06);
  --app-text-1: #191918;
  --app-text-2: #37352f;
  --app-text-3: #787774;
  --app-accent: #0075de;
  --app-accent-weak: rgba(0, 117, 222, 0.08);
  --app-success: #15803d;
  --app-warning: #b45309;
  --app-danger: #dc2626;
  --app-radius: 10px;
  --app-shadow: none;
  --app-font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
}`,
		antdThemeHint:
			"colorPrimary #0075de（Notion 式克制蓝），borderRadius 10，colorBgLayout #ffffff，colorBorder rgba(0,0,0,.1)，控件尺寸偏小；shadow 收敛为 none 或极轻，靠边框与背景分层。",
	},
	{
		id: "vibrant-product",
		name: "明快产品（Vibrant Product）",
		bestFor: "协作工具、项目管理、运营活动、轻量 SaaS、需要品牌感的工作台",
		layoutAndSignature: [
			"顶栏 + 卡片化工作区或经典侧栏，但用色块/图标/插画形成品牌记忆点",
			"明亮中性底 + 一个高饱和主色 + 一个辅助色；卡片圆角 12px、轻分层阴影",
			"用分组标题、标签、进度、头像等组件提高可读性与活力；避免全紫色模板感",
			"重点操作与空态使用统一风格的插画/图标语言，微动效克制（150–200ms）",
		],
		tokensCss: `:root {
  --app-bg: #f7f8fc;
  --app-surface: #ffffff;
  --app-border: #e4e7f0;
  --app-border-soft: #eef0f6;
  --app-text-1: #171b26;
  --app-text-2: #4f586b;
  --app-text-3: #8c95a6;
  --app-accent: #4f46e5;
  --app-accent-strong: #4338ca;
  --app-accent-weak: rgba(79, 70, 229, 0.09);
  --app-success: #12856b;
  --app-warning: #b76e00;
  --app-danger: #d13b3b;
  --app-radius: 14px;
  --app-shadow: 0 1px 2px rgba(23, 27, 38, 0.04), 0 10px 28px rgba(23, 27, 38, 0.06);
  --app-font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
}`,
		antdThemeHint:
			"colorPrimary #4f46e5，borderRadius 10，colorBgLayout #f7f8fc，colorBorder #e4e7f0，Card borderRadius 14；标签/图表统一使用同一强调色系。",
	},
	{
		id: "shadcn-neutral",
		name: "Shadcn 中性（Shadcn Neutral）",
		bestFor: "Shadcn UI 骨架下的后台管理、CRM、任务协作、设置页等效率工具",
		layoutAndSignature: [
			"Shadcn 中性体系：白卡片 #ffffff + zinc 描边 #e4e4e7 + 墨黑主色 #18181b + 8px 圆角，靠排版/间距/层级出高级感",
			"侧栏导航 + 顶栏页级操作区 + 高密度 Table / Dialog 表单 / Select；组件统一来自 frontend/src/components/ui",
			"语义色只用于状态 Badge（成功/警告/危险），主操作保留唯一黑色按钮，避免彩色堆砌",
			"内容最大宽度 1200–1440；卡片不使用重阴影，边框 + 留白分组；窄屏单列、表格容器内横向滚动",
		],
		tokensCss: `:root {
  --app-bg: #fafafa;
  --app-surface: #ffffff;
  --app-border: #e4e4e7;
  --app-border-soft: #f4f4f5;
  --app-text-1: #09090b;
  --app-text-2: #52525b;
  --app-text-3: #71717a;
  --app-accent: #18181b;
  --app-accent-weak: rgba(24, 24, 27, 0.06);
  --app-success: #15803d;
  --app-warning: #b45309;
  --app-danger: #dc2626;
  --app-radius: 8px;
  --app-shadow: 0 1px 2px rgba(9, 9, 11, 0.05);
  --app-font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
}`,
		antdThemeHint:
			"Shadcn 骨架不使用 antd：把上述 tokens 映射到 frontend/src/styles.css 的 Shadcn CSS 变量（--background/--foreground/--primary/--secondary/--muted/--border/--radius 等），保留 @theme inline 语义类；页面用 bg-background / text-foreground / border-border / bg-primary 等语义类与 src/components/ui 组件，不改 main.tsx。",
	},
	{
		id: "heroui-modern",
		name: "HeroUI 现代（HeroUI Modern）",
		bestFor: "HeroUI 骨架下的协作工作台、消费/内容卡片、预约表单、轻量 SaaS 等现代应用",
		layoutAndSignature: [
			"HeroUI 柔和圆角体系：大圆角 12–18px + 柔和阴影 + 充足留白，主色 #006fee，状态用 Chip flat 色",
			"侧栏/顶栏 + 卡片化内容区；表单用 Input / Select / Textarea，列表用 Table，弹窗用 Modal，操作统一 Button",
			"视觉一致性通过 HeroUI 组件 props（color / variant / radius / shadow）控制，页面不手写第二套 CSS 组件库",
			"首屏有明确主题区与唯一主操作；窄屏单列重排，卡片间距 16–24px，避免拥挤的表格首页",
		],
		tokensCss: `:root {
  --app-bg: #f4f4f5;
  --app-surface: #ffffff;
  --app-border: #e4e4e7;
  --app-border-soft: #f4f4f5;
  --app-text-1: #18181b;
  --app-text-2: #52525b;
  --app-text-3: #71717a;
  --app-accent: #006fee;
  --app-accent-weak: rgba(0, 111, 238, 0.1);
  --app-success: #15803d;
  --app-warning: #b45309;
  --app-danger: #dc2626;
  --app-radius: 16px;
  --app-shadow: 0 10px 30px rgba(24, 24, 27, 0.07);
  --app-font: "Inter", "Noto Sans SC", "PingFang SC", "Microsoft YaHei", -apple-system, sans-serif;
}`,
		antdThemeHint:
			"HeroUI 骨架不使用 antd：主题通过 frontend/src/styles.css 的 --app-* 变量与 @heroui/react 组件 props（color / variant / radius / shadow）统一；HeroUIProvider 已在 main.tsx 固定，不要新增其他组件库。",
	},
];

/** 所有预设通用的排版与布局硬要求（视觉不仅是配色，排版/布局/层级是主体）。 */
const LAYOUT_TYPOGRAPHY_RULES = `## 排版与布局硬要求（与配色同等重要）
- 先定页面骨架再写组件：明确导航/顶栏/侧栏或单列宽、内容最大宽度、主内容区与操作区位置；管理台避免“无意义统计卡 + 表格”默认模板，内容型避免大表格堆叠。
- 间距使用 4 的倍数阶梯（4/8/12/16/24/32/48），区块与卡片内边距统一；对齐基线一致；留白用于分组，不靠边框堆砌。
- 字号成阶梯（建议 12/13/14/16/20/28/36），正文 14–16px、行高 1.5–1.7；每页一个 h1 主标题，卡片/区块标题次一级；字重克制（400/500/600/700）。
- 信息层级靠“字阶 + 间距 + 明度/主色”三层表达，而不是每块套一个卡片；一个视口最多一个主按钮。
- 窄屏 375px 单列重排、导航可收起、表格可横向滚动只在容器内；禁止页面级横向溢出。
- 列表/表单/详情/空态/加载/错误态采用同一套布局节奏；文案中文简短具体。`;

/** 注入 AGENTS.md 的紧凑预设目录（完整 tokens 在每个预设文件里，按需读取）。 */
export const DESIGN_PRESETS_MARKDOWN = `## 设计系统预设（先选方向，再写页面）

先在下列预设中按应用领域选定 1 套主方向（可结合领域细节微调，但不要把颜色/圆角/阴影混成拼盘），读取对应文件 \`.pi-agent/design-presets/<id>.md\` 并把 tokens 写入 \`frontend/src/styles.css\`，再按所在骨架的组件库落地主题（antd 写 \`frontend/src/main.tsx\` ConfigProvider；Shadcn 写 \`styles.css\` 的 CSS 变量；HeroUI 用组件 props + \`--app-*\` 变量），最后开始写页面。禁止默认套用骨架的蓝色管理员模板。

${DESIGN_PRESETS.map((preset) => `- **${preset.id}｜${preset.name}**：适合 ${preset.bestFor}。布局：${preset.layoutAndSignature[0]}。`).join("\n")}

通用要求：一个页面只保留一个主标题；主操作使用主色且同屏最多一个主按钮；状态/空态/加载/错误态用同一套组件语言；窄屏 375px 不横向溢出、主操作可见。

${LAYOUT_TYPOGRAPHY_RULES}

## 可直接参考的真实页面模板（MIT 开源，物化在 .pi-agent/design-templates/ 目录）

实现前至少读取一个最接近领域的参考文件（主 HTML/TSX 与 theme.css），提炼其布局结构、间距节奏、字号层级、配色与组件密度，再用本项目 React + 所选组件库（antd / Shadcn UI / HeroUI，以骨架为准）+ tokens 重写。参考文件仅作结构参考：不要照抄其中的品牌名、CDN 脚本、英文示例文案，也不要整文件复制；若本项目是 Shadcn/HeroUI 骨架（本身即 Tailwind + \`@/\` 别名），可按该组件库常规写法使用 Tailwind 语义类与 \`@/\` 导入，但不要引入参考文件里的额外依赖或 Bootstrap 类名。

- shadcn-dashboard/（适合 precise-ops / analytics-dark / vibrant-product）：现代 SaaS 后台——分组侧栏、紧凑顶栏、指标卡（图标+标签+数字）、卡片化数据区。
- clean-blog/（适合 editorial-paper / minimal-ink）：编辑阅读——透明叠加入口顶栏、居中 Hero、衬线标题、宽留白文章列表与正文版式。
- business-casual/（适合 consumer-warm）：温暖品牌/服务——图文分栏、暖色强调、圆角图片与信息块、底部 CTA。
- creative/（适合 vibrant-product / 消费 landing）：全屏 Hero、作品/功能网格、强节奏 CTA。`;

/** Write full preset markdown files into <agentDir>/design-presets/ (called every turn). */
export async function materializeDesignPresets(agentDir: string): Promise<void> {
	const destination = join(agentDir, "design-presets");
	try {
		await rm(destination, { recursive: true, force: true });
		await mkdir(destination, { recursive: true });
		const templatesDestination = join(agentDir, "design-templates");
		await rm(templatesDestination, { recursive: true, force: true });
		await cp(BUNDLED_DESIGN_TEMPLATES_DIR, templatesDestination, { recursive: true });
		for (const preset of DESIGN_PRESETS) {
			const body = [
				`# ${preset.name}（${preset.id}）`,
				"",
				`适用：${preset.bestFor}`,
				"",
				"## 布局与视觉特征",
				...preset.layoutAndSignature.map((line) => `- ${line}`),
				"",
				LAYOUT_TYPOGRAPHY_RULES,
				"",
				"## tokens 起点（写入 frontend/src/styles.css，可按领域微调）",
				"```css",
				preset.tokensCss,
				"```",
				"",
				"## 组件库主题建议（按骨架组件库落地）",
				`- ${preset.antdThemeHint}`,
				"",
			].join("\n");
			await writeFile(join(destination, `${preset.id}.md`), body, "utf8");
		}
	} catch {
		// Preset files are advisory; generation can still proceed with the inline catalog.
	}
}
