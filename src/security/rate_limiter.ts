/**
 * Fixed-window rate limiting backed by a `KeyValueStore`.
 *
 * When the injected store implements `AtomicFixedWindowCounter` (as
 * `InMemoryKeyValueStore`, `SQLiteDatabaseKeyValueStore`,
 * `PgDatabaseKeyValueStore`, and `MySqlDatabaseKeyValueStore` do), `consume`
 * and `attempt` check and increment counters atomically inside the backend.
 * Eventually-consistent stores such as `CloudflareKVStore` fall back to
 * non-atomic `get` → `set`, where concurrent requests against the same key
 * can race and allow additional attempts past `limit`; pass
 * `{ allowNonAtomic: true }` to accept that. On Cloudflare Workers, prefer
 * `DurableObjectKeyValueStore` (`@tknf/oven/cloudflare`): Cloudflare KV also
 * rejects more than one write per second to the same key.
 *
 * If a key is derived from a client IP, do not use client-spoofable headers
 * such as `X-Forwarded-For` directly — use only the real client IP attached by
 * a trusted proxy layer.
 *
 * Windows never slide on repeated calls: the `resetAt` (an absolute UNIX epoch
 * timestamp in seconds) recorded on the first write is retained until the
 * window ends, and only `count` is incremented afterward.
 *
 * Rounding up the TTL (to work around Cloudflare KV's under-60-second
 * constraint) is the responsibility of `CloudflareKVStore`. Window fixedness
 * is enforced by `state.resetAt`, so even if the underlying TTL outlives the
 * window, `state.resetAt <= nowSeconds` still starts a fresh window on the
 * next attempt.
 */
import {
	assertValidWindowSeconds,
	clampRateLimitCeiling,
	parseFixedWindowState,
} from "../kv/fixed_window_state.js";
import type { KeyValueStore } from "../kv/key_value_store.js";
import { isAtomicFixedWindowCounter } from "../kv/key_value_store.js";
import { encodeBase64Url } from "../support/base64url.js";
import { reportSecurityWarning } from "./security_warning.js";

/** Primitive key component accepted by `normalizeRateLimitKey` and `rateLimit`. */
export type RateLimitKeyPart = string | number;

/** Key input accepted by `normalizeRateLimitKey` and `rateLimit`: one part or an ordered composite tuple. */
export type RateLimitKeyInput = RateLimitKeyPart | readonly RateLimitKeyPart[];

/** Options for `normalizeRateLimitKey`. */
export type NormalizeRateLimitKeyOptions = {
	/**
	 * Namespace prefix prepended to the hashed digest. Defaults to `"ratelimit"`.
	 * Must match `/^[a-zA-Z0-9._:-]+$/`, not be `"."` or `".."`, and be at most 64
	 * `encodeURIComponent`-encoded characters.
	 */
	prefix?: string;
};

/** Outcome and quota metadata returned by `RateLimiter#attempt`. */
export type RateLimitResult = {
	/** Whether the request was allowed (`false` when the limit was already reached). */
	allowed: boolean;
	/** Configured maximum attempts allowed in the window (`0` for non-positive limits). */
	limit: number;
	/** Remaining attempts in the current window after this check (`>= 0`). */
	remaining: number;
	/** Current attempt count recorded in the active window. */
	count: number;
	/** UNIX epoch timestamp in seconds when the current window resets. */
	resetAt: number;
	/** Whole seconds remaining until `resetAt` (`>= 0`). */
	retryAfterSeconds: number;
};

const DEFAULT_RATE_LIMIT_PREFIX = "ratelimit";
const MAX_PREFIX_ENCODED_LENGTH = 64;
const MAX_DIRECT_KEY_LENGTH = 128;
const PREFIX_PATTERN = /^[a-zA-Z0-9._:-]+$/;

const toKeyParts = (input: RateLimitKeyInput): readonly RateLimitKeyPart[] =>
	typeof input === "string" || typeof input === "number" ? [input] : input;

