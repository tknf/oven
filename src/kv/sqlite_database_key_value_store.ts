/**
 * `KeyValueStore` backed by an injected arbitrary table on Drizzle
 * (sqlite-core). Ports the same approach (how the column contract is
 * accepted, typing via `AnySQLiteColumn`, upsert) used by
 * `SQLiteDatabaseSessionStorage` in `session/sqlite_database_session_storage.ts`
 * to `KeyValueStore` (§4.8).
 *
 * **Dialect-parallel implementation** (see `sqlite_model.ts`): the Postgres
 * version is implemented independently as `PgDatabaseKeyValueStore` in
 * `pg_database_key_value_store.ts`, and the MySQL version as
 * `MySqlDatabaseKeyValueStore` in `mysql_database_key_value_store.ts`
 * (since Drizzle's type system runs in parallel across dialects, no shared
 * abstraction is introduced; only the method vocabulary is shared).
 *
 * Both `db` (`BaseSQLiteDatabase`; assumes a libSQL/`@libsql/client`-family
 * driver, though the type itself is driver-independent) and `table` are
 * constructor-injected. The column contract `table` must satisfy
 * (`SQLiteKeyValueRecordTable`):
 * - `key` (TEXT NOT NULL, expected PRIMARY KEY)
 * - `value` (TEXT NOT NULL)
 * - `expiresAt` (INTEGER, nullable): expiration time (epoch ms). `null`
 *   means "never expires"
 *
 * Actively running GC (cleanup) of expired rows is out of scope (same
 * decision as the `DatabaseSessionStorage` family — see the module JSDoc in
 * `sqlite_database_session_storage.ts`). `get` deletes an expired row on a
 * best-effort basis before returning `null`, but this is incidental cleanup
 * during a read, not a mechanism that actively seeks out and removes
 * unread expired rows.
 */
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { and, eq, lte, sql } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { AnySQLiteColumn, SQLiteTable, TableConfig } from "drizzle-orm/sqlite-core";
import type { FixedWindowState } from "./fixed_window_state.js";
import {
	assertValidWindowSeconds,
	clampRateLimitCeiling,
	parseFixedWindowState,
} from "./fixed_window_state.js";
import type { AtomicFixedWindowCounter, FixedWindowConsumeResult } from "./key_value_store.js";
import { KeyValueStore } from "./key_value_store.js";

/**
 * Type of a Drizzle table holding the columns `SQLiteDatabaseKeyValueStore`
 * requires. Uses `AnySQLiteColumn` (the same approach as
 * `SQLiteSessionRecordTable`), and does not constrain the table name or any
 * other columns.
 */
export type SQLiteKeyValueRecordTable = SQLiteTable<TableConfig> & {
	key: AnySQLiteColumn<{ data: string; notNull: true }>;
	value: AnySQLiteColumn<{ data: string; notNull: true }>;
	expiresAt: AnySQLiteColumn<{ data: number; notNull: false }>;
};

/** `KeyValueStore` backed by an injected Drizzle sqlite-core table (see module doc). */
export class SQLiteDatabaseKeyValueStore extends KeyValueStore implements AtomicFixedWindowCounter {
	constructor(
		private readonly db: BaseSQLiteDatabase<"async", unknown>,
		private readonly table: SQLiteKeyValueRecordTable,
	) {
		super();
	}

	/** Returns the value for `key`, or `null` if missing or expired (see module doc). */
	async get(key: string): Promise<string | null> {
		const rows = await this.db
			.select({ value: this.table.value, expiresAt: this.table.expiresAt })
			.from(this.table)
			.where(eq(this.table.key, key));
		const row = rows[0];
		if (!row) return null;

		const now = Date.now();
		if (row.expiresAt !== null && row.expiresAt <= now) {
			await this.db
				.delete(this.table)
				.where(and(eq(this.table.key, key), lte(this.table.expiresAt, now)));
			return null;
		}

		return row.value;
	}

	/** Upserts `value` under `key`, optionally with a TTL in seconds. */
	async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
		const expiresAt = ttlSeconds === undefined ? null : Date.now() + ttlSeconds * 1000;

