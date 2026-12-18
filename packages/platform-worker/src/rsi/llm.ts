// 最小多协议聊天补全客户端（RSI 提案步骤使用）：只依赖 fetch，不引入额外 SDK。
// 支持平台 5 种 provider 协议的最简请求形状；超时或非 2xx 抛出可读错误。
import type { ProviderApi } from "@nexbuild/platform-shared";

export interface ChatModelEndpoint {
	api: ProviderApi;
	baseUrl: string;
	apiKey: string | null;
	modelId: string;
}

const DEFAULT_TIMEOUT_MS = 120_000;
const MAX_OUTPUT_TOKENS = 4096;

function joinUrl(baseUrl: string, suffix: string): string {
	return `${baseUrl.replace(/\/+$/, "")}${suffix}`;
}

function authHeaders(api: ProviderApi, apiKey: string | null): Record<string, string> {
	if (api === "anthropic-messages") {
		const headers: Record<string, string> = { "content-type": "application/json", "anthropic-version": "2023-06-01" };
		if (apiKey !== null && apiKey !== "") headers["x-api-key"] = apiKey;
		return headers;
	}
	if (api === "google-generative-ai") {
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (apiKey !== null && apiKey !== "") headers["x-goog-api-key"] = apiKey;
		return headers;
	}
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (apiKey !== null && apiKey !== "") headers.authorization = `Bearer ${apiKey}`;
	return headers;
}

function textFromOpenAiCompletions(payload: unknown): string {
	const choices = (payload as { choices?: Array<{ message?: { content?: unknown } }> })?.choices;
	const content = choices?.[0]?.message?.content;
	if (typeof content === "string") return content;
	if (Array.isArray(content)) {
		return content
			.map((part) =>
				typeof part === "object" && part !== null ? String((part as { text?: unknown }).text ?? "") : "",
			)
			.join("");
	}
	return "";
}

function textFromResponses(payload: unknown): string {
	const record = payload as { output_text?: unknown; output?: Array<{ content?: Array<{ text?: unknown }> }> };
	if (typeof record?.output_text === "string") return record.output_text;
	const chunks: string[] = [];
	for (const item of record?.output ?? []) {
		for (const part of item.content ?? []) {
			if (typeof part.text === "string") chunks.push(part.text);
		}
	}
	return chunks.join("");
}

function textFromAnthropic(payload: unknown): string {
	const content = (payload as { content?: Array<{ type?: string; text?: unknown }> })?.content ?? [];
	return content.map((block) => (typeof block.text === "string" ? block.text : "")).join("");
}

function textFromGemini(payload: unknown): string {
	const candidates = (payload as { candidates?: Array<{ content?: { parts?: Array<{ text?: unknown }> } }> })
		?.candidates;
	const parts = candidates?.[0]?.content?.parts ?? [];
	return parts.map((part) => (typeof part.text === "string" ? part.text : "")).join("");
}

export interface CallChatModelOptions extends ChatModelEndpoint {
	system: string;
	user: string;
	timeoutMs?: number;
}

export interface CallChatVisionModelOptions extends CallChatModelOptions {
	/** Base64 PNG images (without the data: prefix), in display order. */
	images: string[];
}

export async function callChatModel(options: CallChatModelOptions): Promise<string> {
	const { api, baseUrl, apiKey, modelId, system, user } = options;
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const { url, body } = buildChatRequest({ api, baseUrl, modelId, system, user, images: [] });
	return requestChatCompletion({ api, apiKey, url, body, timeoutMs });
}

/**
 * Send one system+user turn with attached PNG images (base64) to a vision-capable model. Supports
 * the OpenAI-compatible, Responses, Anthropic and Gemini wire shapes used elsewhere in this file.
 */
