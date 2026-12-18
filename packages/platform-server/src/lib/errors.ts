// Unified error model: ApiError -> { error: { code, message, details?, retryable? } } (§5).
import type { ApiErrorBody, ErrorCode } from "@nexbuild/platform-shared";
import type { FastifyInstance } from "fastify";
import type { ZodError } from "zod";

export class ApiError extends Error {
	readonly statusCode: number;
	readonly code: ErrorCode;
	readonly details: unknown;
	readonly retryable: boolean | undefined;
	/** Seconds the client should wait before retrying; emitted as Retry-After (429/503). */
	readonly retryAfterSeconds: number | undefined;

	constructor(
		statusCode: number,
		code: ErrorCode,
		message: string,
		details?: unknown,
		retryable?: boolean,
		retryAfterSeconds?: number,
	) {
		super(message);
		this.name = "ApiError";
		this.statusCode = statusCode;
		this.code = code;
		this.details = details;
		this.retryable = retryable;
		this.retryAfterSeconds = retryAfterSeconds;
	}

	static unauthorized(message = "authentication required"): ApiError {
		return new ApiError(401, "AUTH_REQUIRED", message);
	}
	static forbidden(message = "forbidden"): ApiError {
		return new ApiError(403, "FORBIDDEN", message);
	}
	static notFound(message = "resource not found"): ApiError {
		return new ApiError(404, "NOT_FOUND", message);
	}
	static conflict(message: string, details?: unknown): ApiError {
		return new ApiError(409, "CONFLICT", message, details);
	}
	static validation(message: string, details?: unknown): ApiError {
		return new ApiError(400, "VALIDATION", message, details);
	}
	static quotaExceeded(message: string, details?: unknown): ApiError {
		return new ApiError(429, "QUOTA_EXCEEDED", message, details, true);
	}
	static rateLimited(message = "too many requests", retryAfterSeconds?: number): ApiError {
		return new ApiError(429, "RATE_LIMITED", message, undefined, true, retryAfterSeconds);
	}
	static upstream(message: string, details?: unknown): ApiError {
		return new ApiError(502, "UPSTREAM", message, details, true);
	}
	static internal(message = "internal error"): ApiError {
		return new ApiError(500, "INTERNAL", message, undefined, true);
	}
}

export interface MappedError {
	statusCode: number;
	body: ApiErrorBody;
}

function isZodErrorLike(error: unknown): error is ZodError {
	return (
		typeof error === "object" &&
		error !== null &&
		"issues" in error &&
		Array.isArray((error as { issues: unknown }).issues)
	);
}

export function flattenZodIssues(error: ZodError): { path: string; message: string }[] {
	return error.issues.map((issue) => ({ path: issue.path.join("."), message: issue.message }));
}

/** Pure mapping from any thrown value to the wire error body. */
export function mapError(error: unknown): MappedError {
	if (error instanceof ApiError) {
		return {
			statusCode: error.statusCode,
			body: {
				error: { code: error.code, message: error.message, details: error.details, retryable: error.retryable },
			},
		};
	}
	if (isZodErrorLike(error)) {
		return {
			statusCode: 400,
			body: { error: { code: "VALIDATION", message: "validation failed", details: flattenZodIssues(error) } },
		};
	}
	if (typeof error === "object" && error !== null) {
		const candidate = error as { code?: unknown; statusCode?: unknown; message?: unknown };
		const code = typeof candidate.code === "string" ? candidate.code : "";
		if (code.startsWith("FST_ERR_VALIDATION")) {
			return {
				statusCode: 400,
				body: { error: { code: "VALIDATION", message: String(candidate.message ?? "validation failed") } },
			};
		}
		// pg error codes
		if (code === "23505") {
			return { statusCode: 409, body: { error: { code: "CONFLICT", message: "resource already exists" } } };
		}
		if (code === "23503") {
			return {
				statusCode: 409,
				body: { error: { code: "CONFLICT", message: "referenced resource does not exist" } },
			};
		}
		if (code === "22P02" || code === "22P03") {
			return {
				statusCode: 400,
				body: { error: { code: "VALIDATION", message: "invalid input value", details: candidate.message } },
			};
		}
		if (typeof candidate.statusCode === "number" && candidate.statusCode >= 400 && candidate.statusCode <= 599) {
			const status = candidate.statusCode;
			const mappedCode: ErrorCode =
				status === 401
					? "AUTH_REQUIRED"
					: status === 403
						? "FORBIDDEN"
						: status === 404
							? "NOT_FOUND"
							: status === 409
								? "CONFLICT"
								: status === 429
									? "RATE_LIMITED"
									: status >= 500
										? "INTERNAL"
										: "VALIDATION";
			return {
				statusCode: status,
				body: { error: { code: mappedCode, message: String(candidate.message ?? "request failed") } },
			};
		}
	}
	return {
		statusCode: 500,
		body: { error: { code: "INTERNAL", message: "internal error", retryable: true } },
	};
}

export function registerErrorHandler(app: FastifyInstance): void {
	app.setErrorHandler((error, request, reply) => {
		const mapped = mapError(error);
		if (mapped.statusCode >= 500) {
			request.log.error({ err: error, url: request.url }, "request failed");
		}
		// RFC 9110 §10.2.3: a throttled or temporarily unavailable client needs to know how long to
		// back off, otherwise it retries on its own (usually shorter) timer and makes the load worse.
		if (error instanceof ApiError && error.retryAfterSeconds !== undefined) {
			void reply.header("retry-after", String(error.retryAfterSeconds));
		}
		void reply.code(mapped.statusCode).send(mapped.body);
	});
	app.setNotFoundHandler((request, reply) => {
		void reply.code(404).send({
			error: { code: "NOT_FOUND", message: `no route for ${request.method} ${request.url}` },
		} satisfies ApiErrorBody);
	});
}
