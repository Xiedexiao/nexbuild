#!/usr/bin/env node
// NexBuild mock model provider — deterministic OpenAI-compatible endpoint for e2e testing
// the full generation loop without external API keys.
//
// Behavior (stateless, derived from request messages):
//   - last message role === "tool"  -> final assistant text (finish_reason "stop")
//   - otherwise                     -> assistant tool_call: write(index.html | README.md)
// Streaming (SSE chat.completion.chunk) and non-streaming responses are both supported.
//
// Usage: node scripts/mock-provider.mjs [port]   (default 18099)
// Admin provider config: api=openai-completions baseUrl=http://127.0.0.1:18099/v1 apiKey=mock
//                        model id=mock-model

import { createServer } from "node:http";

const PORT = Number.parseInt(process.argv[2] ?? "18099", 10);
const MODEL = "mock-model";

// ---------- full-stack scenario assets (frontend/ + backend/ layout) ----------

const FS_INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>NexBuild Mock Fullstack</title>
<style>body{font-family:system-ui,sans-serif;margin:0;display:flex;align-items:center;justify-content:center;min-height:100vh;background:#0f172a;color:#e2e8f0}main{text-align:center}</style>
</head>
<body>
<main>
<h1>NexBuild Mock Fullstack</h1>
<p id="out">正在调用后端 /api/hello …</p>
<script>
fetch("api/hello")  // 相对路径：在 /preview/{id}/ 与 /apps/{slug}/ 子路径下都解析到各自前缀.then(function (r) { return r.json(); }).then(function (d) {
  document.getElementById("out").textContent = "后端响应：" + d.message;
}).catch(function (e) { document.getElementById("out").textContent = "后端不可用：" + e; });
</script>
</main>
</body>
</html>
`;

const FS_SERVER_JS = `// 零依赖 Node 后端（NexBuild 全栈模板约定：监听 PORT，提供 /health/live 与业务接口）
const http = require("node:http");

const port = Number(process.env.PORT || 3000);

const server = http.createServer((req, res) => {
	res.setHeader("content-type", "application/json; charset=utf-8");
	if (req.url === "/health/live" || req.url === "/health") {
		res.writeHead(200);
		return res.end(JSON.stringify({ ok: true, service: "mock-backend" }));
	}
	if (req.url && req.url.startsWith("/api/hello")) {
		res.writeHead(200);
		return res.end(JSON.stringify({ message: "hello from NexBuild backend", at: new Date().toISOString() }));
	}
	res.writeHead(404);
	res.end(JSON.stringify({ error: "not found", path: req.url }));
});

server.listen(port, "0.0.0.0", () => {
	console.log("[mock-backend] listening on " + port);
});
`;

const FS_BACKEND_PKG = JSON.stringify(
	{ name: "mock-backend", private: true, version: "1.0.0", scripts: { start: "node server.js" } },
	null,
	2,
);

const FS_README = `# NexBuild Mock Fullstack App