/** Validates a normalized rate-limit key prefix so it is safe across KV, SQL, and filesystem stores. */
export const assertValidRateLimitPrefix = (prefix: string): string => {
	if (
		prefix.length === 0 ||
		prefix === "." ||
		prefix === ".." ||
		!PREFIX_PATTERN.test(prefix) ||
		encodeURIComponent(prefix).length > MAX_PREFIX_ENCODED_LENGTH
	) {
		throw new RangeError(
			"Rate limit prefix must be 1-64 encoded characters matching [a-zA-Z0-9._:-] and not '.' or '..'",
		);
	}
	return prefix;
};

/**
 * Hashes a single or composite key into a fixed-length, injective storage key
 * formatted as `${prefix}:sha256:${digest}` (at most 115 raw / 119
 * URL-encoded chars), safe for Cloudflare KV (512 B), MySQL `varchar(255)`,
 * Upstash Redis REST segments, and `FileKeyValueStore` filenames.
 */
export const normalizeRateLimitKey = async (
	input: RateLimitKeyInput,
	options?: NormalizeRateLimitKeyOptions,
): Promise<string> => {
	const prefix = assertValidRateLimitPrefix(options?.prefix ?? DEFAULT_RATE_LIMIT_PREFIX);
	const parts = toKeyParts(input);
	if (!Array.isArray(parts) || parts.length === 0) {
		throw new RangeError(
			"Rate limit key parts must be a non-empty string, finite number, or array",
		);
	}

	const serializedParts: string[] = [];
	for (const part of parts) {
		if (typeof part === "string") {
			serializedParts.push(part);
		} else if (typeof part === "number" && Number.isFinite(part)) {
			serializedParts.push(String(part));
		} else {
			throw new RangeError("Each rate limit key part must be a string or finite number");
		}
	}

	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(JSON.stringify(serializedParts)),
	);
	return `${prefix}:sha256:${encodeBase64Url(new Uint8Array(digest))}`;
};

/**
 * Preserves short, safe keys verbatim for backwards compatibility while hashing
 * empty, dot-segment, or oversized keys into fixed-length `normalizeRateLimitKey`
 * keys. Outputs of `normalizeRateLimitKey` are always within bounds and pass
 * through unchanged without double-hashing.
 */
const resolveStorageKey = async (key: string): Promise<string> => {
	if (key.length > 0 && key !== "." && key !== ".." && key.length <= MAX_DIRECT_KEY_LENGTH) {
		try {
			if (encodeURIComponent(key).length <= MAX_DIRECT_KEY_LENGTH) {
				return key;
			}
		} catch {
			// Lone UTF-16 surrogates throw URIError in encodeURIComponent; fall through to hashing.
		}
	}
	return normalizeRateLimitKey(key, { prefix: "ratelimit:raw" });
};

/** Options for `RateLimiter`. */
export type RateLimiterOptions = {
	/**
	 * Acknowledges that `store` does not implement `AtomicFixedWindowCounter`, so
	 * counts use a non-atomic `get` → `set` and concurrent requests can pass
	 * `limit`. Without it, a non-atomic store logs a `console.warn`; a future
	 * major release will throw instead. On Cloudflare Workers, use
	 * `DurableObjectKeyValueStore` (`@tknf/oven/cloudflare`) rather than
	 * `CloudflareKVStore`.
	 */
	allowNonAtomic?: boolean;
};

/** Manages per-key rate limiting backed by a `KeyValueStore`. */
export class RateLimiter {
	constructor(
		private readonly store: KeyValueStore,
		options: RateLimiterOptions = {},
	) {
		if (options.allowNonAtomic !== true && !isAtomicFixedWindowCounter(store)) {
			reportSecurityWarning(
				"rate-limiter-non-atomic",
				`RateLimiter: ${store.constructor.name} is not an AtomicFixedWindowCounter, so concurrent requests can exceed the limit. Use an atomic store, or pass { allowNonAtomic: true } to accept this. A future major release will throw.`,
				false,
			);
		}
	}

