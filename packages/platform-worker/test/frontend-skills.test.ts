import * as fs from "node:fs";
import * as fsPromises from "node:fs/promises";
import { lstat, mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { DefaultResourceLoader, SettingsManager } from "@earendil-works/pi-coding-agent";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildFrontendSkillsPrompt, materializeFrontendSkills } from "../src/engine/frontend-skills.ts";
import { buildAgentsMd, PLATFORM_RULES_MARKDOWN } from "../src/engine/materialize.ts";

vi.mock("node:fs", { spy: true });
vi.mock("node:fs/promises", { spy: true });

const bundle = fileURLToPath(new URL("../skills/frontend/", import.meta.url));
const domains = [
	"better-accessibility",
	"better-layout",
	"better-writing",
	"better-typography",
	"better-colors",
	"better-ui",
];

describe("mandatory frontend skills", () => {
	let workspace: string;
	let agentDir: string;

	beforeEach(async () => {
		workspace = await mkdtemp(join(tmpdir(), "nexbuild-frontend-skills-"));
		agentDir = join(workspace, ".pi-agent");
	});

	afterEach(async () => {
		vi.restoreAllMocks();
		await rm(workspace, { recursive: true, force: true });
	});

	it.each([null, undefined, "", "   ", "模板系统提示词"])(
		"includes compact domain digests and skill paths even when template prompt is %s",
		async (template) => {
			const prompt = buildAgentsMd(template);
			if (template?.trim()) expect(prompt.startsWith(template)).toBe(true);
			expect(prompt).toContain(PLATFORM_RULES_MARKDOWN);
			for (const name of domains) {
				expect(prompt).toContain(`.pi-agent/skills/frontend/skills/${name}/SKILL.md`);
				expect(prompt).toContain(`**${name}**`);
			}
			// Prompt is distilled (was ~59KB full skill bodies): real template references are attached instead.
			expect(prompt.length).toBeLessThan(30_000);
			expect(prompt).toContain("design-templates");
			expect(prompt).toContain("shadcn-dashboard");
			expect(prompt).toContain("排版与布局硬要求");
			expect(prompt).toContain("恢复会话和构建修复");
			expect(prompt).toContain("自查发现问题应直接修复");
			expect(prompt).toContain("不能将源码检查宣称为视觉验证");
			expect(prompt.endsWith("\n")).toBe(true);
		},
	);

	it("ships all skills, references, metadata and license as real workspace files", async () => {
		await materializeFrontendSkills(agentDir);
		const destination = join(agentDir, "skills", "frontend");
		for (const path of await readdir(bundle, { recursive: true })) {
			const sourcePath = join(bundle, path);
			if (!(await stat(sourcePath)).isFile()) continue;
			const targetPath = join(destination, path);
			expect((await lstat(targetPath)).isSymbolicLink()).toBe(false);
			expect(await readFile(targetPath)).toEqual(await readFile(sourcePath));
		}
		expect(await readFile(join(destination, "LICENSE"), "utf8")).toContain("Copyright (c) 2026 Jakub Krehel");
		// Design presets + real MIT reference templates are materialized for on-demand reading.
		const presetsDir = join(agentDir, "design-presets");
		expect((await readdir(presetsDir)).sort()).toContain("editorial-paper.md");
		const templatesDir = join(agentDir, "design-templates");
		const templatesReadme = await readFile(join(templatesDir, "README.md"), "utf8");
		expect(templatesReadme).toContain("design-templates");
		expect(await readFile(join(templatesDir, "clean-blog", "LICENSE"), "utf8")).toContain("MIT");
	});

	it("materializes design presets and bundled MIT reference templates", async () => {
		await materializeFrontendSkills(agentDir);
		const presetsDir = join(agentDir, "design-presets");
		const presetNames = await readdir(presetsDir);
		expect(presetNames).toContain("editorial-paper.md");
		expect(presetNames).toContain("precise-ops.md");
		expect(presetNames).toContain("shadcn-neutral.md");
		expect(presetNames).toContain("heroui-modern.md");
		const editorial = await readFile(join(presetsDir, "editorial-paper.md"), "utf8");
		expect(editorial).toContain("排版与布局硬要求");
		expect(editorial).toContain("--app-accent");
		const templatesDir = join(agentDir, "design-templates");
		expect(await readFile(join(templatesDir, "clean-blog", "theme.css"), "utf8")).toContain("#mainNav");
		expect(
			await readFile(join(templatesDir, "shadcn-dashboard", "components", "section-cards.tsx"), "utf8"),
		).toContain("SectionCards");
		expect(await readFile(join(templatesDir, "clean-blog", "LICENSE"), "utf8")).toContain("MIT");
	});

	it("loads the mandatory context and all 13 skills through Pi's default resource loader", async () => {
		await materializeFrontendSkills(agentDir);
		const agentsMd = buildAgentsMd("应用生成模板");
		await writeFile(join(workspace, "AGENTS.md"), agentsMd);
		const loader = new DefaultResourceLoader({
			cwd: workspace,
			agentDir,
			settingsManager: SettingsManager.inMemory(),
			noExtensions: true,
			noPromptTemplates: true,
			noThemes: true,
		});
		await loader.reload();
		expect(
			loader.getAgentsFiles().agentsFiles.find((file) => file.path === join(workspace, "AGENTS.md"))?.content,
		).toBe(agentsMd);
		const { skills, diagnostics } = loader.getSkills();
		expect(diagnostics).toEqual([]);
		expect(skills.map((skill) => skill.name).sort()).toEqual(
			[
				...domains,
				"better-interface",
				"build-design",
				"interface-review",
				"explain-interface",
				"break",
				"state-machine",
				"variant",
			].sort(),
		);
		for (const skill of skills) {
			expect(relative(workspace, skill.filePath)).not.toMatch(/^\.\./);
		}
		expect(skills.find((skill) => skill.name === "variant")?.disableModelInvocation).toBe(true);
	});

	it("refreshes restored skill files every turn and preserves other workspace resources", async () => {
		await materializeFrontendSkills(agentDir);
		const destination = join(agentDir, "skills", "frontend");
		const skillPath = join(destination, "skills", "better-layout", "SKILL.md");
		await writeFile(skillPath, "stale restored instructions");
		await writeFile(join(destination, "stale-reference.md"), "obsolete reference");
		const customSkillDir = join(agentDir, "skills", "custom");
		await mkdir(customSkillDir);
		await writeFile(join(customSkillDir, "SKILL.md"), "custom instructions");
		await writeFile(join(workspace, "app.ts"), "application code");
		await materializeFrontendSkills(agentDir);
		expect(await readFile(skillPath)).toEqual(await readFile(join(bundle, "skills", "better-layout", "SKILL.md")));
		await expect(stat(join(destination, "stale-reference.md"))).rejects.toMatchObject({ code: "ENOENT" });
		expect(await readFile(join(customSkillDir, "SKILL.md"), "utf8")).toBe("custom instructions");
		expect(await readFile(join(workspace, "app.ts"), "utf8")).toBe("application code");
	});

	it("fails generation when a required skill cannot be loaded", () => {
		vi.spyOn(fs, "readFileSync").mockImplementationOnce(() => {
			throw new Error("missing skill asset");
		});
		expect(() => buildAgentsMd("生成应用")).toThrow("平台前端 skill 加载失败（better-accessibility）");
	});

	it.each([
		"empty",
		"---\nname: wrong\ndescription: test\n---\ncontent",
		"---\nname: better-accessibility\ndescription: test\n---\n",
	])("rejects invalid required skill content: %s", (content) => {
		vi.spyOn(fs, "readFileSync").mockReturnValueOnce(content);
		expect(() => buildFrontendSkillsPrompt()).toThrow("不能跳过设计规则继续生成");
	});

	it("fails generation when the bundled references cannot be materialized", async () => {
		vi.spyOn(fsPromises, "cp").mockRejectedValueOnce(new Error("copy failed"));
		await expect(materializeFrontendSkills(agentDir)).rejects.toThrow("平台前端 skills 物化失败");
	});
});
