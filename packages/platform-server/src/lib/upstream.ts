// Minimal upstream connectivity tests for admin provider/model "test" actions.
// Provider-level: GET {base}/models (openai-completions / openai-responses / mistral-conversations /
// google-generative-ai all expose a models list), falling back to a 1-token model completion.
// Model-level dialects: POST {base}/chat/completions (completions & mistral), POST {base}/responses
// (openai-responses), POST {base}/models/{id}:generateContent (google), POST {base}/messages
// (anthropic-messages). 10s timeout. No secrets in messages.
import type { ProviderApi } from "@nexbuild/platform-shared";

export interface UpstreamTestResult {
	ok: boolean;
	message: string;
}

export const UPSTREAM_TIMEOUT_MS = 10_000;
const SNIPPET_LIMIT = 200;

/** Join an absolute path onto a base URL, collapsing duplicate slashes. */
export function joinUrl(baseUrl: string, suffix: string): string {
	const trimmedBase = baseUrl.replace(/\/+$/, "");
	const trimmedSuffix = suffix.startsWith("/") ? suffix : `/${suffix}`;
	return `${trimmedBase}${trimmedSuffix}`;
}

async function describeResponse(response: Response): Promise<string> {
	let snippet = "";
	try {
		const text = await response.text();
		snippet = text.slice(0, SNIPPET_LIMIT);
	} catch {
		snippet = "";
	}
	return snippet.length > 0 ? `HTTP ${response.status}: ${snippet}` : `HTTP ${response.status}`;
}

async function safeFetch(
	url: string,
	init: { method: string; headers: Record<string, string>; body?: string },
): Promise<UpstreamTestResult & { status?: number }> {
	try {
		const response = await fetch(url, { ...init, signal: AbortSignal.timeout(UPSTREAM_TIMEOUT_MS) });
		if (response.ok) {
			return { ok: true, message: `${init.method} ${url} -> HTTP ${response.status}`, status: response.status };
		}
		// Per the WS5 contract every upstream outcome is 200 {ok,message}; make auth failures
		// explicit (taskbook: 401/403 -> "认证失败" semantics surfaced in the message).
		const detail = await describeResponse(response);
		if (response.status === 401 || response.status === 403) {
			return { ok: false, message: `authentication failed (认证失败): ${detail}`, status: response.status };
		}
		return { ok: false, message: detail, status: response.status };
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		return { ok: false, message: `request failed: ${reason}` };
	}
}

function authHeaders(api: ProviderApi, apiKey: string | null): Record<string, string> {
	if (api === "anthropic-messages") {
		const headers: Record<string, string> = {
			"content-type": "application/json",
			"anthropic-version": "2023-06-01",
		};
		if (apiKey !== null && apiKey.length > 0) headers["x-api-key"] = apiKey;
		return headers;
	}
	if (api === "google-generative-ai") {
		const headers: Record<string, string> = { "content-type": "application/json" };
		if (apiKey !== null && apiKey.length > 0) headers["x-goog-api-key"] = apiKey;
		return headers;
	}
	const headers: Record<string, string> = { "content-type": "application/json" };
	if (apiKey !== null && apiKey.length > 0) headers.authorization = `Bearer ${apiKey}`;
	return headers;
}

/** Protocols whose upstream exposes an OpenAI-style GET {base}/models listing. */
const MODELS_LIST_APIS: ReadonlySet<ProviderApi> = new Set([
	"openai-completions",
	"openai-responses",
	"mistral-conversations",
	"google-generative-ai",
]);

/** Provider-level test: cheapest request that proves base URL + credentials. */
export async function testProviderConnectivity(
	api: ProviderApi,
	baseUrl: string,
	apiKey: string | null,
	providerModelIds: string[],
): Promise<UpstreamTestResult> {
	if (MODELS_LIST_APIS.has(api)) {
		const result = await safeFetch(joinUrl(baseUrl, "/models"), {
			method: "GET",
			headers: authHeaders(api, apiKey),
		});
		if (result.ok) return { ok: true, message: "GET /models succeeded" };
		// Some compatible gateways reject /models but serve inference; try a 1-token ping.
		const model = providerModelIds[0];
		if (model !== undefined) {
			return testModelCompletion(api, baseUrl, apiKey, model);
		}
		return { ok: false, message: result.message };
	}
	const model = providerModelIds[0];
	if (model === undefined) {
		return { ok: false, message: `provider has no models configured; cannot test ${api}` };
	}
	return testModelCompletion(api, baseUrl, apiKey, model);
}

/** Model-level test: one 1-token completion through the provider dialect. */
export async function testModelCompletion(
	api: ProviderApi,
	baseUrl: string,
	apiKey: string | null,
	modelId: string,
): Promise<UpstreamTestResult> {
	const messages = [{ role: "user", content: "ping" }];
	if (api === "anthropic-messages") {
		const result = await safeFetch(joinUrl(baseUrl, "/messages"), {
			method: "POST",
			headers: authHeaders(api, apiKey),
			body: JSON.stringify({ model: modelId, max_tokens: 1, messages }),
		});
		return { ok: result.ok, message: result.ok ? `model ${modelId} responded` : result.message };
	}
	if (api === "openai-responses") {
		const result = await safeFetch(joinUrl(baseUrl, "/responses"), {
			method: "POST",
			headers: authHeaders(api, apiKey),
			body: JSON.stringify({ model: modelId, input: "ping", max_output_tokens: 16 }),
		});
		return { ok: result.ok, message: result.ok ? `model ${modelId} responded (responses api)` : result.message };
	}
	if (api === "google-generative-ai") {
		const result = await safeFetch(joinUrl(baseUrl, `/models/${encodeURIComponent(modelId)}:generateContent`), {
			method: "POST",
			headers: authHeaders(api, apiKey),
			body: JSON.stringify({
				contents: [{ parts: [{ text: "ping" }] }],
				generationConfig: { maxOutputTokens: 1 },
			}),
		});
		return { ok: result.ok, message: result.ok ? `model ${modelId} responded (gemini)` : result.message };
	}
	// openai-completions and mistral-conversations share the OpenAI-style chat dialect.
	const result = await safeFetch(joinUrl(baseUrl, "/chat/completions"), {
		method: "POST",
		headers: authHeaders(api, apiKey),
		body: JSON.stringify({ model: modelId, max_tokens: 1, messages }),
	});
	return { ok: result.ok, message: result.ok ? `model ${modelId} responded` : result.message };
}
