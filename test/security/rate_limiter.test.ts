/**
 * Verifies `RateLimiter` (fixed-window rate limiting) on Node by injecting
 * `InMemoryKeyValueStore` (docs/testing.md L1). It previously depended on a
 * KV binding and could only run on workerd, but injecting `KeyValueStore`
 * made Node testing possible.
 */
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { createClient } from "@libsql/client";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePg } from "drizzle-orm/pglite";
import { bigint, pgTable, text as pgText } from "drizzle-orm/pg-core";
import { MAX_WINDOW_SECONDS } from "../../src/kv/fixed_window_state.js";
import { KeyValueStore } from "../../src/kv/key_value_store.js";
import { InMemoryKeyValueStore } from "../../src/kv/in_memory_key_value_store.js";
import type { PgKeyValueRecordTable } from "../../src/kv/pg_database_key_value_store.js";
import { PgDatabaseKeyValueStore } from "../../src/kv/pg_database_key_value_store.js";
import type { SQLiteKeyValueRecordTable } from "../../src/kv/sqlite_database_key_value_store.js";
import { SQLiteDatabaseKeyValueStore } from "../../src/kv/sqlite_database_key_value_store.js";
import { normalizeRateLimitKey, RateLimiter } from "../../src/security/rate_limiter.js";

type StoredEntry = {
	value: string;
	ttlSeconds: number | undefined;
};

class RecordingKeyValueStore extends KeyValueStore {
	private readonly entries = new Map<string, StoredEntry>();
	getCalls = 0;
	setCalls = 0;
	deleteCalls = 0;

	async get(key: string): Promise<string | null> {
		this.getCalls += 1;
		return this.entries.get(key)?.value ?? null;
	}

	async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
		this.setCalls += 1;
		this.entries.set(key, { value, ttlSeconds });
	}

	async delete(key: string): Promise<void> {
		this.deleteCalls += 1;
		this.entries.delete(key);
	}

	seed(key: string, value: string, ttlSeconds?: number): void {
		this.entries.set(key, { value, ttlSeconds });
	}

	peek(key: string): StoredEntry | undefined {
		return this.entries.get(key);
	}
}

