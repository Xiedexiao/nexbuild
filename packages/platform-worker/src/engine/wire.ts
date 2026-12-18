// Structural types for the pi RPC JSONL wire protocol (packages/coding-agent/docs/rpc.md).
// These describe plain JSON as seen on stdout/stdin; the RpcClient hands parsed objects to
// onEvent listeners, and the worker narrows them with switch (event.type).

export interface WireUsage {
	input?: number;
	output?: number;
	cacheRead?: number;
	cacheWrite?: number;
	totalTokens?: number;
	cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number; total?: number };
}

export interface WireContentBlock {
	type?: string;
	text?: string;
	thinking?: string;
	id?: string;
	name?: string;
	arguments?: unknown;
}

export interface WireMessage {
	role?: string;
	content?: string | WireContentBlock[];
	usage?: WireUsage;
	stopReason?: string;
	errorMessage?: string;
	model?: string;
	provider?: string;
}

export interface WireToolResult {
	content?: WireContentBlock[];
	details?: unknown;
	isError?: boolean;
}

/** Streaming delta inside message_update. Optional fields cover every delta variant. */
export interface WireAssistantDelta {
	type?: string;
	contentIndex?: number;
	delta?: string;
	id?: string;
	toolName?: string;
}

/** extension_ui_request as emitted on stdout (rpc.md "Extension UI Protocol"). */
export interface WireExtensionUiRequest {
	type: "extension_ui_request";
	id: string;
	method: string;
	title?: string;
	options?: string[];
	message?: string;
	placeholder?: string;
	prefill?: string;
	notifyType?: string;
	statusKey?: string;
	statusText?: string;
	widgetKey?: string;
	widgetLines?: string[];
	text?: string;
	timeout?: number;
}

export type WireEvent =
	| { type: "response"; id?: string; command?: string; success?: boolean; error?: string }
	| { type: "agent_start" }
	| { type: "agent_end"; messages?: WireMessage[]; willRetry?: boolean }
	| { type: "agent_settled" }
	| { type: "turn_start" }
	| { type: "turn_end"; message?: WireMessage; toolResults?: WireToolResult[] }
	| { type: "message_start"; message?: WireMessage }
	| { type: "message_update"; usage?: WireUsage; assistantMessageEvent?: WireAssistantDelta }
	| { type: "message_end"; message?: WireMessage }
	| { type: "tool_execution_start"; toolCallId: string; toolName: string; args?: unknown }
	| { type: "tool_execution_update"; toolCallId?: string; toolName?: string; partialResult?: unknown }
	| { type: "tool_execution_end"; toolCallId: string; toolName: string; result?: WireToolResult; isError?: boolean }
	| { type: "auto_retry_start"; attempt?: number; maxAttempts?: number; delayMs?: number; errorMessage?: string }
	| { type: "auto_retry_end"; success?: boolean; attempt?: number; finalError?: string }
	| { type: "compaction_start"; reason?: string }
	| { type: "compaction_end"; reason?: string; aborted?: boolean; errorMessage?: string }
	| { type: "extension_error"; extensionPath?: string; event?: string; error?: string }
	| WireExtensionUiRequest;
