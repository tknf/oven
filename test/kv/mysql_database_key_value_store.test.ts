/**
 * Verifies `MySqlDatabaseKeyValueStore` (a `KeyValueStore` implementation that
 * injects an arbitrary table on top of Drizzle mysql-core) (docs/testing.md
 * L1). Confirms the same aspects (round-trip, upsert, expiry, delete) as
 * `test/kv/sqlite_database_key_value_store.test.ts` and
 * `test/kv/pg_database_key_value_store.test.ts`, but against a real MySQL
 * server (Docker).
 *
 * If the `OVEN_MYSQL_TEST_URL` environment variable is unset, every test in
 * this file is skipped via `describe.skipIf` (the same gate as
 * `test/session/mysql_database_session_storage.test.ts`).
 *
 * ## Running locally
 * ```sh
 * docker run --rm -d --name oven-mysql-test \
 *   -e MYSQL_ROOT_PASSWORD=root -e MYSQL_DATABASE=oven_test \
 *   -p 3306:3306 mysql:8
 * OVEN_MYSQL_TEST_URL="mysql://root:root@127.0.0.1:3306/oven_test" vp test --project node -- test/kv/mysql_database_key_value_store.test.ts
 * docker stop oven-mysql-test
 * ```
 */
import type { Query } from "drizzle-orm";
import {
	bigint,
	MySqlDatabase,
	MySqlDialect,
	MySqlPreparedQuery,
	MySqlSession,
	mysqlTable,
	varchar,
} from "drizzle-orm/mysql-core";
import type {
	MySqlPreparedQueryConfig,
	MySqlPreparedQueryHKT,
	MySqlQueryResultHKT,
	MySqlTransaction,
	MySqlTransactionConfig,
	PreparedQueryKind,
} from "drizzle-orm/mysql-core";
import { drizzle } from "drizzle-orm/mysql2";
import { createConnection } from "mysql2/promise";
import type { Connection } from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { MySqlKeyValueRecordTable } from "../../src/kv/mysql_database_key_value_store.js";
import { MySqlDatabaseKeyValueStore } from "../../src/kv/mysql_database_key_value_store.js";

const OVEN_MYSQL_TEST_URL = process.env.OVEN_MYSQL_TEST_URL;

/**
 * Minimal test-only schema holding just the key/value/expiresAt columns that
 * `MySqlDatabaseKeyValueStore` requires. `expiresAt` is an epoch ms value (needs
 * 64-bit precision), so `bigint(..., { mode: "number" })` is used (same reason
 * as `test/session/mysql_database_session_storage.test.ts`).
 */
const entriesTable = mysqlTable("kv_entries", {
	key: varchar("key", { length: 255 }).primaryKey(),
	value: varchar("value", { length: 4096 }).notNull(),
	expiresAt: bigint("expires_at", { mode: "number" }),
}) satisfies MySqlKeyValueRecordTable;

