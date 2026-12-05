/**
 * `KeyValueStore` implementation for development and testing. Holds values
 * in-process in a `Map`; nothing is persisted.
 *
 * TTL is stored alongside the value as `expiresAt` (an absolute UNIX
 * millisecond timestamp). If an entry has expired by the time `get` is
 * called, it is deleted and `null` is returned (lazy cleanup).
 */
import {
	assertValidWindowSeconds,
	clampRateLimitCeiling,
	parseFixedWindowState,
} from "./fixed_window_state.js";
import type { AtomicFixedWindowCounter, FixedWindowConsumeResult } from "./key_value_store.js";
import { KeyValueStore } from "./key_value_store.js";

type Entry = {
	value: string;
	expiresAt: number | null;
};

/** In-memory `KeyValueStore` backed by a `Map`, intended for dev/test use only. */
export class InMemoryKeyValueStore extends KeyValueStore implements AtomicFixedWindowCounter {
	private readonly store = new Map<string, Entry>();

	/** Returns the value for `key`, or `null` if missing or expired (see class doc). */
	async get(key: string): Promise<string | null> {
		const entry = this.store.get(key);
		if (!entry) return null;

		if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) {
			this.store.delete(key);
			return null;
		}

		return entry.value;
	}

	/** Stores `value` under `key`, optionally with a TTL in seconds. */
	async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
		const expiresAt = ttlSeconds === undefined ? null : Date.now() + ttlSeconds * 1000;
		this.store.set(key, { value, expiresAt });
	}

	/** Deletes `key`. Does not throw if the key does not exist. */
	async delete(key: string): Promise<void> {
		this.store.delete(key);
	}

	/**
	 * Atomically checks and increments a fixed-window counter in memory without
	 * intervening awaits between read and write.
	 */
	async consumeFixedWindow(
		key: string,
		limit: number,
		windowSeconds: number,
	): Promise<FixedWindowConsumeResult> {
		const windowSec = assertValidWindowSeconds(windowSeconds);
		const nowMs = Date.now();
		const nowSeconds = Math.floor(nowMs / 1000);

		const entry = this.store.get(key);
		const unexpired = entry !== undefined && (entry.expiresAt === null || entry.expiresAt > nowMs);
		const state = unexpired ? parseFixedWindowState(entry.value) : null;
		const activeState = state !== null && state.resetAt > nowSeconds ? state : null;

		if (!Number.isFinite(limit) || limit <= 0) {
			return {
				allowed: false,
				count: activeState?.count ?? 0,
				resetAt: activeState?.resetAt ?? nowSeconds,
			};
		}

		const limitCeiling = clampRateLimitCeiling(limit);

		if (activeState) {
			if (activeState.count >= limitCeiling) {
				return {
					allowed: false,
					count: activeState.count,
					resetAt: activeState.resetAt,
				};
			}

			const nextCount = activeState.count + 1;
			this.store.set(key, {
				value: JSON.stringify({ count: nextCount, resetAt: activeState.resetAt }),
				expiresAt: entry?.expiresAt ?? activeState.resetAt * 1000,
			});
			return { allowed: true, count: nextCount, resetAt: activeState.resetAt };
		}

		const newResetAt = nowSeconds + windowSec;
		const newExpiresAt = newResetAt * 1000;
		this.store.set(key, {
			value: JSON.stringify({ count: 1, resetAt: newResetAt }),
			expiresAt: newExpiresAt,
		});
		return { allowed: true, count: 1, resetAt: newResetAt };
	}
}
