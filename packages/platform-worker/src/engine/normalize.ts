// Pure normalization helpers: pi RPC wire events → PlatformEvent payloads (ws3 spec §2.8).
// No DB/redis/IO here except fs-existence inputs passed in by the caller; everything is unit-testable.
import { TOOL_RESULT_SUMMARY_LIMIT, truncateSummary, type UsageSnapshot } from "@nexbuild/platform-shared";
import type { WireMessage, WireToolResult, WireUsage } from "./wire.ts";

export const ARGS_SUMMARY_LIMIT = 200;
export const DELTA_FLUSH_INTERVAL_MS = 250;
export const DELTA_FLUSH_BYTES = 2048;

export type DeltaChannel = "message" | "reasoning";

export interface DeltaFlush {
	channel: DeltaChannel;
	messageId: string;
	delta: string;
}

interface AggregateBuffer {
	channel: DeltaChannel;
	messageId: string;
	text: string;
	bytes: number;
	firstAtMs: number;
}

/**
 * Buffers streaming deltas per (channel, messageId) and flushes when a buffer reaches
 * DELTA_FLUSH_BYTES (checked on push) or DELTA_FLUSH_INTERVAL_MS age (checked via due()).
 * The caller drives time: push()/due(now)/flushAll() return the flushes to emit.
 */
export class DeltaAggregator {
	private buffers = new Map<string, AggregateBuffer>();
	private maxAgeMs: number;
	private maxBytes: number;

	constructor(maxAgeMs = DELTA_FLUSH_INTERVAL_MS, maxBytes = DELTA_FLUSH_BYTES) {
		this.maxAgeMs = maxAgeMs;
		this.maxBytes = maxBytes;
	}

	private static key(channel: DeltaChannel, messageId: string): string {
		return `${channel}\u0000${messageId}`;
	}

	private take(key: string): DeltaFlush | undefined {
		const buffer = this.buffers.get(key);
		if (buffer === undefined || buffer.text === "") {
			this.buffers.delete(key);
			return undefined;
		}
		this.buffers.delete(key);
		return { channel: buffer.channel, messageId: buffer.messageId, delta: buffer.text };
	}

	push(channel: DeltaChannel, messageId: string, delta: string, nowMs: number): DeltaFlush[] {
		if (delta === "") return [];
		const key = DeltaAggregator.key(channel, messageId);
		const buffer = this.buffers.get(key) ?? { channel, messageId, text: "", bytes: 0, firstAtMs: nowMs };
		buffer.text += delta;
		buffer.bytes += Buffer.byteLength(delta, "utf8");
		this.buffers.set(key, buffer);
		if (buffer.bytes >= this.maxBytes) {
			const flush = this.take(key);
			return flush === undefined ? [] : [flush];
		}
		return [];
	}

	due(nowMs: number): DeltaFlush[] {
		const flushes: DeltaFlush[] = [];
		for (const [key, buffer] of this.buffers) {
			if (nowMs - buffer.firstAtMs >= this.maxAgeMs) {
				const flush = this.take(key);
				if (flush !== undefined) flushes.push(flush);
			}
		}
		return flushes;
	}

	flushAll(): DeltaFlush[] {
		const flushes: DeltaFlush[] = [];
		for (const key of [...this.buffers.keys()]) {
			const flush = this.take(key);
			if (flush !== undefined) flushes.push(flush);
		}
		return flushes;
	}

	/** Drop only the buffers of one message (used before agent.message.completed). */
	flushMessage(messageId: string): DeltaFlush[] {
		const flushes: DeltaFlush[] = [];
		for (const channel of ["message", "reasoning"] as const) {
			const flush = this.take(DeltaAggregator.key(channel, messageId));
			if (flush !== undefined) flushes.push(flush);
		}
		return flushes;
	}
}

function asRecord(value: unknown): Record<string, unknown> | undefined {
	if (typeof value !== "object" || value === null) return undefined;
	return value as Record<string, unknown>;
}

/** agent.tool.started summary: args JSON truncated to 200; path from args.path or bash command. */
export function summarizeToolArgs(
	toolName: string,
	args: unknown,
): { argsSummary: string | undefined; path: string | undefined } {
	const record = asRecord(args);
	let argsSummary: string | undefined;
	if (record !== undefined) {
		try {
			argsSummary = truncateSummary(JSON.stringify(record), ARGS_SUMMARY_LIMIT);
		} catch {
			argsSummary = undefined;
		}
	} else if (args !== undefined && args !== null) {
		argsSummary = truncateSummary(String(args), ARGS_SUMMARY_LIMIT);
	}
	let path: string | undefined;
	if (record !== undefined) {
		if (typeof record.path === "string") {
			path = record.path;
		} else if (toolName === "bash" && typeof record.command === "string") {
			path = truncateSummary(record.command, ARGS_SUMMARY_LIMIT);
		}
	}
	return { argsSummary, path };
}

/** agent.tool.completed result summary: joined text blocks truncated to 512. */
export function summarizeToolResult(result: WireToolResult | undefined): string | undefined {
	if (result === undefined) return undefined;
	const blocks = result.content;
	if (Array.isArray(blocks)) {
		const text = blocks
			.filter((block) => block?.type === "text" && typeof block.text === "string")
			.map((block) => block.text ?? "")
			.join("\n");
		if (text !== "") return truncateSummary(text, TOOL_RESULT_SUMMARY_LIMIT);
	}
	try {
		return truncateSummary(JSON.stringify(result), TOOL_RESULT_SUMMARY_LIMIT);
	} catch {
		return undefined;
	}
}

export function usageSnapshot(usage: WireUsage | undefined): UsageSnapshot | undefined {
	if (usage === undefined) return undefined;
	return {
		inputTokens: usage.input ?? 0,
		outputTokens: usage.output ?? 0,
		cacheReadTokens: usage.cacheRead ?? 0,
		cacheWriteTokens: usage.cacheWrite ?? 0,
	};
}

/** Total cost in micro-units for nb_token_usage.cost_estimate. */
export function costMicros(usage: WireUsage | undefined): number | undefined {
	const total = usage?.cost?.total;
	if (typeof total !== "number" || !Number.isFinite(total)) return undefined;
	return Math.round(total * 1_000_000);
}

/** Joined text content of an assistant (or any) wire message. */
export function messageText(message: WireMessage | undefined): string {
	const content = message?.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((block) => block?.type === "text" && typeof block.text === "string")
		.map((block) => block.text ?? "")
		.join("\n");
}

/** Engine-level failure carried by an assistant message (stopReason "error"). */
export function messageFailure(message: WireMessage | undefined): string | undefined {
	if (message?.stopReason !== "error") return undefined;
	return message.errorMessage ?? "engine reported a message error without details";
}

export function isAbortedMessage(message: WireMessage | undefined): boolean {
	return message?.stopReason === "aborted";
}

/** write → created when the path did not exist before the tool ran, else modified; edit → modified. */
export function toolFileChange(toolName: string, existedBefore: boolean): "created" | "modified" | undefined {
	if (toolName === "write") return existedBefore ? "modified" : "created";
	if (toolName === "edit") return "modified";
	return undefined;
}

export function isFileTool(toolName: string): boolean {
	return toolName === "write" || toolName === "edit";
}
