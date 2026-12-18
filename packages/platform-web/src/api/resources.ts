// Typed resource wrappers over api<T>() for the user-facing web (WS4).
// DTO types come from @nexbuild/platform-shared (frozen contract) — never re-declared here.
// List endpoints normalize both `T[]` and `{ items: T[] }` response shapes defensively.
import type {
	AppAccessDto,
	CodeSnapshotDto,
	ConversationDto,
	ConversationSummaryDto,
	copyConversationRequest,
	DataFileContentDto,
	DataFileDto,
	DataFileKind,
	DataFilesDto,
	DeploymentDto,
	deploymentActionRequest,
	ExportDto,
	GalleryAppDto,
	ModelOptionDto,
	messageFileInput,
	messageImageInput,
	PreviewClientErrorEntry,
	PreviewDto,
	ProjectDto,
	ReleaseDto,
	SendMessageResponseDto,
	SqliteRowsDto,
	SqliteTablesDto,
	TemplateOptionDto,
	Visibility,
	WorkspaceFileContentDto,
	WorkspaceFileDto,
} from "@nexbuild/platform-shared";
import type { z } from "zod";
import { relUrl } from "../lib/rel-url";
import { ApiError, api, apiBlob, newIdempotencyKey } from "./client";

/** Request bodies are derived from the frozen zod schemas — never re-declared. */
type CopyConversationInput = z.infer<typeof copyConversationRequest>;
type DeploymentActionInput = z.infer<typeof deploymentActionRequest>;
type MessageImageInput = z.infer<typeof messageImageInput>;
type MessageFileInput = z.infer<typeof messageFileInput>;

/** Accept either a bare array or a `{ items: [...] }` envelope. */
function asList<T>(value: unknown): T[] {
	if (Array.isArray(value)) return value as T[];
	if (value !== null && typeof value === "object") {
		const items = (value as Record<string, unknown>).items;
		if (Array.isArray(items)) return items as T[];
	}
	return [];
}

// ---------- models ----------

export const listModels = (): Promise<ModelOptionDto[]> =>
	api<unknown>("/models").then((v) => asList<ModelOptionDto>(v));

// ---------- projects ----------

export const listProjects = (): Promise<ProjectDto[]> => api<unknown>("/projects").then((v) => asList<ProjectDto>(v));

export interface CreateProjectExtra {
	name?: string;
	templateKey?: string;
	/** 文档附件（txt/md/docx）：服务端抽取纯文本随首轮 prompt 发模型。 */
	files?: MessageFileInput[];
}

export const createProject = (prompt: string, extra?: CreateProjectExtra): Promise<ProjectDto> =>
	api<ProjectDto>("/projects", {
		method: "POST",
		body: { prompt, ...extra },
		idempotencyKey: newIdempotencyKey(),
	});

export const getProject = (projectId: string): Promise<ProjectDto> => api<ProjectDto>(`/projects/${projectId}`);

/** F5 复刻：把可见应用 fork 成自己的项目（源码来自上架版本冻结的快照，首个生成轮载入工作区）。 */
export const forkProject = (projectId: string, name?: string): Promise<ProjectDto> =>
	api<ProjectDto>(`/projects/${projectId}/fork`, {
		method: "POST",
		body: name === undefined ? undefined : { name },
		idempotencyKey: newIdempotencyKey(),
	});

export const updateProject = (
	projectId: string,
	patch: { name?: string; description?: string | null },
): Promise<ProjectDto> =>
	api<ProjectDto>(`/projects/${projectId}`, { method: "PATCH", body: patch, idempotencyKey: newIdempotencyKey() });

export const archiveProject = (projectId: string): Promise<void> =>
	api<void>(`/projects/${projectId}`, { method: "DELETE", idempotencyKey: newIdempotencyKey() });

