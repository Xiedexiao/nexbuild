// Row -> DTO mappers. DTO shapes are the frozen contract in platform-shared/api.ts.
import {
	type AuditDto,
	asMcpTransport,
	type CodeSnapshotDto,
	type ConversationDto,
	type ConversationSummaryDto,
	DEPLOYMENT_DESIRED_STATES,
	DEPLOYMENT_OBSERVED_STATES,
	type DeploymentDto,
	type DeploymentOperationDto,
	type GalleryAppDto,
	type McpServerDto,
	type ModelOptionDto,
	type PlatformEvent,
	type PreviewDto,
	type PreviewSmokeState,
	type ProjectDto,
	type ProviderDto,
	type ReleaseDto,
	type TemplateDto,
	type TemplateOptionDto,
	type UserDto,
} from "@nexbuild/platform-shared";
import type {
	AuditRow,
	ConversationRow,
	DeploymentOperationRow,
	EventRow,
	McpServerRow,
	ModelRow,
	PreviewRow,
	ProjectRow,
	ProviderRow,
	ReleaseRow,
	TemplateRow,
	UserRow,
} from "@nexbuild/platform-shared/schema";
import type { AppUsageSummary, CodeSnapshotRow, DeploymentWithProject } from "../repos/types.ts";

export function iso(date: Date): string {
	return date.toISOString();
}

export function userDto(row: UserRow): UserDto {
	return {
		id: row.id,
		username: row.username,
		displayName: row.displayName,
		role: row.role === "admin" ? "admin" : "user",
		status: row.status === "disabled" ? "disabled" : "active",
		createdAt: iso(row.createdAt),
	};
}

/**
 * ProjectDto mapper. `publishedAtFallback` carries the active release's published_at for projects
 * whose own nb_projects.published_at is still null (the worker activation path owns that column).
 */
export function projectDto(
	row: ProjectRow,
	conversationId: string | null,
	ownerName: string | null = null,
	publishedAtFallback: Date | null = null,
): ProjectDto {
	const publishedAt = row.publishedAt ?? publishedAtFallback;
	return {
		hasLogo: (row.logoData ?? "") !== "",
		id: row.id,
		name: row.name,
		slug: row.slug,
		description: row.description,
		templateKey: row.templateKey,
		status: row.status,
		visibility: row.visibility === "public" ? "public" : "private",
		activeReleaseId: row.activeReleaseId,
		conversationId,
		ownerId: row.ownerId,
		ownerName,
		publishedAt: publishedAt !== null ? iso(publishedAt) : null,
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	};
}

/** GET /templates option (user-facing: no prompts leak). */
export function templateOptionDto(row: TemplateRow): TemplateOptionDto {
	return {
		id: row.id,
		key: row.key,
		name: row.name,
		description: row.description,
		category: row.category,
		updatedAt: iso(row.updatedAt),
	};
}

/** GET /gallery card for one published public project. */
export function galleryAppDto(
	row: ProjectRow,
	ownerName: string | null,
	publishedAtFallback: Date | null = null,
): GalleryAppDto {
	const publishedAt = row.publishedAt ?? publishedAtFallback;
	return {
		hasLogo: (row.logoData ?? "") !== "",
		projectId: row.id,
		name: row.name,
		slug: row.slug,
		description: row.description,
		templateKey: row.templateKey,
		ownerName,
		publishedAt: publishedAt !== null ? iso(publishedAt) : null,
		url: `/apps/${row.slug}/`,
		updatedAt: iso(row.updatedAt),
	};
}

/**
 * ConversationSummaryDto plus archivedAt. The frozen DTO does not carry archivedAt yet; the extra
 * field is additive and flagged to the orchestrator (contract request L2-CR3).
 */
export interface ConversationSummaryView extends ConversationSummaryDto {
	archivedAt: string | null;
}

export function conversationSummaryDto(row: ConversationRow, messageCount: number): ConversationSummaryView {
	return {
		id: row.id,
		projectId: row.projectId,
		title: row.title,
		status: row.status,
		latestSequence: row.latestSequence,
		currentTurnId: row.currentTurnId,
		messageCount,
		sourceConversationId: row.sourceConversationId,
		copiedFromSequence: row.copiedFromSequence,
		updatedAt: iso(row.updatedAt),
		archivedAt: row.archivedAt !== null ? iso(row.archivedAt) : null,
	};
}

