// Reachability probe for admin-configured MCP servers. Best-effort only: a spawned process or an
// HTTP response (any status) proves the endpoint is up; a full MCP handshake is out of scope.
import { spawn } from "node:child_process";

export interface McpProbeResult {
	ok: boolean;
	message: string;
}

const PROBE_TIMEOUT_MS = 10_000;

export function probeStdioCommand(
	command: string,
	args: string[],
	env: Record<string, string>,
): Promise<McpProbeResult> {
	return new Promise((resolve) => {
		let settled = false;
		const done = (result: McpProbeResult) => {
			if (settled) return;
			settled = true;
			clearTimeout(timer);
			resolve(result);
		};
		const timer = setTimeout(
			() => done({ ok: false, message: `probe timed out after ${PROBE_TIMEOUT_MS / 1000}s` }),
			PROBE_TIMEOUT_MS,
		);
		const child = spawn(command, args, { env: { ...process.env, ...env }, stdio: "ignore" });
		child.on("error", (error) => done({ ok: false, message: error.message }));
		child.on("spawn", () => {
			child.kill();
			done({ ok: true, message: "process spawned successfully" });
		});
	});
}

export async function probeRemoteEndpoint(url: string, headers: Record<string, string>): Promise<McpProbeResult> {
	const controller = new AbortController();
	const timer = setTimeout(() => controller.abort(), PROBE_TIMEOUT_MS);
	try {
		const response = await fetch(url, { method: "GET", headers, signal: controller.signal });
		// 4xx/5xx still prove reachability; only transport-level failures fail the probe
		return { ok: true, message: `HTTP ${response.status}` };
	} catch (error) {
		return { ok: false, message: error instanceof Error ? error.message : "request failed" };
	} finally {
		clearTimeout(timer);
	}
}