describe("RateLimiter", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("consume returns true up to limit times and false once the limit is reached", async () => {
		const rateLimiter = new RateLimiter(new InMemoryKeyValueStore());
		const key = "ratelimit:test:consume";
		const limit = 3;

		for (let i = 0; i < limit; i++) {
			await expect(rateLimiter.consume(key, limit, 60)).resolves.toBe(true);
		}

		await expect(rateLimiter.consume(key, limit, 60)).resolves.toBe(false);
	});

	test("isLimited probes without consuming or writing an attempt", async () => {
		const store = new RecordingKeyValueStore();
		const rateLimiter = new RateLimiter(store);
		const key = "ratelimit:test:is-limited";

		await expect(rateLimiter.isLimited(key, 2, 60)).resolves.toBe(false);
		expect(store.getCalls).toBe(1);
		expect(store.setCalls).toBe(0);
		expect(store.deleteCalls).toBe(0);

		await expect(rateLimiter.consume(key, 2, 60)).resolves.toBe(true);
		const afterFirstConsume = store.peek(key);
		const setCallsAfterFirstConsume = store.setCalls;

		await expect(rateLimiter.isLimited(key, 2, 1)).resolves.toBe(false);
		await expect(rateLimiter.isLimited(key, 2, 3_600)).resolves.toBe(false);
		expect(store.peek(key)).toEqual(afterFirstConsume);
		expect(store.setCalls).toBe(setCallsAfterFirstConsume);
		expect(store.deleteCalls).toBe(0);

		await expect(rateLimiter.consume(key, 2, 60)).resolves.toBe(true);
		const atLimit = store.peek(key);
		await expect(rateLimiter.isLimited(key, 2, 1)).resolves.toBe(true);
		await expect(rateLimiter.isLimited(key, 2, 3_600)).resolves.toBe(true);
		expect(store.peek(key)).toEqual(atLimit);
		expect(store.setCalls).toBe(setCallsAfterFirstConsume + 1);
		expect(store.deleteCalls).toBe(0);
		await expect(rateLimiter.consume(key, 2, 60)).resolves.toBe(false);
	});

	test("the count increases with each consume", async () => {
		const store = new InMemoryKeyValueStore();
		const rateLimiter = new RateLimiter(store);
		const key = "ratelimit:test:count";

		await rateLimiter.consume(key, 5, 60);
		await rateLimiter.consume(key, 5, 60);

		const raw = await store.get(key);
		expect(raw).not.toBeNull();
		expect(JSON.parse(raw ?? "{}")).toMatchObject({ count: 2 });
	});

	test("resets as a new window after windowSeconds elapses", async () => {
		const rateLimiter = new RateLimiter(new InMemoryKeyValueStore());
		const key = "ratelimit:test:window";
		const limit = 2;

		for (let i = 0; i < limit; i++) {
			await expect(rateLimiter.consume(key, limit, 60)).resolves.toBe(true);
		}
		await expect(rateLimiter.consume(key, limit, 60)).resolves.toBe(false);

		vi.advanceTimersByTime(60_000);

		await expect(rateLimiter.consume(key, limit, 60)).resolves.toBe(true);
	});

	test("counters are namespaced per key: exhausting one key does not affect another", async () => {
		const store = new InMemoryKeyValueStore();
		const rateLimiter = new RateLimiter(store);
		const limit = 2;

		for (let i = 0; i < limit; i++) {
			await expect(rateLimiter.consume("ratelimit:test:keyA", limit, 60)).resolves.toBe(true);
		}
		await expect(rateLimiter.consume("ratelimit:test:keyA", limit, 60)).resolves.toBe(false);

		await expect(rateLimiter.consume("ratelimit:test:keyB", limit, 60)).resolves.toBe(true);
	});

	// Documents intentional fail-open-on-corruption behavior: `parseState` returns `null` for
	// values that are not JSON or don't match the expected shape, and `consume` treats a `null`
	// state the same as no state at all, i.e. a fresh window. The store is app-owned, so this is
	// an accepted tradeoff rather than a bug — this test only asserts the current behavior and
	// that it does not throw.
	test("corrupted stored state is treated as a fresh window instead of throwing", async () => {
		const store = new InMemoryKeyValueStore();
		const rateLimiter = new RateLimiter(store);

		await store.set("ratelimit:test:not-json", "not json", 60);
		await expect(rateLimiter.consume("ratelimit:test:not-json", 3, 60)).resolves.toBe(true);

		await store.set("ratelimit:test:wrong-shape", JSON.stringify({ count: "x", resetAt: 1 }), 60);
		await expect(rateLimiter.consume("ratelimit:test:wrong-shape", 3, 60)).resolves.toBe(true);
	});

	test("isLimited treats expired and corrupted state as zero without repairing it", async () => {
		const store = new RecordingKeyValueStore();
		const rateLimiter = new RateLimiter(store);
		const nowSeconds = Math.floor(Date.now() / 1000);
		const expiredKey = "ratelimit:test:is-limited-expired";
		const corruptKey = "ratelimit:test:is-limited-corrupt";

		store.seed(expiredKey, JSON.stringify({ count: 99, resetAt: nowSeconds - 1 }), 17);
		store.seed(corruptKey, "not json", 23);
		const expiredBefore = store.peek(expiredKey);
		const corruptBefore = store.peek(corruptKey);

		await expect(rateLimiter.isLimited(expiredKey, 5, 60)).resolves.toBe(false);
		await expect(rateLimiter.isLimited(corruptKey, 5, 60)).resolves.toBe(false);

		expect(store.peek(expiredKey)).toEqual(expiredBefore);
		expect(store.peek(corruptKey)).toEqual(corruptBefore);
		expect(store.setCalls).toBe(0);
		expect(store.deleteCalls).toBe(0);
	});

	test("isLimited treats non-positive limits as limited without writing a fresh key", async () => {
		const store = new RecordingKeyValueStore();
		const rateLimiter = new RateLimiter(store);

		await expect(rateLimiter.isLimited("ratelimit:test:is-limited-zero", 0, 60)).resolves.toBe(
			true,
		);
		await expect(rateLimiter.isLimited("ratelimit:test:is-limited-negative", -1, 60)).resolves.toBe(
			true,
		);

		expect(store.getCalls).toBe(2);
		expect(store.setCalls).toBe(0);
		expect(store.deleteCalls).toBe(0);
	});

	test("isLimited uses an active resetAt regardless of probe windowSeconds", async () => {
		const store = new RecordingKeyValueStore();
		const rateLimiter = new RateLimiter(store);
		const key = "ratelimit:test:is-limited-reset-at";
		const resetAt = Math.floor(Date.now() / 1000) + 60;

		store.seed(key, JSON.stringify({ count: 1, resetAt }), 123);
		const before = store.peek(key);

		await expect(rateLimiter.isLimited(key, 2, 1)).resolves.toBe(false);
		await expect(rateLimiter.isLimited(key, 1, 3_600)).resolves.toBe(true);

		expect(store.peek(key)).toEqual(before);
		expect(store.setCalls).toBe(0);
		expect(store.deleteCalls).toBe(0);
	});

	test("consume with limit 0 returns false on the very first call", async () => {
		const rateLimiter = new RateLimiter(new InMemoryKeyValueStore());

		await expect(rateLimiter.consume("ratelimit:test:zero-limit", 0, 60)).resolves.toBe(false);
	});

	test("reset() resets immediately and allows up to limit again", async () => {
		const rateLimiter = new RateLimiter(new InMemoryKeyValueStore());
		const key = "ratelimit:test:reset";
		const limit = 2;

		for (let i = 0; i < limit; i++) {
			await expect(rateLimiter.consume(key, limit, 60)).resolves.toBe(true);
		}
		await expect(rateLimiter.consume(key, limit, 60)).resolves.toBe(false);

		await rateLimiter.reset(key);

		await expect(rateLimiter.consume(key, limit, 60)).resolves.toBe(true);
	});

	test("warns for a non-atomic store unless allowNonAtomic is set", () => {
		const warn = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		onTestFinished(() => warn.mockRestore());

		new RateLimiter(new InMemoryKeyValueStore());
		new RateLimiter(new RecordingKeyValueStore(), { allowNonAtomic: true });
		expect(warn).not.toHaveBeenCalled();

		new RateLimiter(new RecordingKeyValueStore());
		expect(warn).toHaveBeenCalledTimes(1);
		expect(warn.mock.calls[0]?.[0]).toContain(
			"RecordingKeyValueStore is not an AtomicFixedWindowCounter",
		);
	});
});

