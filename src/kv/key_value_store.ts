/**
 * Minimal abstract base for a key-value store. Defines only three operations:
 * `get`/`set` (with TTL)/`delete`.
 *
 * The goal is backend independence. Cloudflare KV is just one of several
 * adapters (`CloudflareKVStore`); swapping it for the dev/test
 * `InMemoryKeyValueStore` requires no change to caller code.
 *
 * Eventual-consistency expectations (important): with some implementations
 * (e.g. CF KV), a `get` immediately after `set` may return a stale value.
 * Do not build logic that requires strong consistency on top of this
 * abstraction. `RateLimiter` is an example designed to tolerate this
 * eventual consistency (fixed windows, allowing some undercounting).
 *
 * TTL handling: `set`'s `ttlSeconds` is meant for "cleaning up keys that are
 * no longer needed", not as a guarantee of an exact expiration time.
 * Precision varies by implementation (e.g. `CloudflareKVStore` rounds up
 * TTLs under 60 seconds to 60 seconds). If exact expiration/validity
 * checking is required, store an absolute timestamp (e.g. `resetAt`) inside
 * the value and let the caller evaluate it.
 */
/** Result of an atomic fixed-window rate-limit consumption attempt. */
export type FixedWindowConsumeResult = {
	/** Whether the attempt was allowed (`count` stayed within `limit`). */
	allowed: boolean;
	/** Current attempt count in the active window (after incrementing if allowed). */
	count: number;
	/** UNIX epoch timestamp in seconds at which the current window resets. */
	resetAt: number;
};

/**
 * Optional capability for `KeyValueStore` adapters that perform fixed-window
 * check-and-increment operations atomically (such as SQL-backed or in-process
 * stores). `RateLimiter` uses this interface automatically when present.
 */
export interface AtomicFixedWindowCounter {
	/**
	 * Atomically checks and increments a fixed-window counter under `key`.
	 * Starts a fresh window (`count = 1`, `resetAt = nowSeconds + ceil(windowSeconds)`)
	 * when missing, expired, or corrupt. When the active window's count is already at or
	 * above `limit`, leaves stored state unchanged and returns `allowed: false`.
	 */
	consumeFixedWindow(
		key: string,
		limit: number,
		windowSeconds: number,
	): Promise<FixedWindowConsumeResult>;
}

/** Type guard checking whether a `KeyValueStore` implements `AtomicFixedWindowCounter`. */
export const isAtomicFixedWindowCounter = (
	store: KeyValueStore,
): store is KeyValueStore & AtomicFixedWindowCounter =>
	"consumeFixedWindow" in store && typeof store.consumeFixedWindow === "function";

export abstract class KeyValueStore {
	/** Returns the value for `key`, or `null` if it does not exist or has expired. */
	abstract get(key: string): Promise<string | null>;

	/**
	 * Stores `value` under `key`. When `ttlSeconds` is given, the entry may be
	 * expected to be cleaned up around that many seconds later, but this
	 * should not be treated as an exact expiration guarantee (see class doc).
	 */
	abstract set(key: string, value: string, ttlSeconds?: number): Promise<void>;

	/** Deletes `key`. Does not throw if the key does not exist. */
	abstract delete(key: string): Promise<void>;
}
