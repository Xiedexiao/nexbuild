// Transactional multi-row flows behind an injectable interface. The pg/drizzle implementation
// lives in repos/pg-flows.ts; route-level tests fake this seam instead of a real database.
import type { EventNotification, messageImageInput } from "@nexbuild/platform-shared";
import type { ConversationRow, ProjectRow, UserRow } from "@nexbuild/platform-shared/schema";
import type { z } from "zod";
import type { EnqueueTurnResult, GuidanceContext, GuidanceOutcome } from "./turns.ts";

/** Rewrite a copied event payload so ids point at the copy's rows instead of the source rows.
 * Only the documented top-level fields are rewritten: `messageId`, `images[]` entries, and
 * `files[]` entries' ids（message/image/file uuids are disjoint, one map suffices）.
 * Every other payload shape is carried over verbatim (a branch is a faithful copy, not a re-render).
 */
export function remapMessageIds(payload: unknown, idMap: ReadonlyMap<string, string>): unknown {
	if (typeof payload !== "object" || payload === null || Array.isArray(payload)) return payload;
	const record = payload as Record<string, unknown>;
	const messageId = record.messageId;
	if (typeof messageId !== "string") return payload;
	const next: Record<string, unknown> = { ...record, messageId: idMap.get(messageId) ?? messageId };
	if (Array.isArray(record.images)) {
		next.images = record.images.map((id) => (typeof id === "string" ? (idMap.get(id) ?? id) : id));
	}
	if (Array.isArray(record.files)) {
		next.files = record.files.map((file) =>
			typeof file === "object" && file !== null && typeof (file as { id?: unknown }).id === "string"
				? {
						...(file as { id: string; name?: string }),
						id: idMap.get((file as { id: string }).id) ?? (file as { id: string }).id,
					}
				: file,
		);
	}
	return next;
}

export interface CreateProjectInput {
	owner: UserRow;
	/** Display name; also seeds the conversation title. */
	name: string;
	/** slugify(name) — the flow appends a random suffix and retries on unique conflicts. */
	slugBase: string;
	templateKey: string;
	prompt: string;
	/** 文档附件：路由层已抽取纯文本（extractUploadFiles），随首轮落 nb_message_files。 */
	files?: Array<{ fileName: string; text: string; bytes: number }>;
}

export interface CreateProjectOutcome {
	project: ProjectRow;
	conversation: ConversationRow;
	result: EnqueueTurnResult;
	/** Notifications to PUBLISH after commit (conversation.created + turn enqueue events). */
	notifications: EventNotification[];
}

/**
 * F5 fork (二次开发)：create a project shell WITHOUT a first turn — the forked workspace is
 * seeded from the source app's frozen code snapshot at the START of the user's first turn
 * (inside the workspace lock), driven by projects.seed_snapshot_id.
 */
export interface CreateProjectShellInput {
	owner: UserRow;
	name: string;
	slugBase: string;
	templateKey: string;
	/** Source app's frozen snapshot; restored into the workspace by the worker's first turn. */
	seedSnapshotId: string;
}

export interface CreateProjectShellOutcome {
	project: ProjectRow;
	conversation: ConversationRow;
	/** Notifications to PUBLISH after commit (conversation.created). */
	notifications: EventNotification[];
}

export interface AppendTurnContext {
	project: ProjectRow;
	conversation: ConversationRow;
	content: string;
	user: UserRow;
	/** Vision attachments (validated by sendMessageRequest); persisted into nb_message_images. */
	images?: z.infer<typeof messageImageInput>[];
	/** 文档附件：路由层已抽取纯文本（extractDocumentText），落 nb_message_files 并随 prompt 发模型。 */
	files?: Array<{ fileName: string; text: string; bytes: number }>;
}

export interface AppendTurnOutcome {
	result: EnqueueTurnResult;
	notifications: EventNotification[];
}

export interface CancelTurnOutcome {
	turnId: string;
	state: string;
	notifications: EventNotification[];
}

/**
 * F6 conversation branching: deep-copy one conversation's messages + event log up to (and
 * including) `fromSequence` into a NEW conversation of the same project. The branch gets a fresh
 * sequence space starting at 1, no engine session reference (it is a new session), and records its
 * origin via source_conversation_id / copied_from_sequence.
 */
export interface CopyConversationInput {
	source: ConversationRow;
	/** Project that owns both conversations (validated by the route). */
	projectId: string;
	/** Branch point in the source's sequence space, inclusive. */
	fromSequence: number;
	title: string;
}

export interface CopyConversationOutcome {
	conversation: ConversationRow;
	copiedMessages: number;
	copiedEvents: number;
	/** Notifications to PUBLISH after commit (conversation.copied on the new conversation). */
	notifications: EventNotification[];
}

export interface PlatformFlows {
	/** One transaction: project + conversation + conversation.created + first user turn/events. */
	createProjectWithFirstTurn(input: CreateProjectInput): Promise<CreateProjectOutcome>;
	/** One transaction: fork project shell (project + conversation + conversation.created), no turn. */
	createProjectShell(input: CreateProjectShellInput): Promise<CreateProjectShellOutcome>;
	/** One transaction: user message + queued turn + message.created/turn.queued/run.state.changed. */
	appendUserTurn(context: AppendTurnContext): Promise<AppendTurnOutcome>;
	/** One transaction: guidance message attached to the RUNNING turn (mid-run steer, no new turn). */
	appendGuidance(context: GuidanceContext): Promise<GuidanceOutcome>;
	/**
	 * Terminal-cancel a turn that is still `queued` (never claimed by a worker): state=cancelled,
	 * turn.cancelled + run.state.changed events, conversation back to idle when it pointed at this
	 * turn. Returns null when the turn is absent or already claimed (worker abort path instead).
	 */
	cancelQueuedTurn(turnId: string, reason?: string): Promise<CancelTurnOutcome | null>;
	/** One transaction: new branch conversation + copied messages/events + conversation.copied. */
	copyConversation(input: CopyConversationInput): Promise<CopyConversationOutcome>;
}
