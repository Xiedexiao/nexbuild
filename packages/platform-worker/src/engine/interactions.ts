// Waiting for a user's interaction answer: platform-server PUBLISHes JSON on nb:inter:{id} after
// POST /interactions/:id/respond. A dedicated subscriber connection (ioredis duplicate) listens
// until an answer arrives, the wait is cancelled (turn cancel/shutdown), or the timeout expires.
import type { Redis } from "ioredis";
import { interactionChannel } from "../lib/redis.ts";

export interface AnswerMessage {
	answer: unknown;
	answeredBy: string | null;
}

export interface AnswerWait {
	/** resolves with the answer, or null on timeout/cancel */
	promise: Promise<AnswerMessage | null>;
	cancel(): void;
}

export type SubscriberFactory = () => Redis;

/** Wire reply shapes accepted by the engine's extension-ui request (see rpc extension_ui_response). */
export type ExtensionUiReply =
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; value: string };

/**
 * Reply that unblocks the engine's pending extension-ui request when the wait is cancelled.
 * pi parks the agent loop on this request until it is answered — session.abort() cannot settle
 * it (waitForIdle hangs while the run is parked here) — so the turn-cancel path MUST answer
 * the request even though the answer is discarded; the abort requested alongside ends the run.
 */
export function cancelledUiReply(method: string, id: string, value: string): ExtensionUiReply {
	if (method === "confirm") return { type: "extension_ui_response", id, confirmed: false };
	return { type: "extension_ui_response", id, value };
}

/** Row-status polling fallback (frozen convention): reads nb_interactions in case pub/sub is missed. */
export type AnswerPoller = () => Promise<AnswerMessage | null>;

export interface WaitForAnswerOptions {
	pollAnswer?: AnswerPoller;
	pollIntervalMs?: number;
}

const DEFAULT_POLL_INTERVAL_MS = 3_000;

function parseAnswerMessage(raw: string): AnswerMessage {
	let parsed: unknown;
	try {
		parsed = JSON.parse(raw);
	} catch {
		return { answer: raw, answeredBy: null };
	}
	if (typeof parsed === "object" && parsed !== null && "answer" in parsed) {
		const record = parsed as { answer?: unknown; answeredBy?: unknown };
		return {
			answer: record.answer,
			answeredBy: typeof record.answeredBy === "string" ? record.answeredBy : null,
		};
	}
	return { answer: parsed, answeredBy: null };
}

export function waitForInteractionAnswer(
	factory: SubscriberFactory,
	interactionId: string,
	timeoutMs: number,
	options: WaitForAnswerOptions = {},
): AnswerWait {
	const subscriber = factory();
	let settled = false;
	let resolveFn: (value: AnswerMessage | null) => void = () => {};
	let timer: NodeJS.Timeout | undefined;
	let pollTimer: NodeJS.Timeout | undefined;

	const finish = (value: AnswerMessage | null): void => {
		if (settled) return;
		settled = true;
		if (timer !== undefined) clearTimeout(timer);
		if (pollTimer !== undefined) clearInterval(pollTimer);
		resolveFn(value);
		try {
			subscriber.unsubscribe().catch(() => {});
		} catch {
			// ignore
		}
		try {
			subscriber.disconnect();
		} catch {
			// ignore
		}
	};

	const promise = new Promise<AnswerMessage | null>((resolve) => {
		resolveFn = resolve;
	});

	subscriber.on("message", (_channel: string, raw: string) => {
		finish(parseAnswerMessage(raw));
	});
	subscriber.subscribe(interactionChannel(interactionId)).catch(() => {
		// subscription failed — the row poller (when present) still covers the answer path
	});
	if (options.pollAnswer !== undefined) {
		const poller = options.pollAnswer;
		pollTimer = setInterval(() => {
			poller()
				.then((answer) => {
					if (answer !== null) finish(answer);
				})
				.catch(() => {});
		}, options.pollIntervalMs ?? DEFAULT_POLL_INTERVAL_MS);
	}
	timer = setTimeout(() => finish(null), timeoutMs);

	return { promise, cancel: () => finish(null) };
}