frontend/index.html + backend/server.js（零依赖 Node 后端，/api/hello）。
`;

/** OpenAI content may be a plain string or an array of parts (pi sends parts). */
function contentText(content) {
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) => (typeof part === "string" ? part : typeof part?.text === "string" ? part.text : ""))
			.join(" ");
	}
	return "";
}

function isFullstackPrompt(messages) {
	const lastUser = [...messages].reverse().find((m) => m.role === "user");
	const text = contentText(lastUser?.content);
	// 首轮 prompt = 模板 scaffoldPrompt(+骨架前言) + "用户需求：" + 用户原文（worker scaffold.ts）。
	// 关键词只匹配"用户需求："之后的用户原文，避免 react-fullstack 模板提示词自带
	// "全栈/后端"导致 mock 误入全栈场景、覆写平台播种的骨架文件。
	const marker = "用户需求：";
	const at = text.lastIndexOf(marker);
	const userText = at === -1 ? text : text.slice(at + marker.length);
	return /全栈|后端|接口|API/i.test(userText);
}

const INDEX_HTML = `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="UTF-8" />
<meta name="viewport" content="width=device-width, initial-scale=1.0" />
<title>NexBuild Mock App</title>
<style>body{font-family:system-ui,sans-serif;display:flex;align-items:center;justify-content:center;min-height:100vh;margin:0;background:#f6f7f9}main{text-align:center}h1{color:#1f2937}</style>
</head>
<body>
<main>
<h1>NexBuild Mock App</h1>
<p>这是由 mock provider 驱动生成的测试应用。</p>
</main>
</body>
</html>
`;

const README_MD = `# NexBuild Mock App

由 NexBuild 平台 mock provider 生成的测试项目。

- index.html: 应用入口
`;

function nextAssistantTurn(messages) {
	const last = messages[messages.length - 1];
	if (last && last.role === "tool") {
		return {
			kind: "text",
			content: "已完成：工作区文件已生成。你可以启动预览查看效果，或继续提出修改。",
		};
	}
	if (isFullstackPrompt(messages)) {
		const wrote = messages.some(
			(m) =>
				m.role === "assistant" &&
				Array.isArray(m.tool_calls) &&
				m.tool_calls.some((tc) => (tc.function?.arguments ?? "").includes("frontend/index.html")),
		);
		if (!wrote) {
			const mk = (name, args) => ({
				id: `call_mock_${name}_${Math.random().toString(36).slice(2, 8)}`,
				type: "function",
				function: { name: "write", arguments: JSON.stringify(args) },
			});
			return {
				kind: "tool_calls",
				text: "好的，我来创建一个全栈应用（frontend/ + backend/）。",
				toolCalls: [
					mk("frontend", { path: "frontend/index.html", content: FS_INDEX_HTML }),
					mk("backend", { path: "backend/server.js", content: FS_SERVER_JS }),
					mk("pkg", { path: "backend/package.json", content: FS_BACKEND_PKG }),
					mk("readme", { path: "README.md", content: FS_README }),
				],
			};
		}
		return { kind: "text", content: "已完成：全栈应用骨架已就绪（前端 frontend/、后端 backend/）。" };
	}
	const wroteIndex = messages.some(
		(m) =>
			m.role === "assistant" &&
			Array.isArray(m.tool_calls) &&
			m.tool_calls.some((tc) => (tc.function?.arguments ?? "").includes("index.html")),
	);
	const path = wroteIndex ? "README.md" : "index.html";
	const content = wroteIndex ? README_MD : INDEX_HTML;
	return {
		kind: "tool_call",
		text: wroteIndex ? "接下来补充 README。" : "好的，我来创建应用入口页面。",
		toolCall: {
			id: `call_mock_${Math.random().toString(36).slice(2, 10)}`,
			type: "function",
			function: { name: "write", arguments: JSON.stringify({ path, content }) },
		},
	};
}

function json(res, body) {
	res.writeHead(200, { "content-type": "application/json" });
	res.end(JSON.stringify(body));
}

function completionBody(turn, usage) {
	const message =
		turn.kind === "text"
			? { role: "assistant", content: turn.content }
			: turn.kind === "tool_calls"
				? { role: "assistant", content: turn.text, tool_calls: turn.toolCalls }
				: { role: "assistant", content: turn.text, tool_calls: [turn.toolCall] };
	return {
		id: "chatcmpl-mock",
		object: "chat.completion",
		created: Math.floor(Date.now() / 1000),
		model: MODEL,
		choices: [{ index: 0, message, finish_reason: turn.kind === "text" ? "stop" : "tool_calls" }],
		usage,
	};
}

function streamCompletion(res, turn) {
	res.writeHead(200, { "content-type": "text/event-stream", "cache-control": "no-cache" });
	const base = { id: "chatcmpl-mock", object: "chat.completion.chunk", created: Math.floor(Date.now() / 1000), model: MODEL };
	const send = (delta, finish) =>
		res.write(`data: ${JSON.stringify({ ...base, choices: [{ index: 0, delta, finish_reason: finish ?? null }] })}\n\n`);
	send({ role: "assistant", content: "" });
	const text = turn.kind === "text" ? turn.content : turn.text;
	// emit text in small chunks
	for (let i = 0; i < text.length; i += 24) send({ content: text.slice(i, i + 24) });
	const toolCalls = turn.kind === "tool_calls" ? turn.toolCalls : turn.kind === "tool_call" ? [turn.toolCall] : null;
	if (toolCalls !== null) {
		toolCalls.forEach((tc, index) => {
			send({
				tool_calls: [{ index, id: tc.id, type: "function", function: { name: tc.function.name, arguments: "" } }],
			});
		});
		toolCalls.forEach((tc, index) => {
			const args = tc.function.arguments;
			for (let i = 0; i < args.length; i += 256) {
				send({ tool_calls: [{ index, function: { arguments: args.slice(i, i + 256) } }] });
			}
		});
		send({}, "tool_calls");
	} else {
		send({}, "stop");
	}
	res.write(
		`data: ${JSON.stringify({ ...base, choices: [], usage: { prompt_tokens: 42, completion_tokens: 64, total_tokens: 106 } })}\n\n`,
	);
	res.write("data: [DONE]\n\n");
	res.end();
}

const server = createServer((req, res) => {
	const url = new URL(req.url, `http://127.0.0.1:${PORT}`);
	if (req.method === "GET" && (url.pathname === "/v1/models" || url.pathname === "/models")) {
		return json(res, { object: "list", data: [{ id: MODEL, object: "model", owned_by: "nexbuild-mock" }] });
	}
	if (req.method === "GET" && url.pathname === "/health") {
		return json(res, { ok: true });
	}
	if (req.method === "POST" && (url.pathname === "/v1/responses" || url.pathname === "/responses")) {
		// OpenAI Responses API 最小实现：只服务连通性探测（:test）与协议演示，不做流式。
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			let parsed;
			try {
				parsed = JSON.parse(body);
			} catch {
				res.writeHead(400, { "content-type": "application/json" });
				return res.end(JSON.stringify({ error: { message: "invalid json" } }));
			}
			const auth = req.headers.authorization ?? "";
			if (!/^Bearer .+/.test(auth)) {
				res.writeHead(401, { "content-type": "application/json" });
				return res.end(JSON.stringify({ error: { message: "missing api key" } }));
			}
			return json(res, {
				id: `resp_mock_${Date.now()}`,
				object: "response",
				created_at: Math.floor(Date.now() / 1000),
				model: parsed.model ?? "mock-model",
				status: "completed",
				output: [
					{
						type: "message",
						id: "msg_mock_1",
						role: "assistant",
						status: "completed",
						content: [{ type: "output_text", text: "pong (responses)", annotations: [] }],
					},
				],
				usage: { input_tokens: 8, output_tokens: 4, total_tokens: 12 },
			});
		});
		return;
	}
	if (
		req.method === "POST" &&
		(url.pathname === "/v1/chat/completions" || url.pathname === "/chat/completions")
	) {
		let body = "";
		req.on("data", (c) => (body += c));
		req.on("end", () => {
			let parsed;
			try {
				parsed = JSON.parse(body);
			} catch {
				res.writeHead(400, { "content-type": "application/json" });
				return res.end(JSON.stringify({ error: { message: "invalid json" } }));
			}
			// auth check: any non-empty bearer key accepted; missing key -> 401 (exercises admin :test)
			const auth = req.headers.authorization ?? "";
			if (!/^Bearer .+/.test(auth)) {
				res.writeHead(401, { "content-type": "application/json" });
				return res.end(JSON.stringify({ error: { message: "missing api key" } }));
			}
			const turn = nextAssistantTurn(parsed.messages ?? []);
			const usage = { prompt_tokens: 42, completion_tokens: 64, total_tokens: 106 };
			if (parsed.stream) return streamCompletion(res, turn);
			return json(res, completionBody(turn, usage));
		});
		return;
	}
	res.writeHead(404, { "content-type": "application/json" });
	res.end(JSON.stringify({ error: { message: `no route ${req.method} ${url.pathname}` } }));
});

server.listen(PORT, () => {
	console.log(`[mock-provider] OpenAI-compatible mock listening on http://127.0.0.1:${PORT}/v1 (model: ${MODEL})`);
});
