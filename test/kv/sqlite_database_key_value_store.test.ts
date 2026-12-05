/**
 * Verifies `SQLiteDatabaseKeyValueStore` (a `KeyValueStore` implementation
 * that injects an arbitrary table on top of Drizzle sqlite-core)
 * (docs/testing.md L1). Confirms round-trip, expiry, upsert, and delete using
 * `@libsql/client`'s `:memory:` and a minimal schema defined inline in the
 * test (not the app's `db/schema` or `test/helpers/`) — the same approach as
 * `test/session/sqlite_database_session_storage.test.ts`.
 */
import { createClient } from "@libsql/client";
import type { Client, InArgs, InStatement } from "@libsql/client";
import { drizzle } from "drizzle-orm/libsql";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { SQLiteKeyValueRecordTable } from "../../src/kv/sqlite_database_key_value_store.js";
import { SQLiteDatabaseKeyValueStore } from "../../src/kv/sqlite_database_key_value_store.js";

/** Minimal test-only schema holding just the key/value/expiresAt columns that `SQLiteDatabaseKeyValueStore` requires. */
const entriesTable = sqliteTable("kv_entries", {
	key: text("key").primaryKey(),
	value: text("value").notNull(),
	expiresAt: integer("expires_at"),
}) satisfies SQLiteKeyValueRecordTable;

