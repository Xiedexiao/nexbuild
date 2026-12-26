// Supervised wrapper around pi's RpcClient (exported from @earendil-works/pi-coding-agent root).
//
// Why a wrapper: RpcClient covers start/prompt/abort/onEvent/stop, but the RPC protocol's
// `extension_ui_response` stdin command (rpc.md "Extension UI Responses") has no public method on
// RpcClient in pi 1.1.0, and child-process exit is not surfaced as an event. Both are needed here
// (ask_user answers, crash → turn.failed). We bridge through the client's private `process` field
// with a narrow, documented cast instead of reimplementing the JSONL protocol. If pi renames that
// field, startEngine fails loudly in smoke tests rather than misbehaving silently.

import type { ChildProcess } from "node:child_process";
import { existsSync } from "node:fs";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import type { WireEvent } from "./wire.ts";

interface RpcClientInternals {
	process: ChildProcess | null;
}

function internals(client: RpcClient): RpcClientInternals {
	return client as unknown as RpcClientInternals;
}

/** extension_ui_response stdin command (rpc-types.ts RpcExtensionUIResponse). */
export type ExtensionUiResponseWire =
	| { type: "extension_ui_response"; id: string; value: string }
	| { type: "extension_ui_response"; id: string; confirmed: boolean }
	| { type: "extension_ui_response"; id: string; cancelled: true };

export interface EngineExitInfo {
	code: number | null;
	signal: NodeJS.Signals | null;
}

export interface EngineHandle {
	client: RpcClient;
	/** Write an arbitrary JSONL command to the engine stdin. False when stdin is gone. */
	sendCommand(payload: Record<string, unknown>): boolean;
	/** Write an extension_ui_response directly to the engine stdin. False when stdin is gone. */
	sendUiResponse(response: ExtensionUiResponseWire): boolean;
	/** Subscribe to child-process exit (fires immediately when the process is already gone). */
	onProcessExit(callback: (info: EngineExitInfo) => void): void;
	getStderr(): string;
	pid(): number | undefined;
	stop(): Promise<void>;
}

export interface EngineSpawnOptions {
	cliPath: string;
	cwd: string;
	sessionsDir: string;
	extensionPath: string;
	/** Additional extension packages loaded after extensionPath (repeated -e; missing dirs are skipped) */
	extraExtensionPaths?: string[];
	/** pi session thinking level (--thinking): generation policy (admin thinkingLevel/thinking, default medium); omit = pi default */
	thinkingLevel?: string;
	provider: string;
	modelId: string;
	/** session display name (frozen spawn args: --name <turnId>) */
	sessionName?: string;
	/** fully-built child env (see buildEngineEnv); values win over process.env via RpcClient merge */
	env: Record<string, string>;
}

/** Frozen spawn args: session dir/lockdown/extension loads, plus the optional session name. */
export function buildEngineArgs(options: EngineSpawnOptions): string[] {
	const args = ["--session-dir", options.sessionsDir, "--no-extensions", "-e", options.extensionPath];
	for (const extra of options.extraExtensionPaths ?? []) {
		if (!existsSync(extra)) continue;
		args.push("-e", extra);
	}
	if (options.thinkingLevel !== undefined && options.thinkingLevel !== "") {
		args.push("--thinking", options.thinkingLevel);
	}
	if (options.sessionName !== undefined && options.sessionName !== "") {
		args.push("--name", options.sessionName);
	}
	return args;
}

export async function startEngine(options: EngineSpawnOptions): Promise<EngineHandle> {
	const args = buildEngineArgs(options);
	const client = new RpcClient({
		cliPath: options.cliPath,
		cwd: options.cwd,
		provider: options.provider,
		model: options.modelId,
		args,
		env: options.env,
	});
	try {
		await client.start();
		// start() only waits 100 ms, so extension initialization can outlast the first RPC request.
		// Retry the read-only readiness probe for up to four 30-second request timeouts.
		for (let attempt = 0; attempt < 4; attempt++) {
			try {
				await client.getState();
				break;
			} catch (error) {
				if (
					!(error instanceof Error) ||
					!error.message.startsWith("Timeout waiting for response to get_state. Stderr: ") ||
					attempt === 3
				) {
					throw error;
				}
			}
		}
	} catch (error) {
		try {
			await client.stop();
		} catch {
			// Preserve the startup error if cleanup also fails.
		}
		throw error;
	}
	const bridge = internals(client);
	return {
		client,
		sendCommand(payload) {
			const stdin = bridge.process?.stdin;
			if (stdin === undefined || stdin === null || stdin.destroyed || !stdin.writable) return false;
			stdin.write(`${JSON.stringify(payload)}\n`);
			return true;
		},
		sendUiResponse(response) {
			const stdin = bridge.process?.stdin;
			if (stdin === undefined || stdin === null || stdin.destroyed || !stdin.writable) return false;
			stdin.write(`${JSON.stringify(response)}\n`);
			return true;
		},
		onProcessExit(callback) {
			const child = bridge.process;
			if (child === null || child === undefined) return;
			if (child.exitCode !== null || child.signalCode !== null) {
				callback({ code: child.exitCode, signal: child.signalCode });
				return;
			}
			child.once("exit", (code, signal) => callback({ code, signal }));
		},
		getStderr: () => client.getStderr(),
		pid: () => bridge.process?.pid,
		stop: () => client.stop(),
	};
}

/** Convenience narrowing used by the runner: RpcClient events are wire JSON objects. */
export function asWireEvent(raw: unknown): WireEvent {
	return raw as WireEvent;
}