describe("normalizeRateLimitKey", () => {
	test("hashes single and composite keys to bounded prefix:sha256:digest keys without delimiter collisions", async () => {
		const compositeA = await normalizeRateLimitKey(["a:b", "c"]);
		const compositeB = await normalizeRateLimitKey(["a", "b:c"]);
		expect(compositeA).not.toBe(compositeB);
		expect(compositeA).toMatch(/^ratelimit:sha256:[A-Za-z0-9_-]{43}$/);

		const scalar = await normalizeRateLimitKey("single-user");
		const singleton = await normalizeRateLimitKey(["single-user"]);
		expect(scalar).toBe(singleton);

		const oversized = await normalizeRateLimitKey(["../etc/passwd", "x🚀".repeat(5_000)], {
			prefix: "login:ip-email",
		});
		expect(oversized).toMatch(/^login:ip-email:sha256:[A-Za-z0-9_-]{43}$/);
		expect(oversized.length).toBeLessThanOrEqual(115);
		expect(encodeURIComponent(oversized).length).toBeLessThanOrEqual(119);
	});

	test("rejects empty arrays, non-finite numbers, and invalid prefixes", async () => {
		await expect(normalizeRateLimitKey([])).rejects.toThrow(RangeError);
		await expect(normalizeRateLimitKey([Number.NaN])).rejects.toThrow(RangeError);
		await expect(normalizeRateLimitKey(["a", Number.POSITIVE_INFINITY])).rejects.toThrow(
			RangeError,
		);

		for (const badPrefix of ["", ".", "..", "foo/bar", "bad prefix", "x".repeat(65)]) {
			await expect(normalizeRateLimitKey("key", { prefix: badPrefix })).rejects.toThrow(RangeError);
		}
	});
});

