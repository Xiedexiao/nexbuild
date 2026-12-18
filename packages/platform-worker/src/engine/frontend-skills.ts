import { readFileSync } from "node:fs";
import { cp, mkdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseFrontmatter, type SkillFrontmatter } from "@earendil-works/pi-coding-agent";
import { DESIGN_PRESETS_MARKDOWN, materializeDesignPresets } from "./design-presets.ts";

// src/engine and dist/engine both resolve assets from the worker package root.
const BUNDLED_SKILLS_DIR = fileURLToPath(new URL("../../skills/frontend/", import.meta.url));
const WORKSPACE_SKILLS_DIR = "skills/frontend";
const DOMAIN_SKILLS = [
	"better-accessibility",
	"better-layout",
	"better-writing",
	"better-typography",
	"better-colors",
	"better-ui",
] as const;

/** 六个领域 skill 的速查摘要：完整正文物化在 .pi-agent/skills/frontend 供按需读取，
 * AGENTS.md 只内联摘要（原 59KB 全量内联会推高上下文成本并稀释关键指令）。 */
const SKILL_DIGESTS: Record<(typeof DOMAIN_SKILLS)[number], string> = {
	"better-accessibility":
		"语义化标签与可访问名称、键盘可达与可见焦点、对比度≥4.5:1、表单 label/错误提示关联、图标按钮 aria-label、不依赖颜色单独表达状态。",
	"better-layout":
		"按内容选布局原型（单列阅读/侧栏管理/顶栏/master-detail），4 的倍数间距、内容最大宽度、统一对齐网格、窄屏单列不横向溢出、避免无意义卡片嵌套。",
	"better-writing":
		"中文文案简洁具体，按钮动宾明确，标题概括任务而非营销口号，空态/错误提示给出下一步动作，避免空泛占位与重复说明。",
	"better-typography":
		"字号成阶梯（12/13/14/16/20/28）、正文行高 1.5–1.7、标题字重克制、最多两种字体、数字表格用 tabular-nums、长文控制行宽。",
	"better-colors":
		"按领域定主色+中性阶+语义色，主色只用于主操作/选中，语义色只表达状态，保证对比度，避免通用紫色渐变/装饰光晕/过饱和色块。",
	"better-ui":
		"统一圆角/阴影/描边语言（外圆角=内圆角+内边距）、图标风格一致、交互态明确（hover/active/focus/disabled）、过渡 150–200ms 且尊重 reduced-motion、高频操作不加动画。",
};

/** Exported for RSI prompt excerpts / tests. */
export { DOMAIN_SKILLS };