export async function callChatVisionModel(options: CallChatVisionModelOptions): Promise<string> {
	const { api, baseUrl, apiKey, modelId, system, user, images } = options;
	if (images.length === 0) return callChatModel(options);
	const timeoutMs = options.timeoutMs ?? DEFAULT_TIMEOUT_MS;
	const { url, body } = buildChatRequest({ api, baseUrl, modelId, system, user, images });
	return requestChatCompletion({ api, apiKey, url, body, timeoutMs });
}

function buildChatRequest(input: {
	api: ProviderApi;
	baseUrl: string;
	modelId: string;
	system: string;
	user: string;
	images: string[];
}): { url: string; body: unknown } {
	const { api, baseUrl, modelId, system, user, images } = input;
	if (api === "anthropic-messages") {
		const content =
			images.length === 0
				? user
				: [
						...images.map((data) => ({
							type: "image",
							source: { type: "base64", media_type: "image/png", data },
						})),
						{ type: "text", text: user },
					];
		return {
			url: joinUrl(baseUrl, "/messages"),
			body: { model: modelId, max_tokens: MAX_OUTPUT_TOKENS, system, messages: [{ role: "user", content }] },
		};
	}
	if (api === "openai-responses") {
		const userContent =
			images.length === 0
				? user
				: [
						...images.map((data) => ({ type: "input_image", image_url: `data:image/png;base64,${data}` })),
						{ type: "input_text", text: user },
					];
		return {
			url: joinUrl(baseUrl, "/responses"),
			body: {
				model: modelId,
				max_output_tokens: MAX_OUTPUT_TOKENS,
				input: [
					{ role: "system", content: system },
					{ role: "user", content: userContent },
				],
			},
		};
	}
	if (api === "google-generative-ai") {
		const parts =
			images.length === 0
				? [{ text: `${system}\n\n${user}` }]
				: [
						...images.map((data) => ({ inline_data: { mime_type: "image/png", data } })),
						{ text: `${system}\n\n${user}` },
					];
		return {
			url: joinUrl(baseUrl, `/models/${encodeURIComponent(modelId)}:generateContent`),
			body: {
				contents: [{ role: "user", parts }],
				generationConfig: { maxOutputTokens: MAX_OUTPUT_TOKENS },
			},
		};
	}
	const userContent =
		images.length === 0
			? user
			: [
					{ type: "text", text: user },
					...images.map((data) => ({ type: "image_url", image_url: { url: `data:image/png;base64,${data}` } })),
				];
	return {
		url: joinUrl(baseUrl, "/chat/completions"),
		body: {
			model: modelId,
			max_tokens: MAX_OUTPUT_TOKENS,
			temperature: 0.2,
			messages: [
				{ role: "system", content: system },
				{ role: "user", content: userContent },
			],
		},
	};
}

async function requestChatCompletion(input: {
	api: ProviderApi;
	apiKey: string | null;
	url: string;
	body: unknown;
	timeoutMs: number;
}): Promise<string> {
	const { api, apiKey, url, body, timeoutMs } = input;
	let response: Response;
	try {
		response = await fetch(url, {
			method: "POST",
			headers: authHeaders(api, apiKey),
			body: JSON.stringify(body),
			signal: AbortSignal.timeout(timeoutMs),
		});
	} catch (error) {
		throw new Error(`模型请求失败：${error instanceof Error ? error.message : String(error)}`);
	}
	const text = await response.text();
	if (!response.ok) {
		throw new Error(`模型返回 HTTP ${response.status}：${text.slice(0, 400)}`);
	}
	let payload: unknown;
	try {
		payload = JSON.parse(text);
	} catch {
		throw new Error(`模型返回非 JSON 响应：${text.slice(0, 200)}`);
	}
	let content: string;
	if (api === "anthropic-messages") content = textFromAnthropic(payload);
	else if (api === "openai-responses") content = textFromResponses(payload);
	else if (api === "google-generative-ai") content = textFromGemini(payload);
	else content = textFromOpenAiCompletions(payload);
	if (content.trim() === "") throw new Error("模型返回空内容");
	return content;
}
