// Query/param parsing helpers shared by routes.
import type { ListPage } from "../repos/types.ts";
import { ApiError } from "./errors.ts";
import { assertUuid } from "./ids.ts";

export function parseIntQuery(value: string | undefined, fallback: number, min: number, max: number): number {
	if (value === undefined || value.length === 0) return fallback;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isInteger(parsed)) {
		throw ApiError.validation(`invalid integer query parameter: ${value}`);
	}
	return Math.min(Math.max(parsed, min), max);
}

export function parseUuidParam(value: string, label: string): string {
	return assertUuid(value, label);
}

export function parseUuidQuery(value: string | undefined, label: string): string | undefined {
	if (value === undefined || value.length === 0) return undefined;
	return assertUuid(value, label);
}

/** ISO date-time query param (from/to filters); undefined when absent. */
export function parseDateQuery(value: string | undefined, label: string): Date | undefined {
	if (value === undefined || value.length === 0) return undefined;
	const date = new Date(value);
	if (Number.isNaN(date.getTime())) {
		throw ApiError.validation(`invalid date query parameter ${label}: ${value}`);
	}
	return date;
}

export function queryString(request: { query: unknown }): Record<string, string | undefined> {
	const query = request.query;
	if (typeof query !== "object" || query === null) return {};
	const result: Record<string, string | undefined> = {};
	for (const [key, value] of Object.entries(query as Record<string, unknown>)) {
		result[key] = typeof value === "string" ? value : undefined;
	}
	return result;
}

/**
 * Bound for list endpoints whose frozen response contract is a bare array (GET /projects,
 * GET /gallery): there is no `total` for a client to page against, so the ceiling is server-side.
 * The defaults sit far above a realistic personal project count — they exist to stop `?all=1` from
 * materializing every project in the platform inside one replica, not to paginate the UI.
 */
export const LIST_PAGE_DEFAULT_LIMIT = 500;
export const LIST_PAGE_MAX_LIMIT = 2000;

export function parseListPage(query: Record<string, string | undefined>): ListPage {
	return {
		limit: parseIntQuery(query.limit, LIST_PAGE_DEFAULT_LIMIT, 1, LIST_PAGE_MAX_LIMIT),
		offset: parseIntQuery(query.offset, 0, 0, Number.MAX_SAFE_INTEGER),
	};
}
