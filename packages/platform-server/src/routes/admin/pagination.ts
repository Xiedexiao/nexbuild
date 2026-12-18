// Shared admin helpers: pagination parsing and the {items, total} envelope WS5 expects.
import { ApiError } from "../../lib/errors.ts";

export interface PageParams {
	limit: number;
	offset: number;
}

export function parsePageParams(query: Record<string, string | undefined>): PageParams {
	const limit = parseNonNegativeInt(query.limit, 50, 1, 200, "limit");
	const offset = parseNonNegativeInt(query.offset, 0, 0, Number.MAX_SAFE_INTEGER, "offset");
	return { limit, offset };
}

function parseNonNegativeInt(
	value: string | undefined,
	fallback: number,
	min: number,
	max: number,
	label: string,
): number {
	if (value === undefined || value.length === 0) return fallback;
	const parsed = Number.parseInt(value, 10);
	if (!Number.isInteger(parsed) || parsed < 0) {
		throw ApiError.validation(`invalid ${label}: ${value}`);
	}
	return Math.min(Math.max(parsed, min), max);
}

export interface PageResult<T> {
	items: T[];
	total: number;
}

export function pageResult<T>(items: T[], total: number): PageResult<T> {
	return { items, total };
}
