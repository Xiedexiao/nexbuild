// SSE plumbing: frame serialization (frozen wire format) and a registry of live raw responses
// so graceful shutdown can terminate hijacked streams (server.close() would wait forever).

import type { ServerResponse } from "node:http";
import type { PlatformEvent } from "@nexbuild/platform-shared";

/** One SSE frame: id=sequence, event=type, data=PlatformEvent JSON (frozen §5 wire format). */
export function formatSseFrame(event: PlatformEvent): string {
	return `id: ${event.sequence}\nevent: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`;
}

/** Comment frame keeping proxies from closing an idle stream (every 15s). */
export const SSE_HEARTBEAT_FRAME = ":heartbeat\n\n";

/** Terminal frame written when the stream itself fails; clients reconnect with Last-Event-ID. */
export function formatStreamErrorFrame(code: string, message: string): string {
	return `event: stream.error\ndata: ${JSON.stringify({ code, message })}\n\n`;
}

export interface SseRegistry {
	add(response: ServerResponse): void;
	remove(response: ServerResponse): void;
	closeAll(): void;
	readonly size: number;
}

export function createSseRegistry(): SseRegistry {
	const responses = new Set<ServerResponse>();
	return {
		add(response: ServerResponse): void {
			responses.add(response);
		},
		remove(response: ServerResponse): void {
			responses.delete(response);
		},
		closeAll(): void {
			for (const response of responses) {
				try {
					if (!response.writableEnded) response.end();
				} catch {
					// socket already gone
				}
				response.destroy();
			}
			responses.clear();
		},
		get size(): number {
			return responses.size;
		},
	};
}
