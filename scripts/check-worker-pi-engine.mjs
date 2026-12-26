#!/usr/bin/env node
// Exercise the worker's real RPC adapter against a Pi CLI using only a local faux provider.
// Usage: node scripts/check-worker-pi-engine.mjs [absolute-cli-path]
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { once } from "node:events";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { RpcClient } from "@earendil-works/pi-coding-agent";
import { NB_ASK_TITLE_PREFIX } from "../packages/platform-worker/src/engine/guards.ts";
import { startEngine } from "../packages/platform-worker/src/engine/rpc-driver.ts";
import { buildEngineEnv, resolveEngineExtensionPaths } from "../packages/platform-worker/src/lib/env.ts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "..");
const cliPath = resolve(
	process.argv[2] ||
		process.env.PI_CLI_PATH ||
		join(root, "deploy/pi-engine/node_modules/@earendil-works/pi-coding-agent/dist/bundle/cli.js"),
);
const provider = "nexbuild-worker-smoke";
const model = "local-smoke-model";
const fileContent = "Pi worker RPC smoke passed.\n";
const finalText = "Worker engine smoke completed.";
const plannedTools = [
	{ name: "write", args: { path: "smoke.txt", content: fileContent } },
	{ name: "ask_user", args: { kind: "input", question: "Smoke input" } },
	{ name: "ask_user", args: { kind: "select", question: "Smoke select", options: ["allow", "deny"] } },
	{ name: "ask_user", args: { kind: "confirm", question: "Smoke confirm" } },
];
const temporaryRoot = await mkdtemp(join(tmpdir(), "nb-pi-engine-smoke-"));
const workspace = join(temporaryRoot, "workspace");
const home = join(temporaryRoot, "home");
const agentDir = join(home, ".pi", "agent");
const seenEvents = [];
const seenUiMethods = [];
const failures = [];
let requestCount = 0;
let engine;
let unsubscribe;

const server = createServer(async (request, response) => {
	try {
		assert.equal(request.method, "POST");
		assert.equal(request.url, "/v1/chat/completions");
		let body = "";
		for await (const chunk of request) body += chunk;
		const parsed = JSON.parse(body);
		assert.equal(parsed.model, model);
		assert.equal(parsed.stream, true);
		requestCount += 1;
		assert.ok(requestCount <= 5, "The faux provider received an unexpected retry or loop");
		const completed = parsed.messages.filter((message) => message.role === "tool").length;
		const tool = plannedTools[completed];
		if (tool) {
			assert.ok(parsed.tools.some((candidate) => candidate.function.name === tool.name), `${tool.name} is missing`);
		}
		response.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
		const base = {
			id: `chatcmpl-smoke-${requestCount}`,
			object: "chat.completion.chunk",
			created: Math.floor(Date.now() / 1000),
			model,
		};
		const send = (delta, finishReason = null) => {
			response.write(
				`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finishReason }] })}\n\n`,
			);
		};
		send({ role: "assistant", content: "" });
		if (tool) {
			send({
				tool_calls: [
					{
						index: 0,
						id: `call_smoke_${completed}`,
						type: "function",
						function: { name: tool.name, arguments: "" },
					},
				],
			});
			send({ tool_calls: [{ index: 0, function: { arguments: JSON.stringify(tool.args) } }] });
			send({}, "tool_calls");
		} else {
			send({ content: finalText });
			send({}, "stop");
		}
		response.write(
			`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 16, completion_tokens: 8, total_tokens: 24 } })}\n\n`,
		);
		response.end("data: [DONE]\n\n");
	} catch (error) {
		failures.push(error);
		if (!response.headersSent) response.writeHead(500, { "content-type": "application/json" });
		response.end(JSON.stringify({ error: { message: "Faux provider assertion failed" } }));
	}
});