/** 物理删除（不可恢复）：级联删除会话/工作区；有线上运行时保留发布容器与 /apps（purge-keep-runtime）。 */
export const purgeProject = (projectId: string): Promise<void> =>
	api<void>(`/projects/${projectId}/purge`, { method: "POST", idempotencyKey: newIdempotencyKey() });

// ---------- workspace files ----------

export const listWorkspaceFiles = (projectId: string): Promise<WorkspaceFileDto[]> =>
	api<unknown>(`/projects/${projectId}/files`).then((v) => asList<WorkspaceFileDto>(v));

export const readWorkspaceFile = (projectId: string, path: string): Promise<WorkspaceFileContentDto> =>
	api<WorkspaceFileContentDto>(`/projects/${projectId}/files`, { query: { path } });

// ---------- conversations / turns / interactions ----------

export const getConversation = (conversationId: string): Promise<ConversationDto> =>
	api<ConversationDto>(`/conversations/${conversationId}`);

export const sendMessage = (
	conversationId: string,
	content: string,
	images?: MessageImageInput[],
	/** 文档附件（txt/md/docx）：服务端抽取纯文本随 prompt 发模型。 */
	files?: MessageFileInput[],
): Promise<SendMessageResponseDto> =>
	api<SendMessageResponseDto>(`/conversations/${conversationId}/messages`, {
		method: "POST",
		body: {
			content,
			...(images !== undefined && images.length > 0 ? { images } : {}),
			...(files !== undefined && files.length > 0 ? { files } : {}),
		},
		idempotencyKey: newIdempotencyKey(),
	});

/** 消息附图二进制（Bearer 鉴权）；由时间线气泡拉取后转 objectURL。 */
export const getMessageImage = (conversationId: string, messageId: string, imageId: string): Promise<Blob> =>
	apiBlob(`/conversations/${conversationId}/messages/${messageId}/images/${imageId}`);

export const selectModel = (conversationId: string, modelId: string): Promise<unknown> =>
	api<unknown>(`/conversations/${conversationId}/select-model`, {
		method: "POST",
		body: { modelId },
		idempotencyKey: newIdempotencyKey(),
	});

export const cancelTurn = (turnId: string): Promise<unknown> =>
	api<unknown>(`/turns/${turnId}/cancel`, { method: "POST", idempotencyKey: newIdempotencyKey() });

export const respondInteraction = (interactionId: string, answer: unknown): Promise<unknown> =>
	api<unknown>(`/interactions/${interactionId}/respond`, {
		method: "POST",
		body: { answer },
		idempotencyKey: newIdempotencyKey(),
	});

// ---------- previews ----------

export const startPreview = (projectId: string, snapshotId?: string | null): Promise<PreviewDto> =>
	api<PreviewDto>(`/projects/${projectId}/preview`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
		body: snapshotId === undefined ? undefined : { snapshotId },
	});

export const getPreview = (previewId: string): Promise<PreviewDto> => api<PreviewDto>(`/previews/${previewId}`);

export const heartbeatPreview = (previewId: string): Promise<unknown> =>
	api<unknown>(`/previews/${previewId}/heartbeat`, { method: "POST", idempotencyKey: newIdempotencyKey() });

export const stopPreview = (previewId: string): Promise<unknown> =>
	api<unknown>(`/previews/${previewId}/stop`, { method: "POST", idempotencyKey: newIdempotencyKey() });

/** 浏览器侧报错回传：worker 落盘进工作区 .nb-preview.log，供用户回看与引擎修复时参考。 */
export const reportPreviewClientErrors = (previewId: string, entries: PreviewClientErrorEntry[]): Promise<unknown> =>
	api<unknown>(`/previews/${previewId}/client-errors`, { method: "POST", body: { entries } });

// ---------- code snapshots (version management) ----------

export const listCodeSnapshots = (projectId: string): Promise<CodeSnapshotDto[]> =>
	api<unknown>(`/projects/${projectId}/snapshots`).then((v) => asList<CodeSnapshotDto>(v));