/** Exported for RSI proposal prompt (base content when no artifact override exists). */
export const FRONTEND_WORKFLOW_MARKDOWN = `## 前端生成流程（NexBuild 强制）

以下 skills 是所有前端生成与修改的必需依据，覆盖需求理解、设计、实现、自查、后续修改、恢复会话和构建修复，不能因模板或本轮只修复编译错误而跳过。仅涉及后端的任务按其实际范围实施，不额外创建界面。

1. 设计前先检查现有框架、组件库、设计 tokens、页面和业务流程。依据实际用户、数据密度和任务选择布局；复用项目已有规范，用户提供设计稿或截图时先读取 \`.pi-agent/${WORKSPACE_SKILLS_DIR}/skills/build-design/SKILL.md\` 及相关参考文件。
2. 下方只内联六个领域 skill 的速查摘要；完整规则与参考文件已物化在工作区 \`.pi-agent/${WORKSPACE_SKILLS_DIR}/skills/<name>/SKILL.md\`，涉及具体控件、排版、配色或动效时必须先读取对应 SKILL.md 与参考文件。
3. 页面首先完成真实业务流程和可用状态，再做视觉细节。布局、字体、颜色、文案、可访问性、交互与动效需保持统一；覆盖默认、加载、空数据、错误恢复、禁用、选中和窄屏状态中实际存在的状态。
4. 避免套用与业务无关的生成页样式：通用紫色渐变、装饰光球、无意义徽章与统计数字、每段一个卡片、卡片嵌套卡片、夸大标题和营销式文案。管理工具优先清晰紧凑的信息组织、扫描与操作效率；产品或内容页面使用相关真实素材与明确层级。用户指定的视觉方向和已有设计系统优先，不将个人审美当成缺陷。
5. 完成代码后按 better-accessibility、better-layout、better-writing、better-typography、better-colors、better-ui 的顺序自查，并参考 \`.pi-agent/${WORKSPACE_SKILLS_DIR}/skills/better-interface/SKILL.md\` 的跨领域检查与严重问题标准。生成或修改请求已授权实现，自查发现问题应直接修复，不能只输出审查报告后停下等待用户再次授权。
6. 以下原始技能中的 Reporting、审查表格、Approve/Block 和只读审查默认值适用于用户明确请求审查的场景；生成流程采用本节的实施与自查要求。interface-review、explain-interface、break、state-machine、variant 仅在任务需要或用户明确请求时启用，不自动创建压力测试页、变体页或临时展示工具。普通生成修改的自查不因 interface-review 的显式调用要求而暂停。
7. 修复构建或运行错误时保留上述设计约束，避免通过删除必要交互、可访问性或响应式布局绕过错误。每轮继续使用工作区内的平台 skills，不依赖开发者机器上的外部路径。
8. 使用当前可用的工具检查关键实现；浏览器与预览可用时检查桌面和窄屏渲染、键盘与焦点、实际交互、320px 宽度及 200% 缩放下的溢出。服务启动和完整构建仍由平台管理，不因 skills 的验证示例自行启动服务或重复 build/typecheck。无法运行的视觉或交互检查如实说明未验证，不能将源码检查宣称为视觉验证。
9. 美观是一等需求，不是功能完成后的附加项：交付前必须做一轮视觉 polish——预览/浏览器可用时截图自查桌面与窄屏，修正对齐、间距、层级、配色、空态、动效与文案节奏，达到可对外展示的水准；不能仅功能正确就交付。
10. README.md 面向不懂技术的业务使用者：用中文写“应用是什么/能做什么/怎么用/常见问题”，替换骨架占位模板；技术选型/目录结构/工程约定放 docs/SKELETON.md 或 docs/DEVELOPMENT.md，不写进 README。

## 设计基线（质量底线，所有项目必须满足）

- 间距取 4 的倍数（4/8/12/16/24/32）；模块间距与卡片内边距统一；内容最大宽度按布局定（管理台 1200–1440、阅读/内容页 720–960）。
- 字号成阶梯（如 12/13/14/16/20/28/36），正文行高 1.5–1.7；每页一个主标题；字重克制（400/500/600/700 按需）。
- 对比度与可访问性达标（正文 ≥4.5:1）；焦点可见；语义色只用于状态（成功/警告/危险）。
- 状态完整：加载（骨架屏）、空态（说明+主操作）、错误恢复（可重试）、禁用/选中一致。
- 响应式：明确断点（如 768/1024）；窄屏单列、侧栏收起；320px 与 200% 缩放不横向滚动。
- 禁止：卡片套卡片、通用紫色渐变、装饰光球、无意义徽章/统计数字、营销式夸大文案。

## 视觉身份（按项目定制，禁止跨项目照搬同一套外观）

骨架的 styles.css tokens 与组件库主题只是**起点默认值**，不是成品风格。每个项目必须在写页面前先确定自己的视觉方向，并落地到 styles.css tokens + 对应组件库主题（antd ConfigProvider / Shadcn CSS 变量 / HeroUI 组件主题）：

1. 先判断领域与受众选**布局原型**：管理/效率工具→紧凑专业、信息密度高；内容/文档/会议→编辑感、留白、阅读优先；数据/监控→深色或高对比、紧凑网格；消费/营销→活力、大图与节奏感。可选侧栏/顶栏/分栏/master-detail/仪表盘/单列阅读等。骨架 App.tsx 的侧栏+品牌、Home.tsx 的统计卡只是 fallback 示例，必须按所选原型改写或删除、品牌换成本应用名称，不要所有项目都套“侧栏+统计卡+表格”。
2. 用 better-colors 定**本项目调色板**（主色+中性阶+语义色）、better-typography 定**字体搭配与字阶**、better-layout 定**网格与留白**；圆角/阴影/描边语言统一（如锐利直角+细描边 vs 大圆角+柔阴影）。结果写进 tokens，页面只引用 tokens。
3. 有参考稿/截图先读 build-design；没有时比较 2–3 个候选方向（variant 思路）再选最贴合领域的一个，避免总打默认安全牌。
4. 追求“有辨识度且统一”：鼓励克制的创新（特色页头/空态插画/图标语言/数据可视化/微动效），但全项目保持同一套 tokens 与组件语言；创新服务业务气质，不是堆装饰。
5. 完成后按 better-interface / interface-review 的标准自查 polish；用户指定风格或已有设计系统时以其为准。`;