describe("RateLimiter#attempt and oversized/dot key safety", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("attempt returns limit, remaining, count, resetAt, and retryAfterSeconds", async () => {
		const rateLimiter = new RateLimiter(new InMemoryKeyValueStore());
		const nowSeconds = Math.floor(Date.now() / 1000);

		const first = await rateLimiter.attempt("api:user:1", 2, 60);
		expect(first).toEqual({
			allowed: true,
			limit: 2,
			remaining: 1,
			count: 1,
			resetAt: nowSeconds + 60,
			retryAfterSeconds: 60,
		});

		vi.advanceTimersByTime(15_000);

		const second = await rateLimiter.attempt("api:user:1", 2, 60);
		expect(second).toEqual({
			allowed: true,
			limit: 2,
			remaining: 0,
			count: 2,
			resetAt: nowSeconds + 60,
			retryAfterSeconds: 45,
		});

		const blocked = await rateLimiter.attempt("api:user:1", 2, 60);
		expect(blocked).toEqual({
			allowed: false,
			limit: 2,
			remaining: 0,
			count: 2,
			resetAt: nowSeconds + 60,
			retryAfterSeconds: 45,
		});
	});

	test("transparently hashes oversized, empty, and dot-segment keys consistently across consume, isLimited, and reset", async () => {
		const store = new RecordingKeyValueStore();
		const rateLimiter = new RateLimiter(store);

		for (const unsafeKey of ["", ".", "..", "k".repeat(200), "é".repeat(50), "\uD800"]) {
			const expectedStorageKey = await normalizeRateLimitKey(unsafeKey, {
				prefix: "ratelimit:raw",
			});
			expect(await rateLimiter.isLimited(unsafeKey, 1, 60)).toBe(false);
			expect(await rateLimiter.consume(unsafeKey, 1, 60)).toBe(true);
			expect(store.peek(expectedStorageKey)).toBeDefined();
			expect(store.peek(unsafeKey)).toBeUndefined();
			expect(await rateLimiter.isLimited(unsafeKey, 1, 60)).toBe(true);
			await rateLimiter.reset(unsafeKey);
			expect(store.peek(expectedStorageKey)).toBeUndefined();
		}

		// Oversized raw keys do not collide with normalizeRateLimitKey's default "ratelimit" namespace.
		const collidingPayload = "oversized-".repeat(20);
		const normalizedMiddlewareKey = await normalizeRateLimitKey(collidingPayload);
		expect(await rateLimiter.consume(collidingPayload, 1, 60)).toBe(true);
		expect(await rateLimiter.consume(normalizedMiddlewareKey, 1, 60)).toBe(true);
	});

	test("handles NaN/huge limits fail-safely, oversized windowSeconds, non-integer JSON, and sub-second timestamps", async () => {
		const store = new InMemoryKeyValueStore();
		const rateLimiter = new RateLimiter(store);

		await expect(rateLimiter.isLimited("nan-limit", Number.NaN, 60)).resolves.toBe(true);
		await expect(rateLimiter.isLimited("inf-limit", Number.POSITIVE_INFINITY, 60)).resolves.toBe(
			true,
		);

		const huge = await rateLimiter.attempt("huge-limit", 1e20, 60);
		expect(huge).toMatchObject({
			allowed: true,
			limit: Number.MAX_SAFE_INTEGER,
			remaining: Number.MAX_SAFE_INTEGER - 1,
			count: 1,
		});

		await expect(rateLimiter.attempt("huge-window", 5, MAX_WINDOW_SECONDS + 1)).rejects.toThrow(
			RangeError,
		);

		await store.set("float-corrupt", '{"count":1.5,"resetAt":9999999999}', 60);
		await expect(rateLimiter.attempt("float-corrupt", 2, 60)).resolves.toMatchObject({
			allowed: true,
			count: 1,
		});

		vi.setSystemTime(new Date("2026-07-05T00:00:00.900Z"));
		const subSecond = await rateLimiter.attempt("subsec", 2, 0.5);
		const nowSec = Math.floor(Date.now() / 1000);
		expect(subSecond.resetAt).toBe(nowSec + 1);
		expect(subSecond.retryAfterSeconds).toBe(1);
	});

	test("enforces strict atomic limits under concurrent bursts with SQLite and PGlite stores", async () => {
		const sqliteClient = createClient({ url: ":memory:" });
		await sqliteClient.execute(
			"CREATE TABLE kv_entries (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)",
		);
		const sqliteTableDef = sqliteTable("kv_entries", {
			key: text("key").primaryKey(),
			value: text("value").notNull(),
			expiresAt: integer("expires_at"),
		}) satisfies SQLiteKeyValueRecordTable;
		const sqliteLimiter = new RateLimiter(
			new SQLiteDatabaseKeyValueStore(drizzleLibsql(sqliteClient), sqliteTableDef),
		);

		const pgClient = new PGlite();
		await pgClient.exec(
			"CREATE TABLE kv_entries (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)",
		);
		const pgTableDef = pgTable("kv_entries", {
			key: pgText("key").primaryKey(),
			value: pgText("value").notNull(),
			expiresAt: bigint("expires_at", { mode: "number" }),
		}) satisfies PgKeyValueRecordTable;
		const pgLimiter = new RateLimiter(new PgDatabaseKeyValueStore(drizzlePg(pgClient), pgTableDef));

		try {
			for (const limiter of [sqliteLimiter, pgLimiter]) {
				const key = await normalizeRateLimitKey(["203.0.113.5", "alice@example.com"]);
				const attempts = await Promise.all(
					Array.from({ length: 10 }, () => limiter.attempt(key, 3, 60)),
				);
				expect(attempts.filter((a) => a.allowed)).toHaveLength(3);
				expect(attempts.filter((a) => !a.allowed)).toHaveLength(7);
			}
		} finally {
			sqliteClient.close();
			await pgClient.close();
		}
	});
});