export function modelOptionDto(model: ModelRow, providerName: string): ModelOptionDto {
	return {
		id: model.id,
		providerId: model.providerId,
		providerName,
		modelId: model.modelId,
		displayName: model.displayName,
		contextWindow: model.contextWindow,
		isDefault: model.isDefault,
	};
}

export function conversationDto(
	row: ConversationRow,
	activeModel: ModelOptionDto | null,
	pendingModel: ModelOptionDto | null,
): ConversationDto {
	return {
		id: row.id,
		projectId: row.projectId,
		title: row.title,
		status: row.status,
		activeModel,
		pendingModel,
		latestSequence: row.latestSequence,
		currentTurnId: row.currentTurnId,
		createdAt: iso(row.createdAt),
	};
}

export function providerDto(row: ProviderRow, apiKeyMasked: string | null): ProviderDto {
	return {
		id: row.id,
		name: row.name,
		api: row.api,
		baseUrl: row.baseUrl,
		apiKeyMasked,
		hasApiKey: row.apiKeyCipher !== null,
		enabled: row.enabled,
		createdAt: iso(row.createdAt),
	};
}

/** JSON object string -> configured key list (values stay encrypted at rest). */
function secretKeys(stored: string | null): string[] {
	if (stored === null) return [];
	try {
		const parsed: unknown = JSON.parse(stored);
		return parsed !== null && typeof parsed === "object" ? Object.keys(parsed) : [];
	} catch {
		return [];
	}
}

function stringArray(stored: string | null): string[] {
	if (stored === null) return [];
	try {
		const parsed: unknown = JSON.parse(stored);
		return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === "string") : [];
	} catch {
		return [];
	}
}

export function mcpServerDto(row: McpServerRow): McpServerDto {
	return {
		id: row.id,
		name: row.name,
		description: row.description,
		transport: asMcpTransport(row.transport),
		command: row.command,
		args: stringArray(row.argsJson),
		url: row.url,
		envKeys: secretKeys(row.envJson),
		headerKeys: secretKeys(row.headersJson),
		enabled: row.enabled,
		createdAt: iso(row.createdAt),
		updatedAt: iso(row.updatedAt),
	};
}

export function templateDto(row: TemplateRow): TemplateDto {
	return {
		id: row.id,
		key: row.key,
		name: row.name,
		description: row.description,
		category: row.category,
		systemPrompt: row.systemPrompt,
		scaffoldPrompt: row.scaffoldPrompt,
		skeletonKey: row.skeletonKey,
		enabled: row.enabled,
		version: row.version,
		updatedAt: iso(row.updatedAt),
	};
}

/** Runtime supervision states accepted from nb_releases.runtime_state (F7). */
const RUNTIME_STATES: ReadonlySet<string> = new Set(["starting", "running", "failed", "stopped"]);

/**
 * createdBy renders the creator's username when known (WS5 contract 2026-09-15) and falls
 * back to the raw uuid when the user row is gone.
 */
export function releaseDto(
	row: ReleaseRow,
	project?: { name: string; slug: string } | null,
	createdByUsername?: string | null,
): ReleaseDto {
	return {
		id: row.id,
		projectId: row.projectId,
		projectName: project?.name,
		projectSlug: project?.slug,
		releaseSeq: row.releaseSeq,
		version: row.version,
		state: row.state as ReleaseDto["state"],
		visibility: row.visibility === "public" ? "public" : "private",
		notes: row.notes,
		artifactKind: row.artifactKind,
		sourceDigest: row.sourceDigest,
		sourceSnapshotId: row.sourceSnapshotId,
		buildLog: row.buildLog,
		url: row.state === "active" && project !== undefined && project !== null ? `/apps/${project.slug}` : null,
		runtimeState:
			row.runtimeState !== null && RUNTIME_STATES.has(row.runtimeState)
				? (row.runtimeState as ReleaseDto["runtimeState"])
				: null,
		runtimePort: row.runtimePort,
		runtimeError: row.runtimeError,
		reviewNote: row.reviewNote,
		reviewedAt: row.reviewedAt !== null ? iso(row.reviewedAt) : null,
		reviewedBy: row.reviewedBy,
		createdBy: createdByUsername ?? row.createdBy,
		createdAt: iso(row.createdAt),
		publishedAt: row.publishedAt !== null ? iso(row.publishedAt) : null,
	};
}