export const restoreCodeSnapshot = (projectId: string, snapshotId: string): Promise<{ ok: boolean }> =>
	api<{ ok: boolean }>(`/projects/${projectId}/snapshots/${snapshotId}/restore`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
	});

import { notifyAppChanged } from "../lib/embed-bridge";

// ---------- releases ----------

export const listReleases = (projectId: string): Promise<ReleaseDto[]> =>
	api<unknown>(`/projects/${projectId}/releases`).then((v) => asList<ReleaseDto>(v));

export const createRelease = (
	projectId: string,
	body: { version?: string; notes?: string; snapshotId?: string | null },
): Promise<ReleaseDto> =>
	api<ReleaseDto>(`/projects/${projectId}/releases`, {
		method: "POST",
		body,
		idempotencyKey: newIdempotencyKey(),
	}).then((r) => {
		// 嵌入适配：发布成功后通知桌面同步技能列表
		notifyAppChanged();
		return r;
	});

export const getRelease = (releaseId: string): Promise<ReleaseDto> => api<ReleaseDto>(`/releases/${releaseId}`);

export const rollbackRelease = (releaseId: string): Promise<unknown> =>
	api<unknown>(`/releases/${releaseId}/rollback`, { method: "POST", idempotencyKey: newIdempotencyKey() });

export const offlineRelease = (releaseId: string): Promise<unknown> =>
	api<unknown>(`/releases/${releaseId}/offline`, { method: "POST", idempotencyKey: newIdempotencyKey() });

/** F7 node-artifact runtime supervision: restart the managed process behind one release. */
export const restartReleaseRuntime = (releaseId: string): Promise<ReleaseDto> =>
	api<ReleaseDto>(`/releases/${releaseId}/restart-runtime`, { method: "POST", idempotencyKey: newIdempotencyKey() });

// ---------- deployments（v3：Docker 受管容器的期望/实测状态） ----------

/** GET /projects/:id/deployment → 该项目的部署（含 observedState/health/drift/url/lastError）。 */
export const getProjectDeployment = (projectId: string): Promise<DeploymentDto> =>
	api<DeploymentDto>(`/projects/${projectId}/deployment`);

/** POST /projects/:id/deployment/actions：restart / stop / deploy / redeploy / remove（owner 或 admin）。 */
export const projectDeploymentAction = (
	projectId: string,
	input: DeploymentActionInput,
): Promise<DeploymentDto | unknown> =>
	api<DeploymentDto | unknown>(`/projects/${projectId}/deployment/actions`, {
		method: "POST",
		body: input,
		idempotencyKey: newIdempotencyKey(),
		timeoutMs: 60_000,
	});

// ---------- 私有应用访问令牌（B2） ----------

/**
 * GET /projects/:id/app-access（B2，契约 AppAccessDto 已冻结于 platform-shared）：
 * private 可见性的已发布应用不再匿名可访问，打开前先铸一枚短时 nb_access 令牌链接。
 * expiresAt 为 ISO 时间戳（~15 分钟）；首次打开后由 /apps/ 路径 Cookie 续期。
 */
export interface ResolvedAppAccess {
	url: string;
	expiresAt: string | null;
	/** true = 服务端签发的短时令牌链接；false = 端点缺失时回退的静态 /apps/{slug}/ 链接。 */
	tokenized: boolean;
}

const APP_ACCESS_MISSING_STATUS = new Set([404, 405, 501]);

/**
 * 解析「打开应用」的目标地址：优先短时令牌 URL；端点不存在（旧服务端 404/405/501）时
 * 回退到静态 /apps/{slug}/（public 应用本就匿名可访问，行为不变）。其它错误继续抛出。
 * 返回的 url 已相对化（relUrl），消费方（window.open/href 直接用；复制链接再经 absoluteUrl 转绝对）。
 */