export interface FrontendPromptOverrides {
	/** 覆盖内置前端工作流正文（artifact kind=frontend_workflow）；缺省用内置常量。 */
	workflow?: string;
	/** 按 skill 名覆盖领域 skill 正文（artifact kind=frontend_skill:<name>）；缺省读内置文件。 */
	skills?: Readonly<Record<string, string>>;
}

/** Compact domain rules: digests inline (full skill bodies materialized for on-demand reading). */
export function buildFrontendSkillsPrompt(overrides: FrontendPromptOverrides = {}): string {
	const sections = DOMAIN_SKILLS.map((name) => {
		const override = overrides.skills?.[name];
		if (override !== undefined && override.trim() !== "") {
			const excerpt = override.trim();
			const compact =
				excerpt.length > 1600 ? `${excerpt.slice(0, 1600)}\n…（完整内容见工作区 skill 文件）` : excerpt;
			return `### skill：${name}\n原始文件：\`.pi-agent/${WORKSPACE_SKILLS_DIR}/skills/${name}/SKILL.md\`\n\n${compact}`;
		}
		const path = join(BUNDLED_SKILLS_DIR, "skills", name, "SKILL.md");
		try {
			const { frontmatter, body } = parseFrontmatter<SkillFrontmatter>(readFileSync(path, "utf8"));
			if (
				frontmatter.name !== name ||
				typeof frontmatter.description !== "string" ||
				frontmatter.description.trim() === "" ||
				body.trim() === ""
			) {
				throw new Error("skill 元数据或正文无效");
			}
			return `- **${name}**（完整文件：\`.pi-agent/${WORKSPACE_SKILLS_DIR}/skills/${name}/SKILL.md\`）\n  ${SKILL_DIGESTS[name]}`;
		} catch (error) {
			throw new Error(`平台前端 skill 加载失败（${name}），不能跳过设计规则继续生成`, { cause: error });
		}
	});
	const workflow = overrides.workflow?.trim() ? overrides.workflow : FRONTEND_WORKFLOW_MARKDOWN;
	return `${workflow}\n\n${DESIGN_PRESETS_MARKDOWN}\n\n## 领域设计 skill 速查（完整正文见工作区 skills 文件，写具体组件/排版/配色/交互前先读）\n\n${sections.join("\n")}\n`;
}

/** Refresh only this platform-owned bundle after workspace restore, before every engine start. */
export async function materializeFrontendSkills(
	agentDir: string,
	overrides: Pick<FrontendPromptOverrides, "skills"> = {},
): Promise<void> {
	const destination = join(agentDir, WORKSPACE_SKILLS_DIR);
	try {
		await rm(destination, { recursive: true, force: true });
		await cp(BUNDLED_SKILLS_DIR, destination, { recursive: true });
		for (const [name, content] of Object.entries(overrides.skills ?? {})) {
			if (!(DOMAIN_SKILLS as readonly string[]).includes(name)) continue;
			if (content.trim() === "") continue;
			const skillDir = join(destination, "skills", name);
			await mkdir(skillDir, { recursive: true });
			const body = content.trimStart().startsWith("---")
				? content
				: `---\nname: ${name}\ndescription: 平台制品覆盖的 ${name} 规则\n---\n\n${content.trim()}`;
			await writeFile(join(skillDir, "SKILL.md"), body, "utf8");
		}
		await materializeDesignPresets(agentDir);
	} catch (error) {
		throw new Error("平台前端 skills 物化失败，不能跳过设计规则继续生成", { cause: error });
	}
}