/** Deployment health vocabulary (nb_deployments.health). */
const DEPLOYMENT_HEALTH_STATES: ReadonlySet<string> = new Set(["healthy", "unhealthy", "starting", "none"]);
/** nb_deployment_operations.state vocabulary. */
const OPERATION_STATES: ReadonlySet<string> = new Set(["queued", "running", "succeeded", "failed"]);

/**
 * Drift = the control plane wants the container online while Docker reports anything but running.
 * A deployment that is intentionally offline/deleted is never drift. An `unknown` observation
 * counts as drift for an online intent (deployer dead or never picked the row up) — EXCEPT during
 * the first-observation grace window: a freshly created row the deployer has not reconciled yet
 * (lastReconciledAt=null, updatedAt within the grace) is a normal cold start, not drift, so the
 * releases tab does not flash red for ~30-60s after every first publish (browser-walk finding).
 */
export const DEPLOYMENT_FIRST_OBSERVATION_GRACE_MS = 90_000;

export function deploymentDrift(
	desiredState: string,
	observedState: string,
	context?: { lastReconciledAt?: Date | null; updatedAt?: Date | null; now?: Date },
): boolean {
	if (desiredState !== "online" || observedState === "running") return false;
	if (observedState === "unknown" && context?.lastReconciledAt == null && context?.updatedAt != null) {
		const now = context.now ?? new Date();
		if (now.getTime() - context.updatedAt.getTime() < DEPLOYMENT_FIRST_OBSERVATION_GRACE_MS) return false;
	}
	return true;
}

function desiredStateOf(value: string): DeploymentDto["desiredState"] {
	return (DEPLOYMENT_DESIRED_STATES as readonly string[]).includes(value)
		? (value as DeploymentDto["desiredState"])
		: "offline";
}

function observedStateOf(value: string): DeploymentDto["observedState"] {
	return (DEPLOYMENT_OBSERVED_STATES as readonly string[]).includes(value)
		? (value as DeploymentDto["observedState"])
		: "unknown";
}

function healthOf(value: string): DeploymentDto["health"] {
	return DEPLOYMENT_HEALTH_STATES.has(value) ? (value as DeploymentDto["health"]) : "none";
}

/**
 * One managed deployment. `url` is the public serving path and is only advertised while the
 * deployment is intended to be online; the release versions come from the joined nb_releases rows
 * (nb_deployments stores ids only). `usage` is the published app's request counters, attached by
 * the admin routes that batch-query nb_app_usage_daily.
 */
export function deploymentDto(view: DeploymentWithProject, usage?: AppUsageSummary): DeploymentDto {
	const row = view.deployment;
	const slug = view.projectSlug;
	return {
		id: row.id,
		projectId: row.projectId,
		projectName: view.projectName,
		projectSlug: slug,
		desiredState: desiredStateOf(row.desiredState),
		observedState: observedStateOf(row.observedState),
		health: healthOf(row.health),
		activeReleaseId: row.activeReleaseId,
		activeReleaseVersion: view.activeReleaseVersion,
		observedReleaseId: row.observedReleaseId,
		observedReleaseVersion: view.observedReleaseVersion,
		containerName: row.containerName,
		imageRef: row.imageRef,
		imageDigest: row.imageDigest,
		networkName: row.networkName,
		networkAlias: row.networkAlias,
		volumeName: row.volumeName,
		restartCount: row.restartCount,
		lastError: row.lastError,
		url: slug !== null && row.desiredState === "online" ? `/apps/${slug}` : null,
		drift: deploymentDrift(row.desiredState, row.observedState, {
			lastReconciledAt: row.lastReconciledAt,
			updatedAt: row.updatedAt,
		}),
		lastReconciledAt: row.lastReconciledAt !== null ? iso(row.lastReconciledAt) : null,
		updatedAt: iso(row.updatedAt),
		...(usage === undefined
			? {}
			: {
					usage: {
						requestsToday: usage.requestsToday,
						requestsTotal: usage.requestsTotal,
						lastRequestAt: usage.lastRequestAt !== null ? iso(usage.lastRequestAt) : null,
						errorsToday: usage.errorsToday,
						errorsTotal: usage.errorsTotal,
						// avg 只用成功样本：latency 累计不含 5xx 命中，分母 = requests − errors。
						avgLatencyMsToday:
							usage.requestsToday > usage.errorsToday
								? Math.round(usage.latencySumMsToday / (usage.requestsToday - usage.errorsToday))
								: null,
						avgLatencyMsTotal:
							usage.requestsTotal > usage.errorsTotal
								? Math.round(usage.latencySumMsTotal / (usage.requestsTotal - usage.errorsTotal))
								: null,
					},
				}),
	};
}