export async function resolveAppAccess(projectId: string, slug: string): Promise<ResolvedAppAccess> {
	const fallback = relUrl(`/apps/${slug}/`);
	try {
		const dto = await api<Partial<AppAccessDto>>(`/projects/${projectId}/app-access`);
		if (typeof dto?.url === "string" && dto.url.length > 0) {
			return { url: relUrl(dto.url), expiresAt: dto.expiresAt ?? null, tokenized: true };
		}
		return { url: fallback, expiresAt: null, tokenized: false };
	} catch (err) {
		if (err instanceof ApiError && APP_ACCESS_MISSING_STATUS.has(err.status)) {
			return { url: fallback, expiresAt: null, tokenized: false };
		}
		throw err;
	}
}

// ---------- 预览管理（B4） ----------

/** GET /previews 的行（契约 PreviewDto + 服务端 join 的项目名；旧服务端未提供该端点时 404）。 */
export interface PreviewListItemDto extends PreviewDto {
	projectName?: string | null;
	projectSlug?: string | null;
}

/** B4：当前用户的所有预览（含状态/项目名/最近心跳），用于自助释放配额。 */
export const listPreviews = (): Promise<PreviewListItemDto[]> =>
	api<unknown>("/previews", { timeoutMs: 20_000 }).then((v) => asList<PreviewListItemDto>(v));

// ---------- 应用数据（工作台「数据库」页签） ----------

/** 扩展名 → 数据种类（内容端点未固定路径时的兜底映射）。 */
export function dataKindFromPath(path: string): DataFileKind {
	const ext = path.slice(path.lastIndexOf(".") + 1).toLowerCase();
	if (ext === "json") return "json";
	if (ext === "sqlite" || ext === "sqlite3" || ext === "db") return "sqlite";
	if (ext === "csv") return "csv";
	if (ext === "txt" || ext === "md" || ext === "log" || ext === "yaml" || ext === "yml") return "text";
	return path.includes(".") ? "other" : "text";
}

/** 兼容 {source,volumeName,files,truncated} 与裸数组两种响应形状（服务端实现时间差）。 */
function normalizeDataFiles(value: unknown): DataFilesDto {
	if (Array.isArray(value)) {
		return { source: "workspace", volumeName: null, files: value as DataFileDto[], truncated: false };
	}
	const envelope = (value ?? {}) as Partial<DataFilesDto>;
	const files = Array.isArray(envelope.files) ? envelope.files : [];
	return {
		source: envelope.source === "volume" ? "volume" : "workspace",
		volumeName: envelope.volumeName ?? null,
		files,
		truncated: envelope.truncated === true,
	};
}

/** GET /projects/:id/data/files → 应用数据文件（工作区草稿，或已发布应用的数据卷）。 */
export const listDataFiles = async (projectId: string): Promise<DataFilesDto> =>
	normalizeDataFiles(await api<unknown>(`/projects/${projectId}/data/files`));

/**
 * 内容端点路径未写进冻结契约（仅 DataFileContentDto 定型），故按候选路径依次尝试；
 * 全部 404 时，工作区来源的文件回退到已交付的 GET /projects/:id/files?path=。
 */
const DATA_CONTENT_PATHS = ["/data/file", "/data/files/content"] as const;

export const readDataFile = async (
	projectId: string,
	path: string,
	source: DataFileDto["source"] = "workspace",
): Promise<DataFileContentDto> => {
	for (const candidate of DATA_CONTENT_PATHS) {
		try {
			return await api<DataFileContentDto>(`/projects/${projectId}${candidate}`, { query: { path } });
		} catch (err) {
			if (!(err instanceof ApiError) || (err.status !== 404 && err.status !== 405)) throw err;
		}
	}
	if (source === "workspace") {
		const file: WorkspaceFileContentDto = await readWorkspaceFile(projectId, path);
		return {
			path: file.path,
			kind: dataKindFromPath(file.path),
			size: file.size,
			content: file.content,
			truncated: file.truncated,
		};
	}
	throw new ApiError(404, "NOT_FOUND", "数据内容接口不可用（404）");
};

