// A tiny bounded TTL cache for read-mostly lookups on the request hot path.
//
// /apps/{slug}/* resolves slug -> project -> active release -> deployment on EVERY request, so one
// page load of a published app costs 60-80 queries for data that only changes when someone publishes,
// rolls back or takes the app offline. Caching the first hop collapses most of that.
//
// The TTL IS the invalidation mechanism: there is no cross-replica signal, so a publish or rollback
// becomes visible on the other replicas after at most ttlMs. That bound is why the default is short
// (2s) — long enough to collapse a page load into one query, short enough that nobody perceives it.
// Entries are capped as well, so a scan of random slugs cannot grow the map without bound; eviction
// drops the oldest insertion, which for a per-app cache is close enough to LRU not to matter.
export interface TtlCache<K, V> {
	get(key: K): V | undefined;
	set(key: K, value: V): void;
	delete(key: K): void;
	clear(): void;
	readonly size: number;
}

export interface TtlCacheOptions {
	ttlMs: number;
	maxEntries: number;
	/** Injectable clock (tests). */
	now?: () => number;
}

export function createTtlCache<K, V>(options: TtlCacheOptions): TtlCache<K, V> {
	const entries = new Map<K, { value: V; expiresAt: number }>();
	const now = options.now ?? Date.now;

	return {
		get(key) {
			const entry = entries.get(key);
			if (entry === undefined) return undefined;
			if (entry.expiresAt <= now()) {
				entries.delete(key);
				return undefined;
			}
			return entry.value;
		},
		set(key, value) {
			// Re-insert so a refreshed key moves to the back of the eviction order.
			entries.delete(key);
			entries.set(key, { value, expiresAt: now() + options.ttlMs });
			while (entries.size > options.maxEntries) {
				const oldest = entries.keys().next();
				if (oldest.done === true) break;
				entries.delete(oldest.value);
			}
		},
		delete(key) {
			entries.delete(key);
		},
		clear() {
			entries.clear();
		},
		get size() {
			return entries.size;
		},
	};
}