describe("SQLiteDatabaseKeyValueStore", () => {
	let client: Client;

	beforeEach(async () => {
		client = createClient({ url: ":memory:" });
		await client.execute(
			"CREATE TABLE kv_entries (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)",
		);
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
	});

	afterEach(() => {
		client.close();
		vi.useRealTimers();
	});

	test("getting a key after set restores the same value", async () => {
		const db = drizzle(client);
		const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

		await store.set("k1", "v1");

		expect(await store.get("k1")).toBe("v1");
	});

	test("a nonexistent key returns null", async () => {
		const db = drizzle(client);
		const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

		expect(await store.get("unknown")).toBeNull();
	});

	test("getting after ttlSeconds elapses returns null and removes the row", async () => {
		const db = drizzle(client);
		const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

		await store.set("k1", "v1", 60);
		vi.advanceTimersByTime(60_000 + 1);

		expect(await store.get("k1")).toBeNull();
		const rows = await client.execute("SELECT COUNT(*) as count FROM kv_entries");
		expect(rows.rows[0]?.count).toBe(0);
	});

	test("omitting ttlSeconds is treated as no expiry (expiresAt is null)", async () => {
		const db = drizzle(client);
		const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

		await store.set("k1", "v1");
		vi.advanceTimersByTime(1000 * 60 * 60 * 24 * 365);

		expect(await store.get("k1")).toBe("v1");
	});

	test("set overwrites an existing key (upsert adds no new row)", async () => {
		const db = drizzle(client);
		const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

		await store.set("k1", "v1");
		await store.set("k1", "v2");

		const rows = await client.execute("SELECT COUNT(*) as count FROM kv_entries");
		expect(rows.rows[0]?.count).toBe(1);
		expect(await store.get("k1")).toBe("v2");
	});

	test("delete removes the row, and subsequent get returns null", async () => {
		const db = drizzle(client);
		const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);
		await store.set("k1", "v1");

		await store.delete("k1");

		expect(await store.get("k1")).toBeNull();
	});

	test("delete does not throw for a nonexistent key", async () => {
		const db = drizzle(client);
		const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

		await expect(store.delete("unknown")).resolves.toBeUndefined();
	});

	test("lazy delete of an expired key preserves a value concurrently updated by set", async () => {
		const db = drizzle(client);
		const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);
		await store.set("k1", "stale", 10);
		vi.advanceTimersByTime(10_000 + 1);

		const originalExecute = client.execute.bind(client);
		let raced = false;
		const executeSpy = vi.spyOn(client, "execute").mockImplementation((async (
			stmt: InStatement,
			args?: InArgs,
		) => {
			const sqlText = typeof stmt === "string" ? stmt : stmt.sql;
			if (!raced && sqlText.toLowerCase().startsWith("delete from")) {
				raced = true;
				await originalExecute({
					sql: "INSERT OR REPLACE INTO kv_entries (key, value, expires_at) VALUES (?, ?, ?)",
					args: ["k1", "fresh", Date.now() + 60_000],
				});
			}
			return typeof stmt === "string" ? originalExecute(stmt, args) : originalExecute(stmt);
		}) as typeof client.execute);

		try {
			expect(await store.get("k1")).toBeNull();
			expect(raced).toBe(true);
		} finally {
			executeSpy.mockRestore();
		}

		expect(await store.get("k1")).toBe("fresh");
	});

	describe("consumeFixedWindow", () => {
		test("atomically increments up to limit, preserves expires_at, and leaves row unchanged once limited", async () => {
			const db = drizzle(client);
			const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);
			const expectedResetAt = Math.floor(Date.now() / 1000) + 60;

			const first = await store.consumeFixedWindow("bucket", 2, 60);
			vi.advanceTimersByTime(10_000);
			const second = await store.consumeFixedWindow("bucket", 2, 60);
			const third = await store.consumeFixedWindow("bucket", 2, 60);

			expect(first).toEqual({ allowed: true, count: 1, resetAt: expectedResetAt });
			expect(second).toEqual({ allowed: true, count: 2, resetAt: expectedResetAt });
			expect(third).toEqual({ allowed: false, count: 2, resetAt: expectedResetAt });

			const raw = await client.execute({
				sql: "SELECT value, expires_at FROM kv_entries WHERE key = ?",
				args: ["bucket"],
			});
			expect(raw.rows[0]?.value).toBe(JSON.stringify({ count: 2, resetAt: expectedResetAt }));
			expect(raw.rows[0]?.expires_at).toBe(expectedResetAt * 1000);
		});

		test("resets after windowSeconds and recovers safely from corrupt, malformed, or expired rows", async () => {
			const db = drizzle(client);
			const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

			await store.set("not-json", "not valid json", 60);
			await store.set("bad-shape", JSON.stringify({ count: "x", resetAt: 9999999999 }), 60);
			await store.set("neg-count", JSON.stringify({ count: -1, resetAt: 9999999999 }), 60);
			await store.set("stale-ttl", JSON.stringify({ count: 99, resetAt: 9999999999 }), 10);
			vi.advanceTimersByTime(10_000);

			for (const key of ["not-json", "bad-shape", "neg-count", "stale-ttl"]) {
				const res = await store.consumeFixedWindow(key, 2, 60);
				expect(res.allowed).toBe(true);
				expect(res.count).toBe(1);
			}

			await store.consumeFixedWindow("stale-ttl", 2, 60);
			await expect(store.consumeFixedWindow("stale-ttl", 2, 60)).resolves.toMatchObject({
				allowed: false,
				count: 2,
			});

			vi.advanceTimersByTime(60_000);
			const nextWindow = await store.consumeFixedWindow("stale-ttl", 2, 60);
			expect(nextWindow.allowed).toBe(true);
			expect(nextWindow.count).toBe(1);
		});

		test("non-positive limits never mutate state, invalid windowSeconds throws, and concurrent bursts obey limit", async () => {
			const db = drizzle(client);
			const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

			await expect(store.consumeFixedWindow("zero", 0, 60)).resolves.toMatchObject({
				allowed: false,
				count: 0,
			});
			await expect(store.consumeFixedWindow("negative", -2, 60)).resolves.toMatchObject({
				allowed: false,
				count: 0,
			});
			const zeroRows = await client.execute("SELECT COUNT(*) as count FROM kv_entries");
			expect(zeroRows.rows[0]?.count).toBe(0);

			await expect(store.consumeFixedWindow("bad-window", 3, 0)).rejects.toThrow(RangeError);
			await expect(store.consumeFixedWindow("bad-window", 3, -5)).rejects.toThrow(RangeError);
			await expect(store.consumeFixedWindow("bad-window", 3, Number.NaN)).rejects.toThrow(
				RangeError,
			);

			const burst = await Promise.all(
				Array.from({ length: 10 }, () => store.consumeFixedWindow("burst", 3, 60)),
			);
			const allowedCounts = burst
				.filter((result) => result.allowed)
				.map((result) => result.count)
				.sort((a, b) => a - b);
			expect(allowedCounts).toEqual([1, 2, 3]);
			expect(burst.filter((result) => !result.allowed)).toHaveLength(7);
		});

		test("works with custom table and SQL column names", async () => {
			await client.execute(
				"CREATE TABLE custom_kv (k TEXT PRIMARY KEY, v TEXT NOT NULL, exp INTEGER)",
			);
			const customTable = sqliteTable("custom_kv", {
				key: text("k").primaryKey(),
				value: text("v").notNull(),
				expiresAt: integer("exp"),
			}) satisfies SQLiteKeyValueRecordTable;
			const db = drizzle(client);
			const store = new SQLiteDatabaseKeyValueStore(db, customTable);

			await expect(store.consumeFixedWindow("k1", 2, 30)).resolves.toMatchObject({
				allowed: true,
				count: 1,
			});
			await expect(store.consumeFixedWindow("k1", 2, 30)).resolves.toMatchObject({
				allowed: true,
				count: 2,
			});
			await expect(store.consumeFixedWindow("k1", 2, 30)).resolves.toMatchObject({
				allowed: false,
				count: 2,
			});
		});

		test("recovers from non-integer float JSON and clamps overly large limits", async () => {
			const db = drizzle(client);
			const store = new SQLiteDatabaseKeyValueStore(db, entriesTable);

			await store.set("float-json", '{"count":1.5,"resetAt":9999999999}', 60);
			await expect(store.consumeFixedWindow("float-json", 2, 60)).resolves.toMatchObject({
				allowed: true,
				count: 1,
			});

			await expect(store.consumeFixedWindow("huge-limit", 1e20, 60)).resolves.toMatchObject({
				allowed: true,
				count: 1,
			});
		});
	});
});