	private async getWindowSnapshot(
		storageKey: string,
	): Promise<{ nowSeconds: number; count: number; resetAt: number | null }> {
		const nowSeconds = Math.floor(Date.now() / 1000);
		const state = parseFixedWindowState(await this.store.get(storageKey));

		if (!state || state.resetAt <= nowSeconds) {
			return { nowSeconds, count: 0, resetAt: null };
		}

		return { nowSeconds, count: state.count, resetAt: state.resetAt };
	}

	/**
	 * Returns whether `key`'s current count has reached `limit` without changing the stored state.
	 * Missing, corrupt, or logically expired state is treated as a count of zero. `windowSeconds`
	 * is accepted for symmetry with `consume`, but probing never starts or extends a window.
	 *
	 * For failure-only verification flows, call this before verification and call `consume` only
	 * after a failed verification. This sequence is non-atomic: an eventually-consistent store can
	 * return stale data, and the probe adds a wider race window between checking and consuming.
	 */
	async isLimited(key: string, limit: number, windowSeconds: number): Promise<boolean> {
		void windowSeconds;

		const storageKey = await resolveStorageKey(key);
		const { count } = await this.getWindowSnapshot(storageKey);
		if (!Number.isFinite(limit) || limit <= 0) {
			return true;
		}
		return count >= limit;
	}

	/**
	 * Attempts to consume one slot from `key`'s fixed-window budget and returns
	 * structured quota metadata (`allowed`, `limit`, `remaining`, `count`,
	 * `resetAt`, `retryAfterSeconds`). Uses atomic fixed-window increments when
	 * the backing store implements `AtomicFixedWindowCounter`.
	 */
	async attempt(key: string, limit: number, windowSeconds: number): Promise<RateLimitResult> {
		const storageKey = await resolveStorageKey(key);
		const safeLimit = Number.isFinite(limit) && limit > 0 ? clampRateLimitCeiling(limit) : 0;

		if (isAtomicFixedWindowCounter(this.store)) {
			const outcome = await this.store.consumeFixedWindow(storageKey, limit, windowSeconds);
			const nowSeconds = Math.floor(Date.now() / 1000);
			return {
				allowed: outcome.allowed,
				limit: safeLimit,
				remaining: Math.max(0, safeLimit - outcome.count),
				count: outcome.count,
				resetAt: outcome.resetAt,
				retryAfterSeconds: Math.max(0, outcome.resetAt - nowSeconds),
			};
		}

		const windowSec = assertValidWindowSeconds(windowSeconds);
		const { nowSeconds, count, resetAt: storedResetAt } = await this.getWindowSnapshot(storageKey);

		if (!Number.isFinite(limit) || limit <= 0 || count >= limit) {
			return {
				allowed: false,
				limit: safeLimit,
				remaining: Math.max(0, safeLimit - count),
				count,
				resetAt: storedResetAt ?? nowSeconds,
				retryAfterSeconds: storedResetAt === null ? 0 : Math.max(0, storedResetAt - nowSeconds),
			};
		}

		const resetAt = storedResetAt ?? nowSeconds + windowSec;
		const nextCount = count + 1;
		await this.store.set(
			storageKey,
			JSON.stringify({ count: nextCount, resetAt }),
			resetAt - nowSeconds,
		);
		return {
			allowed: true,
			limit: safeLimit,
			remaining: Math.max(0, safeLimit - nextCount),
			count: nextCount,
			resetAt,
			retryAfterSeconds: Math.max(0, resetAt - nowSeconds),
		};
	}

	/**
	 * If `key`'s current count is below `limit`, increments it by 1 and returns true.
	 * If it is at or above `limit`, leaves the count unchanged and returns false.
	 * The window is fixed on the first call and resets as a new window on the first call
	 * after `windowSeconds` has elapsed.
	 */
	async consume(key: string, limit: number, windowSeconds: number): Promise<boolean> {
		const result = await this.attempt(key, limit, windowSeconds);
		return result.allowed;
	}

	/** Immediately resets the counter, e.g. on successful login (a thin wrapper around the store's delete). */
	async reset(key: string): Promise<void> {
		const storageKey = await resolveStorageKey(key);
		await this.store.delete(storageKey);
	}
}