/** GET /projects/:id/data/sqlite?path= → 表清单 + 每表行数 + DDL。 */
export const getSqliteTables = (projectId: string, path: string): Promise<SqliteTablesDto> =>
	api<SqliteTablesDto>(`/projects/${projectId}/data/sqlite`, { query: { path }, timeoutMs: 20_000 });

/** GET /projects/:id/data/sqlite/rows?path=&table=&limit=&offset= → 单表数据页（null 单元格按 “—” 渲染）。 */
export const getSqliteRows = (
	projectId: string,
	path: string,
	table: string,
	params: { limit: number; offset: number },
): Promise<SqliteRowsDto> =>
	api<SqliteRowsDto>(`/projects/${projectId}/data/sqlite/rows`, {
		query: { path, table, limit: params.limit, offset: params.offset },
		timeoutMs: 20_000,
	});

// ---------- templates / gallery (v2 F3/F4) ----------

export const listTemplates = (): Promise<TemplateOptionDto[]> =>
	api<unknown>("/templates").then((v) => asList<TemplateOptionDto>(v));

export const listGallery = (): Promise<GalleryAppDto[]> =>
	api<unknown>("/gallery").then((v) => asList<GalleryAppDto>(v));

// ---------- conversations (v2 F6: history / branches) ----------

/**
 * B5：会话列表。includeArchived 为真时带上 ?includeArchived=1（服务端 v2 起支持），
 * 用于展示已归档分支并恢复；旧服务端忽略该参数时列表只含未归档会话。
 */
export const listConversations = (
	projectId: string,
	options: { includeArchived?: boolean } = {},
): Promise<ConversationSummaryDto[]> =>
	api<unknown>(`/projects/${projectId}/conversations`, {
		query: { includeArchived: options.includeArchived ? "1" : undefined },
	}).then((v) => asList<ConversationSummaryDto>(v));

/** B5：恢复归档会话（POST /conversations/:id/unarchive；旧服务端 404 时由 UI 提示）。 */
export const restoreConversation = (conversationId: string): Promise<unknown> =>
	api<unknown>(`/conversations/${conversationId}/unarchive`, {
		method: "POST",
		idempotencyKey: newIdempotencyKey(),
	});

/** Branch a conversation: copies nb_events up to fromSequence (defaults to a current checkpoint). */
export const copyConversation = (
	conversationId: string,
	input: CopyConversationInput = {},
): Promise<ConversationSummaryDto> =>
	api<ConversationSummaryDto>(`/conversations/${conversationId}/copy`, {
		method: "POST",
		body: input,
		idempotencyKey: newIdempotencyKey(),
	});

export const archiveConversation = async (conversationId: string): Promise<unknown> => {
	// 归档路由未写入冻结契约：优先 POST /conversations/:id/archive，
	// 若该路由不存在（404/405）则回退 DELETE /conversations/:id（与项目归档同构的软删语义）。
	try {
		return await api<unknown>(`/conversations/${conversationId}/archive`, {
			method: "POST",
			idempotencyKey: newIdempotencyKey(),
		});
	} catch (err) {
		if (err instanceof ApiError && (err.status === 404 || err.status === 405)) {
			return api<unknown>(`/conversations/${conversationId}`, {
				method: "DELETE",
				idempotencyKey: newIdempotencyKey(),
			});
		}
		throw err;
	}
};

// ---------- export / visibility (v2 F4/F5) ----------

export const exportProject = (projectId: string): Promise<ExportDto> => api<ExportDto>(`/projects/${projectId}/export`);

export const updateProjectVisibility = (projectId: string, visibility: Visibility): Promise<ProjectDto> =>
	api<ProjectDto>(`/projects/${projectId}`, {
		method: "PATCH",
		body: { visibility },
		idempotencyKey: newIdempotencyKey(),
	});
