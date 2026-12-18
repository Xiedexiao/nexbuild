// SSE-over-fetch subscription for conversation event streams.
// Uses fetch (not EventSource) so the Authorization header can be sent.
// Reconnects with Last-Event-ID (sequence cursor); server sends `:heartbeat` comments every ~15s.
import type { PlatformEvent } from "@nexbuild/platform-shared";
import { API_BASE, getAccessToken } from "./client";

export interface SseHandle {
	close(): void;
}

export interface SubscribeOptions {
	/** start after this sequence (exclusive). */
	after?: number;
	onEvent: (event: PlatformEvent) => void;
	/** called when the stream connection state changes. */
	onConnectionState?: (state: "connecting" | "open" | "closed" | "error") => void;
	/** called on unrecoverable auth failure (401/403). */
	onUnauthorized?: () => void;
	/** silence watchdog; reconnect if no bytes for this long. Default 45s. */
	silenceTimeoutMs?: number;
}

const DEFAULT_SILENCE_TIMEOUT_MS = 45_000;
const MIN_BACKOFF_MS = 1_000;
const MAX_BACKOFF_MS = 10_000;

export function subscribeConversationEvents(conversationId: string, options: SubscribeOptions): SseHandle {
	let closed = false;
	let controller: AbortController | null = null;
	let lastEventId = options.after !== undefined ? String(options.after) : undefined;
	let backoff = MIN_BACKOFF_MS;
	let silenceTimer: ReturnType<typeof setTimeout> | null = null;

	const clearSilence = () => {
		if (silenceTimer !== null) {
			clearTimeout(silenceTimer);
			silenceTimer = null;
		}
	};
	const armSilence = () => {
		clearSilence();
		silenceTimer = setTimeout(() => {
			// no bytes for too long — force reconnect
			controller?.abort();
		}, options.silenceTimeoutMs ?? DEFAULT_SILENCE_TIMEOUT_MS);
	};

	async function loop(): Promise<void> {
		while (!closed) {
			controller = new AbortController();
			options.onConnectionState?.("connecting");
			try {
				const query = lastEventId !== undefined ? `?after=${encodeURIComponent(lastEventId)}` : "";
				const headers: Record<string, string> = { Accept: "text/event-stream" };
				const token = getAccessToken();
				if (token) headers.Authorization = `Bearer ${token}`;
				if (lastEventId !== undefined) headers["Last-Event-ID"] = lastEventId;
				const response = await fetch(`${API_BASE}/conversations/${conversationId}/events${query}`, {
					headers,
					signal: controller.signal,
				});
				if (response.status === 401 || response.status === 403) {
					options.onConnectionState?.("error");
					options.onUnauthorized?.();
					return;
				}
				if (!response.ok || !response.body) throw new Error(`sse http ${response.status}`);
				options.onConnectionState?.("open");
				backoff = MIN_BACKOFF_MS;
				armSilence();
				await readStream(response.body, (id, data) => {
					armSilence();
					if (id !== undefined) lastEventId = id;
					if (data === undefined) return;
					try {
						const parsed = JSON.parse(data) as PlatformEvent;
						if (typeof parsed.sequence === "number" && typeof parsed.type === "string") {
							options.onEvent(parsed);
						}
					} catch {
						// drop malformed frame
					}
				});
				// stream ended cleanly (server closed) — reconnect after backoff
			} catch {
				if (closed) return;
				options.onConnectionState?.("error");
			}
			clearSilence();
			if (closed) return;
			await sleep(backoff);
			backoff = Math.min(backoff * 2, MAX_BACKOFF_MS);
		}
	}

	void loop();

	return {
		close() {
			closed = true;
			clearSilence();
			controller?.abort();
			options.onConnectionState?.("closed");
		},
	};
}

function sleep(ms: number): Promise<void> {
	return new Promise((resolve) => setTimeout(resolve, ms));
}

/**
 * Parse an SSE byte stream; invoke onFrame(eventId?, data?) for each complete event, and
 * onFrame(undefined, undefined) for comment/heartbeat lines so callers can treat them as
 * "connection alive" (silence-watchdog reset) without receiving a payload.
 */
async function readStream(
	body: ReadableStream<Uint8Array>,
	onFrame: (id: string | undefined, data: string | undefined) => void,
): Promise<void> {
	const reader = body.getReader();
	const decoder = new TextDecoder();
	let buffer = "";
	let currentId: string | undefined;
	let dataLines: string[] = [];
	try {
		for (;;) {
			const { done, value } = await reader.read();
			if (done) return;
			buffer += decoder.decode(value, { stream: true });
			let newline: number;
			// biome-ignore lint/suspicious/noAssignInExpressions: idiomatic stream loop
			while ((newline = buffer.indexOf("\n")) >= 0) {
				const rawLine = buffer.slice(0, newline);
				buffer = buffer.slice(newline + 1);
				const line = rawLine.endsWith("\r") ? rawLine.slice(0, -1) : rawLine;
				if (line === "") {
					// dispatch
					if (dataLines.length > 0) onFrame(currentId, dataLines.join("\n"));
					currentId = undefined;
					dataLines = [];
					continue;
				}
				if (line.startsWith(":")) {
					// comment/heartbeat: no payload, but proves the connection is alive
					onFrame(undefined, undefined);
					continue;
				}
				const colon = line.indexOf(":");
				const field = colon === -1 ? line : line.slice(0, colon);
				let fieldValue = colon === -1 ? "" : line.slice(colon + 1);
				if (fieldValue.startsWith(" ")) fieldValue = fieldValue.slice(1);
				if (field === "event") {
					// type is inside the JSON payload; ignore field
				} else if (field === "id") {
					currentId = fieldValue;
				} else if (field === "data") {
					dataLines.push(fieldValue);
				}
			}
		}
	} finally {
		reader.releaseLock();
	}
}