/** One async deployment command (nb_deployment_operations) plus the requester's username. */
export function deploymentOperationDto(
	row: DeploymentOperationRow,
	requestedByName: string | null = null,
): DeploymentOperationDto {
	return {
		id: row.id,
		deploymentId: row.deploymentId,
		action: row.action,
		state: OPERATION_STATES.has(row.state) ? (row.state as DeploymentOperationDto["state"]) : "queued",
		releaseId: row.releaseId,
		requestedBy: row.requestedBy,
		requestedByName,
		error: row.error,
		payload: row.payload,
		result: row.result,
		startedAt: row.startedAt !== null ? iso(row.startedAt) : null,
		finishedAt: row.finishedAt !== null ? iso(row.finishedAt) : null,
		createdAt: iso(row.createdAt),
	};
}

const SMOKE_STATES: readonly PreviewSmokeState[] = ["pending", "passed", "failed", "skipped"];

/** Coerce the text column onto the frozen union; unknown/legacy values read as not-run. */
function smokeStateDto(value: string): PreviewSmokeState {
	return (SMOKE_STATES as readonly string[]).includes(value) ? (value as PreviewSmokeState) : "pending";
}

/** Parse the JSON errors column; null/corrupt payloads behave like "not run". */
function smokeErrorsDto(value: string | null): string[] | null {
	if (value === null) return null;
	try {
		const parsed: unknown = JSON.parse(value);
		if (Array.isArray(parsed)) return parsed.map((entry) => String(entry));
	} catch {
		// fall through
	}
	return null;
}

export function previewDto(row: PreviewRow): PreviewDto {
	return {
		id: row.id,
		projectId: row.projectId,
		state: row.state,
		url: `/preview/${row.id}/`,
		apiPort: row.apiPort,
		hasBackend: row.apiPort !== null,
		error: row.error,
		lastHeartbeatAt: row.lastHeartbeatAt !== null ? iso(row.lastHeartbeatAt) : null,
		snapshotId: row.snapshotId,
		smokeStatus: smokeStateDto(row.smokeStatus),
		smokeErrors: smokeErrorsDto(row.smokeErrors),
	};
}

/** 管理台审核页 latestSmoke：release.sourceSnapshotId 对应预览行的最近一条非 pending 冒烟结果。 */
export interface ReleaseLatestSmokeDto {
	status: PreviewSmokeState;
	/** 冒烟错误列表（每条已截断）；passed = []；无明细 = null。 */
	errors: string[] | null;
	/** 冒烟写入预览行的最后更新时间（checkedAt）。 */
	checkedAt: string;
}

export function latestSmokeDto(row: PreviewRow): ReleaseLatestSmokeDto {
	return {
		status: smokeStateDto(row.smokeStatus),
		errors: smokeErrorsDto(row.smokeErrors),
		checkedAt: iso(row.updatedAt),
	};
}

/** GET /admin/releases 列表项：冻结 ReleaseDto + 审核页增强（latestSmoke 为可选追加字段）。 */
export interface AdminReleaseListItemDto extends ReleaseDto {
	latestSmoke?: ReleaseLatestSmokeDto;
}

export function codeSnapshotDto(row: CodeSnapshotRow): CodeSnapshotDto {
	return {
		id: row.id,
		projectId: row.projectId,
		turnId: row.turnId,
		turnIndex: row.turnIndex,
		bytes: row.bytes,
		label: row.label,
		createdAt: iso(row.createdAt),
	};
}

export function auditDto(row: AuditRow, actorName?: string | null): AuditDto {
	return {
		id: row.id,
		actorId: row.actorId,
		actorName: actorName ?? null,
		action: row.action,
		resourceType: row.resourceType,
		resourceId: row.resourceId,
		payload: row.payload,
		createdAt: iso(row.createdAt),
	};
}

export function platformEventDto(row: EventRow): PlatformEvent {
	return {
		sequence: row.sequence,
		type: row.type as PlatformEvent["type"],
		payload: row.payload as PlatformEvent["payload"],
		turnId: row.turnId,
		createdAt: iso(row.createdAt),
	};
}
