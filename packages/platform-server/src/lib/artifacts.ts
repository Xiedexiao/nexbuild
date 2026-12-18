// 策略制品快照：管理台保存模板提示词时，把它写成不可变的 artifact 版本并切换 active 指针，
// 供 worker 每轮热加载以及 RSI 飞轮的基线/回滚使用。
import type { TemplateRow } from "@nexbuild/platform-shared/schema";
import type { Repositories } from "../repos/types.ts";

export function templateSystemPromptKind(templateKey: string): string {
	return `template_system_prompt:${templateKey}`;
}

export function templateScaffoldPromptKind(templateKey: string): string {
	return `template_scaffold_prompt:${templateKey}`;
}

export async function snapshotTemplateArtifacts(
	repos: Repositories,
	template: TemplateRow,
	actorId: string | null,
	changed: { systemPrompt?: boolean; scaffoldPrompt?: boolean },
): Promise<void> {
	if (changed.systemPrompt !== false) {
		const kind = templateSystemPromptKind(template.key);
		const row = await repos.rsi.createArtifactVersion({
			kind,
			content: template.systemPrompt,
			source: "manual",
			note: `template ${template.key} v${template.version}`,
			createdBy: actorId,
		});
		await repos.rsi.setActiveArtifact(kind, row.id);
	}
	if (changed.scaffoldPrompt !== false) {
		const kind = templateScaffoldPromptKind(template.key);
		const row = await repos.rsi.createArtifactVersion({
			kind,
			content: template.scaffoldPrompt,
			source: "manual",
			note: `template ${template.key} v${template.version}`,
			createdBy: actorId,
		});
		await repos.rsi.setActiveArtifact(kind, row.id);
	}
}