describe.skipIf(!OVEN_MYSQL_TEST_URL)("MySqlDatabaseKeyValueStore", () => {
	let connection: Connection;

	beforeEach(async () => {
		if (!OVEN_MYSQL_TEST_URL) throw new Error("OVEN_MYSQL_TEST_URL is not set");
		connection = await createConnection(OVEN_MYSQL_TEST_URL);
		await connection.query("DROP TABLE IF EXISTS kv_entries");
		await connection.query(
			"CREATE TABLE kv_entries (`key` VARCHAR(255) PRIMARY KEY, value VARCHAR(4096) NOT NULL, expires_at BIGINT)",
		);
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
	});

	afterEach(async () => {
		await connection.end();
		vi.useRealTimers();
	});

	test("getting a key after set restores the same value", async () => {
		const db = drizzle(connection, { mode: "default" });
		const store = new MySqlDatabaseKeyValueStore(db, entriesTable);

		await store.set("k1", "v1");

		expect(await store.get("k1")).toBe("v1");
	});

	test("a nonexistent key returns null", async () => {
		const db = drizzle(connection, { mode: "default" });
		const store = new MySqlDatabaseKeyValueStore(db, entriesTable);

		expect(await store.get("unknown")).toBeNull();
	});

	test("getting after ttlSeconds elapses returns null and removes the row", async () => {
		const db = drizzle(connection, { mode: "default" });
		const store = new MySqlDatabaseKeyValueStore(db, entriesTable);

		await store.set("k1", "v1", 60);
		vi.advanceTimersByTime(60_000 + 1);

		expect(await store.get("k1")).toBeNull();
		const [rows] = await connection.query("SELECT COUNT(*) as count FROM kv_entries");
		const [row] = rows as Array<{ count: number }>;
		expect(row?.count).toBe(0);
	});

	test("omitting ttlSeconds is treated as no expiry (expiresAt is null)", async () => {
		const db = drizzle(connection, { mode: "default" });
		const store = new MySqlDatabaseKeyValueStore(db, entriesTable);

		await store.set("k1", "v1");
		vi.advanceTimersByTime(1000 * 60 * 60 * 24 * 365);

		expect(await store.get("k1")).toBe("v1");
	});

	test("set overwrites an existing key (upsert adds no new row)", async () => {
		const db = drizzle(connection, { mode: "default" });
		const store = new MySqlDatabaseKeyValueStore(db, entriesTable);

		await store.set("k1", "v1");
		await store.set("k1", "v2");

		const [rows] = await connection.query("SELECT COUNT(*) as count FROM kv_entries");
		const [row] = rows as Array<{ count: number }>;
		expect(row?.count).toBe(1);
		expect(await store.get("k1")).toBe("v2");
	});

	test("delete removes the row, and subsequent get returns null", async () => {
		const db = drizzle(connection, { mode: "default" });
		const store = new MySqlDatabaseKeyValueStore(db, entriesTable);
		await store.set("k1", "v1");

		await store.delete("k1");

		expect(await store.get("k1")).toBeNull();
	});

	test("delete does not throw for a nonexistent key", async () => {
		const db = drizzle(connection, { mode: "default" });
		const store = new MySqlDatabaseKeyValueStore(db, entriesTable);

		await expect(store.delete("unknown")).resolves.toBeUndefined();
	});

	describe("consumeFixedWindow (live MySQL)", () => {
		test("atomically increments up to limit, preserves expires_at, and leaves row unchanged once limited", async () => {
			const db = drizzle(connection, { mode: "default" });
			const store = new MySqlDatabaseKeyValueStore(db, entriesTable);
			const expectedResetAt = Math.floor(Date.now() / 1000) + 60;

			const first = await store.consumeFixedWindow("bucket", 2, 60);
			vi.advanceTimersByTime(10_000);
			const second = await store.consumeFixedWindow("bucket", 2, 60);
			const third = await store.consumeFixedWindow("bucket", 2, 60);

			expect(first).toEqual({ allowed: true, count: 1, resetAt: expectedResetAt });
			expect(second).toEqual({ allowed: true, count: 2, resetAt: expectedResetAt });
			expect(third).toEqual({ allowed: false, count: 2, resetAt: expectedResetAt });

			const [rawRows] = await connection.query(
				"SELECT value, expires_at FROM kv_entries WHERE `key` = ?",
				["bucket"],
			);
			const [raw] = rawRows as Array<{ value: string; expires_at: number }>;
			expect(raw?.value).toBe(JSON.stringify({ count: 2, resetAt: expectedResetAt }));
			expect(raw?.expires_at).toBe(expectedResetAt * 1000);
		});

		test("resets after windowSeconds and recovers safely from corrupt, malformed, or expired rows", async () => {
			const db = drizzle(connection, { mode: "default" });
			const store = new MySqlDatabaseKeyValueStore(db, entriesTable);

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

		test("non-positive limits never mutate state and concurrent bursts obey limit", async () => {
			const db = drizzle(connection, { mode: "default" });
			const store = new MySqlDatabaseKeyValueStore(db, entriesTable);

			await expect(store.consumeFixedWindow("zero", 0, 60)).resolves.toMatchObject({
				allowed: false,
				count: 0,
			});
			const [zeroRows] = await connection.query("SELECT COUNT(*) as count FROM kv_entries");
			const [zeroRow] = zeroRows as Array<{ count: number }>;
			expect(zeroRow?.count).toBe(0);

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

		test("works with custom table and SQL column names (live MySQL)", async () => {
			await connection.query("DROP TABLE IF EXISTS custom_kv");
			await connection.query(
				"CREATE TABLE custom_kv (k VARCHAR(255) PRIMARY KEY, v VARCHAR(4096) NOT NULL, exp BIGINT)",
			);
			const customTable = mysqlTable("custom_kv", {
				key: varchar("k", { length: 255 }).primaryKey(),
				value: varchar("v", { length: 4096 }).notNull(),
				expiresAt: bigint("exp", { mode: "number" }),
			}) satisfies MySqlKeyValueRecordTable;
			const db = drizzle(connection, { mode: "default" });
			const store = new MySqlDatabaseKeyValueStore(db, customTable);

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
	});
});

interface StubQueryResultHKT extends MySqlQueryResultHKT {
	type: readonly [{ affectedRows: number }, ...unknown[]];
}

interface StubPreparedQueryHKT extends MySqlPreparedQueryHKT {
	type: StubPreparedQuery<
		this["config"] extends MySqlPreparedQueryConfig ? this["config"] : MySqlPreparedQueryConfig
	>;
}

class StubPreparedQuery<T extends MySqlPreparedQueryConfig> extends MySqlPreparedQuery<T> {
	constructor(private readonly runner: () => Promise<T["execute"]>) {
		super(undefined, undefined, undefined);
	}

	async execute(): Promise<T["execute"]> {
		return this.runner();
	}

	async *iterator(): AsyncGenerator<never> {}
}

type StubEntry = { key: string; value: string; expiresAt: number | null };
type PrepareQueryFields = Parameters<MySqlSession["prepareQuery"]>[1];

class StubKeyValueSession extends MySqlSession<StubQueryResultHKT, StubPreparedQueryHKT> {
	readonly rows = new Map<string, StubEntry>();
	readonly queries: Query[] = [];
	customWriteResult: unknown = undefined;

	constructor() {
		super(new MySqlDialect());
	}

	prepareQuery<T extends MySqlPreparedQueryConfig, TPrepared extends MySqlPreparedQueryHKT>(
		query: Query,
		fields: PrepareQueryFields,
	): PreparedQueryKind<TPrepared, T> {
		const prepared = new StubPreparedQuery<T>(async () => {
			await Promise.resolve();
			this.queries.push(query);
			const lowerSql = query.sql.toLowerCase();

			if (lowerSql.startsWith("insert ignore into ")) {
				if (this.customWriteResult !== undefined) {
					return this.customWriteResult as T["execute"];
				}
				const [key, value, expiresAt] = query.params as [string, string, number | null];
				if (this.rows.has(key)) {
					return [{ affectedRows: 0 }, []] as T["execute"];
				}
				this.rows.set(key, { key, value, expiresAt });
				return [{ affectedRows: 1 }, []] as T["execute"];
			}

			if (lowerSql.startsWith("update ")) {
				const isNullExpiry = lowerSql.includes(" is null");
				const setClause = lowerSql.split(" where ")[0] ?? "";
				const setsExpiresAt = setClause.includes("expires_at") || setClause.includes("`exp`");

				if (setsExpiresAt) {
					const value = query.params[0];
					const newExpiresAt = query.params[1];
					const key = query.params[2];
					const expectedValue = query.params[3];
					const expectedExpiresAt = isNullExpiry ? null : query.params[4];
					if (
						typeof value !== "string" ||
						(newExpiresAt !== null && typeof newExpiresAt !== "number") ||
						typeof key !== "string" ||
						typeof expectedValue !== "string"
					) {
						return [{ affectedRows: 0 }, []] as T["execute"];
					}
					const existing = this.rows.get(key);
					if (
						!existing ||
						existing.value !== expectedValue ||
						existing.expiresAt !== expectedExpiresAt
					) {
						return [{ affectedRows: 0 }, []] as T["execute"];
					}
					this.rows.set(key, { key, value, expiresAt: newExpiresAt });
					return [{ affectedRows: 1 }, []] as T["execute"];
				}

				const value = query.params[0];
				const key = query.params[1];
				const expectedValue = query.params[2];
				const expectedExpiresAt = isNullExpiry ? null : query.params[3];
				if (
					typeof value !== "string" ||
					typeof key !== "string" ||
					typeof expectedValue !== "string"
				) {
					return [{ affectedRows: 0 }, []] as T["execute"];
				}
				const existing = this.rows.get(key);
				if (
					!existing ||
					existing.value !== expectedValue ||
					existing.expiresAt !== expectedExpiresAt
				) {
					return [{ affectedRows: 0 }, []] as T["execute"];
				}
				this.rows.set(key, { key, value, expiresAt: existing.expiresAt });
				return [{ affectedRows: 1 }, []] as T["execute"];
			}

			if (lowerSql.startsWith("select ")) {
				const key = query.params[0];
				const existing = typeof key === "string" ? this.rows.get(key) : undefined;
				if (!existing) return [] as T["execute"];
				return [StubKeyValueSession.projectRow(existing, fields)] as T["execute"];
			}

			throw new Error(`StubKeyValueSession: unsupported SQL "${query.sql}"`);
		});
		return prepared as PreparedQueryKind<TPrepared, T>;
	}

	async all<T = unknown>(): Promise<T[]> {
		return [];
	}

	async transaction<T>(
		_transaction: (tx: MySqlTransaction<StubQueryResultHKT, StubPreparedQueryHKT>) => Promise<T>,
		_config?: MySqlTransactionConfig,
	): Promise<T> {
		throw new Error("StubKeyValueSession#transaction is not implemented");
	}

	private static projectRow(row: StubEntry, fields: PrepareQueryFields): Record<string, unknown> {
		if (!fields) return { ...row };
		const projected: Record<string, unknown> = {};
		for (const entry of fields) {
			const key = entry.path[0];
			if (!key) continue;
			if (key === "value") projected[key] = row.value;
			if (key === "expiresAt") projected[key] = row.expiresAt;
			if (key === "key") projected[key] = row.key;
		}
		return projected;
	}
}

describe("MySqlDatabaseKeyValueStore#consumeFixedWindow (driver contract)", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("handles insert-win, CAS increment-win, expired-reset-win, null expiresAt, custom table, and concurrent bursts via mysql2 affectedRows", async () => {
		const session = new StubKeyValueSession();
		const db = new MySqlDatabase<StubQueryResultHKT, StubPreparedQueryHKT>(
			new MySqlDialect(),
			session,
			undefined,
			"default",
		);
		const store = new MySqlDatabaseKeyValueStore(db, entriesTable);
		const nowSeconds = Math.floor(Date.now() / 1000);

		const first = await store.consumeFixedWindow("bucket", 2, 60);
		expect(first).toEqual({ allowed: true, count: 1, resetAt: nowSeconds + 60 });
		expect(session.queries.at(-1)?.sql.toLowerCase()).toMatch(/^insert ignore into /);

		const second = await store.consumeFixedWindow("bucket", 2, 60);
		expect(second).toEqual({ allowed: true, count: 2, resetAt: nowSeconds + 60 });
		expect(
			session.queries.some((q) => {
				const s = q.sql.toLowerCase();
				return s.startsWith("update ") && s.includes("`value` = ?");
			}),
		).toBe(true);

		const limited = await store.consumeFixedWindow("bucket", 2, 60);
		expect(limited).toEqual({ allowed: false, count: 2, resetAt: nowSeconds + 60 });

		vi.advanceTimersByTime(60_000);
		const reset = await store.consumeFixedWindow("bucket", 2, 60);
		expect(reset).toEqual({ allowed: true, count: 1, resetAt: nowSeconds + 120 });

		// Rows with expiresAt = null use `expires_at is null` in CAS WHERE clauses.
		session.rows.set("no-ttl", {
			key: "no-ttl",
			value: JSON.stringify({ count: 1, resetAt: Math.floor(Date.now() / 1000) + 60 }),
			expiresAt: null,
		});
		const noTtlNext = await store.consumeFixedWindow("no-ttl", 2, 60);
		expect(noTtlNext).toMatchObject({ allowed: true, count: 2 });
		expect(session.queries.some((q) => q.sql.toLowerCase().includes(" is null"))).toBe(true);

		session.rows.set("corrupt-no-ttl", { key: "corrupt-no-ttl", value: "bad", expiresAt: null });
		await expect(store.consumeFixedWindow("corrupt-no-ttl", 2, 60)).resolves.toMatchObject({
			allowed: true,
			count: 1,
		});

		// Concurrent 10-way burst obeys limit=3 strictly via CAS retries without follow-up SELECT drift.
		const burst = await Promise.all(
			Array.from({ length: 10 }, () => store.consumeFixedWindow("burst", 3, 60)),
		);
		const allowedCounts = burst
			.filter((result) => result.allowed)
			.map((result) => result.count)
			.sort((a, b) => a - b);
		expect(allowedCounts).toEqual([1, 2, 3]);
		expect(burst.filter((result) => !result.allowed)).toHaveLength(7);

		// Custom table and SQL column names work identically.
		const customTable = mysqlTable("custom_kv", {
			key: varchar("k", { length: 255 }).primaryKey(),
			value: varchar("v", { length: 4096 }).notNull(),
			expiresAt: bigint("exp", { mode: "number" }),
		}) satisfies MySqlKeyValueRecordTable;
		const customStore = new MySqlDatabaseKeyValueStore(db, customTable);
		await expect(customStore.consumeFixedWindow("ck", 1, 30)).resolves.toMatchObject({
			allowed: true,
			count: 1,
		});
		await expect(customStore.consumeFixedWindow("ck", 1, 30)).resolves.toMatchObject({
			allowed: false,
			count: 1,
		});
	});

	test("throws when a non-mysql2 driver shape is returned without overriding rowsAffectedFrom, and works when overridden", async () => {
		const session = new StubKeyValueSession();
		session.customWriteResult = { rowsAffected: 1 };
		const db = new MySqlDatabase<StubQueryResultHKT, StubPreparedQueryHKT>(
			new MySqlDialect(),
			session,
			undefined,
			"default",
		);

		const defaultStore = new MySqlDatabaseKeyValueStore(db, entriesTable);
		await expect(defaultStore.consumeFixedWindow("bucket", 2, 60)).rejects.toThrow(
			/rowsAffectedFrom/,
		);

		class CustomDriverStore extends MySqlDatabaseKeyValueStore<
			StubQueryResultHKT,
			StubPreparedQueryHKT
		> {
			protected rowsAffectedFrom(result: unknown): number {
				if (
					typeof result === "object" &&
					result !== null &&
					"rowsAffected" in result &&
					typeof result.rowsAffected === "number"
				) {
					return result.rowsAffected;
				}
				return super.rowsAffectedFrom(result);
			}
		}

		const customStore = new CustomDriverStore(db, entriesTable);
		await expect(customStore.consumeFixedWindow("bucket", 2, 60)).resolves.toMatchObject({
			allowed: true,
			count: 1,
		});
	});
});