		await this.db
			.insert(this.table)
			.values({ key, value, expiresAt })
			.onConflictDoUpdate({ target: this.table.key, set: { value, expiresAt } });
	}

	/** Deletes `key`. Does not throw if the key does not exist. */
	async delete(key: string): Promise<void> {
		await this.db.delete(this.table).where(eq(this.table.key, key));
	}

	/**
	 * Atomically checks and increments a fixed-window counter in a single SQL
	 * `INSERT ... ON CONFLICT DO UPDATE ... RETURNING` statement.
	 */
	async consumeFixedWindow(
		key: string,
		limit: number,
		windowSeconds: number,
	): Promise<FixedWindowConsumeResult> {
		const windowSec = assertValidWindowSeconds(windowSeconds);
		const nowMs = Date.now();
		const nowSeconds = Math.floor(nowMs / 1000);

		if (!Number.isFinite(limit) || limit <= 0) {
			const active = await this.readActiveState(key, nowMs, nowSeconds);
			return {
				allowed: false,
				count: active?.count ?? 0,
				resetAt: active?.resetAt ?? nowSeconds,
			};
		}

		const limitCeiling = clampRateLimitCeiling(limit);
		const newResetAt = nowSeconds + windowSec;
		const newExpiresAt = newResetAt * 1000;
		const initialValue = JSON.stringify({ count: 1, resetAt: newResetAt });

		const rows = await this.db
			.insert(this.table)
			.values({ key, value: initialValue, expiresAt: newExpiresAt })
			.onConflictDoUpdate({
				target: this.table.key,
				set: {
					value: sql`case when (${this.table.expiresAt} is null or ${this.table.expiresAt} > ${nowMs}) and json_valid(${this.table.value}) = 1 then case when json_type(${this.table.value}) = 'object' and json_type(${this.table.value}, '$.count') = 'integer' and json_type(${this.table.value}, '$.resetAt') = 'integer' then case when json_extract(${this.table.value}, '$.count') >= 0 and json_extract(${this.table.value}, '$.resetAt') > ${nowSeconds} then json_object('count', json_extract(${this.table.value}, '$.count') + 1, 'resetAt', json_extract(${this.table.value}, '$.resetAt')) else ${initialValue} end else ${initialValue} end else ${initialValue} end`,
					expiresAt: sql`case when (${this.table.expiresAt} is null or ${this.table.expiresAt} > ${nowMs}) and json_valid(${this.table.value}) = 1 then case when json_type(${this.table.value}) = 'object' and json_type(${this.table.value}, '$.count') = 'integer' and json_type(${this.table.value}, '$.resetAt') = 'integer' then case when json_extract(${this.table.value}, '$.count') >= 0 and json_extract(${this.table.value}, '$.resetAt') > ${nowSeconds} then ${this.table.expiresAt} else ${newExpiresAt} end else ${newExpiresAt} end else ${newExpiresAt} end`,
				},
				setWhere: sql`case when (${this.table.expiresAt} is null or ${this.table.expiresAt} > ${nowMs}) and json_valid(${this.table.value}) = 1 then case when json_type(${this.table.value}) = 'object' and json_type(${this.table.value}, '$.count') = 'integer' and json_type(${this.table.value}, '$.resetAt') = 'integer' then case when json_extract(${this.table.value}, '$.count') >= 0 and json_extract(${this.table.value}, '$.resetAt') > ${nowSeconds} then json_extract(${this.table.value}, '$.count') < ${limitCeiling} else 1 end else 1 end else 1 end = 1`,
			})
			.returning({ value: this.table.value });

		const updated = rows[0];
		if (updated) {
			const state = parseFixedWindowState(updated.value);
			return {
				allowed: true,
				count: state?.count ?? 1,
				resetAt: state?.resetAt ?? newResetAt,
			};
		}

		const active = await this.readActiveState(key, nowMs, nowSeconds);
		return {
			allowed: false,
			count: active?.count ?? limitCeiling,
			resetAt: active?.resetAt ?? nowSeconds + 1,
		};
	}

	private async readActiveState(
		key: string,
		nowMs: number,
		nowSeconds: number,
	): Promise<FixedWindowState | null> {
		const rows = await this.db
			.select({ value: this.table.value, expiresAt: this.table.expiresAt })
			.from(this.table)
			.where(eq(this.table.key, key));
		const row = rows[0];
		if (!row) return null;
		if (row.expiresAt !== null && row.expiresAt <= nowMs) return null;

		const state = parseFixedWindowState(row.value);
		if (!state || state.resetAt <= nowSeconds) return null;
		return state;
	}
}

/**
 * Factory returning a default schema satisfying `SQLiteKeyValueRecordTable`.
 * The table name can be changed via the `tableName` argument (default
 * `"kv_entries"`). Migration generation is left to the application via
 * drizzle-kit (this factory only provides the schema definition).
 */
export const sqliteKeyValueTable = (tableName = "kv_entries") =>
	sqliteTable(
		tableName,
		{
			key: text("key").primaryKey(),
			value: text("value").notNull(),
			expiresAt: integer("expires_at"),
		},
		(t) => [
			/** Index for TTL GC (bulk deletion of rows whose `expires_at` is in the past). */
			index(`${tableName}_expires_at_idx`).on(t.expiresAt),
		],
	) satisfies SQLiteKeyValueRecordTable;