try {
	await Promise.all([mkdir(workspace, { recursive: true }), mkdir(agentDir, { recursive: true })]);
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert.ok(address && typeof address === "object");
	await writeFile(
		join(agentDir, "models.json"),
		JSON.stringify({
			providers: {
				[provider]: {
					api: "openai-completions",
					baseUrl: `http://127.0.0.1:${address.port}/v1`,
					apiKey: "local-faux-provider",
					models: [
						{
							id: model,
							name: "Local smoke model",
							reasoning: false,
							input: ["text"],
							cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
							contextWindow: 32768,
							maxTokens: 4096,
						},
					],
				},
			},
		}),
		{ mode: 0o600 },
	);
	// RpcClient merges process.env. Shadow every inherited variable before allowing only the
	// toolchain path and temporary config, so real provider credentials cannot reach this run.
	const isolatedEnv = Object.fromEntries(Object.keys(process.env).map((key) => [key, ""]));
	const env = buildEngineEnv({ ...isolatedEnv, PATH: process.env.PATH, LANG: "C.UTF-8" }, home, agentDir, {
		workspace,
		conversationId: "pi-engine-smoke",
		turnId: "pi-engine-smoke",
	});
	const version = execFileSync(process.execPath, [cliPath, "--version"], {
		env,
		cwd: workspace,
		encoding: "utf8",
		timeout: 30_000,
	}).trim();
	if (process.env.PI_ENGINE_EXPECTED_VERSION) assert.equal(version, process.env.PI_ENGINE_EXPECTED_VERSION);
	const options = {
		cliPath,
		cwd: workspace,
		sessionsDir: join(workspace, ".sessions"),
		extensionPath: join(root, "packages/platform-worker/src/engine/platform-ext.ts"),
		provider,
		modelId: model,
		thinkingLevel: "off",
		extraExtensionPaths: resolveEngineExtensionPaths(process.env),
		env,
	};
	engine = await startEngine(options);
	assert.doesNotMatch(engine.getStderr(), /Failed to load extension:/i);
	assert.ok(engine.client instanceof RpcClient, "The worker must use its existing workspace RpcClient");
	assert.ok(engine.pid(), "The worker did not expose its engine child process");
	unsubscribe = engine.client.onEvent((event) => {
		seenEvents.push(event);
		if (event.type !== "extension_ui_request" || !event.title?.startsWith(NB_ASK_TITLE_PREFIX)) return;
		seenUiMethods.push(event.method);
		const reply =
			event.method === "confirm"
				? { type: "extension_ui_response", id: event.id, confirmed: true }
				: { type: "extension_ui_response", id: event.id, value: event.method === "select" ? "allow" : "approved" };
		if (!engine.sendUiResponse(reply)) failures.push(new Error("The extension UI bridge rejected a response"));
	});
	assert.equal((await engine.client.getState()).model?.id, model);
	const rawResponse = await new Promise((resolveResponse, rejectResponse) => {
		const timer = setTimeout(() => {
			stopListening();
			rejectResponse(new Error("The worker's direct RPC command did not receive a response"));
		}, 5_000);
		const stopListening = engine.client.onEvent((event) => {
			if (event.type !== "response" || event.id !== "nb_smoke_direct_state") return;
			clearTimeout(timer);
			stopListening();
			resolveResponse(event);
		});
		if (!engine.sendCommand({ type: "get_state", id: "nb_smoke_direct_state" })) {
			clearTimeout(timer);
			stopListening();
			rejectResponse(new Error("The worker's direct RPC bridge rejected a command"));
		}
	});
	assert.equal(rawResponse.success, true);
	assert.equal((await engine.client.newSession()).cancelled, false);
	const selected = await engine.client.setModel(provider, model);
	assert.equal(selected.provider, provider);
	assert.equal(selected.id, model);
	await engine.client.setAutoRetry(false);
	await engine.client.promptAndWait("Run the local worker engine smoke checks.", undefined, 30_000);
	assert.equal(failures.length, 0, failures.map(String).join("\n"));
	assert.equal(requestCount, plannedTools.length + 1);
	assert.equal(await readFile(join(workspace, "smoke.txt"), "utf8"), fileContent);
	assert.deepEqual(seenUiMethods, ["input", "select", "confirm"]);
	const toolResults = seenEvents.filter((event) => event.type === "tool_execution_end");
	assert.equal(toolResults.length, plannedTools.length);
	assert.ok(toolResults.every((event) => event.isError !== true && event.result?.isError !== true));
	assert.deepEqual(
		toolResults.filter((event) => event.toolName === "ask_user").map((event) => event.result?.details?.answer),
		["approved", "allow", "是（用户已确认）"],
	);
	assert.ok(seenEvents.some((event) => event.type === "message_update"), "Streaming events were not received");
	assert.equal(seenEvents.filter((event) => event.type === "extension_error").length, 0);
	assert.equal(await engine.client.getLastAssistantText(), finalText);
	const savedState = await engine.client.getState();
	assert.ok(savedState.sessionFile, "The completed session has no persisted file");
	assert.equal(savedState.isStreaming, false);
	assert.equal((await engine.client.newSession()).cancelled, false);
	assert.notEqual((await engine.client.getState()).sessionId, savedState.sessionId);
	assert.equal((await engine.client.switchSession(savedState.sessionFile)).cancelled, false);
	assert.equal((await engine.client.getState()).sessionId, savedState.sessionId);
	assert.equal(await engine.client.getLastAssistantText(), finalText);
	unsubscribe();
	unsubscribe = undefined;
	await engine.stop();
	engine = await startEngine(options);
	assert.doesNotMatch(engine.getStderr(), /Failed to load extension:/i);
	assert.equal((await engine.client.switchSession(savedState.sessionFile)).cancelled, false);
	assert.equal((await engine.client.getState()).sessionId, savedState.sessionId);
	assert.equal(await engine.client.getLastAssistantText(), finalText);
	assert.equal(failures.length, 0, failures.map(String).join("\n"));
	console.log(
		JSON.stringify({
			ok: true,
			version,
			cliPath,
			checks: [
				"start",
				"get_state",
				"send_command",
				"new_session",
				"set_model",
				"prompt",
				"stream",
				"write",
				"ask_user",
				"switch",
				"reopen",
			],
			providerRequests: requestCount,
		}),
	);
} finally {
	unsubscribe?.();
	try {
		await engine?.stop();
	} finally {
		server.closeAllConnections();
		server.closeIdleConnections();
		server.unref();
		await rm(temporaryRoot, { recursive: true, force: true });
	}
}
