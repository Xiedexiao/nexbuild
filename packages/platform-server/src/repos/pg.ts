// Composition root for the drizzle/pg repository implementations.
import type { Db } from "../deps.ts";
import { createPgAppUsage } from "./pg-app-usage.ts";
import { createPgModels, createPgProviders, createPgTemplates } from "./pg-catalog.ts";
import { createPgConversations, createPgProjects, createPgTurns, createPgUsers } from "./pg-core.ts";
import { createPgDeploymentOperations, createPgDeployments } from "./pg-deployments.ts";
import { createPgInsights } from "./pg-insights.ts";
import { createPgMcpServers } from "./pg-mcp.ts";
import { createPgDeployNodes } from "./pg-nodes.ts";
import { createPgAudits, createPgSettings, createPgTokenUsage } from "./pg-ops.ts";
import { createPgRsi } from "./pg-rsi.ts";
import { createPgCodeSnapshots, createPgPreviews, createPgReleases } from "./pg-runtime.ts";
import { createPgEvents, createPgInteractions } from "./pg-timeline.ts";
import type { Repositories } from "./types.ts";

export function createPgRepositories(db: Db): Repositories {
	return {
		users: createPgUsers(db),
		projects: createPgProjects(db),
		conversations: createPgConversations(db),
		turns: createPgTurns(db),
		events: createPgEvents(db),
		interactions: createPgInteractions(db),
		previews: createPgPreviews(db),
		codeSnapshots: createPgCodeSnapshots(db),
		releases: createPgReleases(db),
		deployments: createPgDeployments(db),
		deploymentOperations: createPgDeploymentOperations(db),
		deployNodes: createPgDeployNodes(db),
		providers: createPgProviders(db),
		models: createPgModels(db),
		templates: createPgTemplates(db),
		settings: createPgSettings(db),
		audits: createPgAudits(db),
		tokenUsage: createPgTokenUsage(db),
		mcpServers: createPgMcpServers(db),
		appUsage: createPgAppUsage(db),
		insights: createPgInsights(db),
		rsi: createPgRsi(db),
	};
}
