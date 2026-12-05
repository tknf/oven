/**
 * `KeyValueStore` backed by an injected arbitrary table on Drizzle
 * (mysql-core). This is a dialect-parallel implementation of the same
 * contract (including its design decisions, column contract, and the
 * decision not to run GC) as `SQLiteDatabaseKeyValueStore` in
 * `sqlite_database_key_value_store.ts` and `PgDatabaseKeyValueStore` in
 * `pg_database_key_value_store.ts` (see the JSDoc in `mysql_model.ts` for
 * the "dialect-parallel implementation" rationale).
 *
 * Both `db` (`MySqlDatabase<TQueryResult, TPreparedQueryHKT>`; both type
 * parameters are promoted onto the class — see the module JSDoc in
 * `mysql_database_session_storage.ts`) and `table` are constructor-injected.
 * The column contract `table` must satisfy (`MySqlKeyValueRecordTable`):
 * - `key` (TEXT/VARCHAR NOT NULL, expected PRIMARY KEY)
 * - `value` (LONGTEXT/TEXT NOT NULL)
 * - `expiresAt` (numeric `bigint` column holding epoch ms; nullable):
 *   `null` means "never expires"
 *
 * `set` upserts using mysql-core's `onDuplicateKeyUpdate` (which has no
 * `target`; see "upsert" in `mysql_model.ts`).
 *
 * The rationale for not running GC is the same as
 * `SQLiteDatabaseKeyValueStore` (see the module JSDoc in
 * `sqlite_database_key_value_store.ts`).
 */
import { and, eq, lte, sql } from "drizzle-orm";
import { bigint, index, longtext, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import type {
	AnyMySqlColumn,
	MySqlDatabase,
	MySqlQueryResultHKT,
	MySqlTable,
	PreparedQueryHKTBase,
	TableConfig,
} from "drizzle-orm/mysql-core";
import type { FixedWindowState } from "./fixed_window_state.js";
import { assertValidWindowSeconds, parseFixedWindowState } from "./fixed_window_state.js";
import type { AtomicFixedWindowCounter, FixedWindowConsumeResult } from "./key_value_store.js";
import { KeyValueStore } from "./key_value_store.js";

/** Shape of a mysql2 driver `insert`/`update`/`delete` result (`[ResultSetHeader, FieldPacket[]]`). */
type MySql2StyleResult = readonly [{ affectedRows: number }, ...unknown[]];

/** Whether `value` has the mysql2 result shape read by `MySqlDatabaseKeyValueStore#rowsAffectedFrom`. */
const isMySql2StyleResult = (value: unknown): value is MySql2StyleResult =>
	Array.isArray(value) &&
	value.length > 0 &&
	typeof value[0] === "object" &&
	value[0] !== null &&
	"affectedRows" in value[0] &&
	typeof value[0].affectedRows === "number";

const MAX_CONSUME_RETRIES = 3;

/**
 * Type of a Drizzle table holding the columns `MySqlDatabaseKeyValueStore`
 * requires. Uses `AnyMySqlColumn` (the same approach as
 * `MySqlSessionRecordTable`), and does not constrain the table name or any
 * other columns.
 */
export type MySqlKeyValueRecordTable = MySqlTable<TableConfig> & {
	key: AnyMySqlColumn<{ data: string; notNull: true }>;
	value: AnyMySqlColumn<{ data: string; notNull: true }>;
	expiresAt: AnyMySqlColumn<{ data: number; notNull: false }>;
};

/** `KeyValueStore` backed by an injected Drizzle mysql-core table (see module doc). */
export class MySqlDatabaseKeyValueStore<
	TQueryResult extends MySqlQueryResultHKT,
	TPreparedQueryHKT extends PreparedQueryHKTBase,
>
	extends KeyValueStore
	implements AtomicFixedWindowCounter
{
	constructor(
		private readonly db: MySqlDatabase<TQueryResult, TPreparedQueryHKT>,
		private readonly table: MySqlKeyValueRecordTable,
	) {
		super();
	}

	/**
	 * Reads the number of rows actually changed from an `insert().ignore()` /
	 * `update()` result (MySQL has no `RETURNING`). Subclasses using a
	 * non-mysql2 driver (e.g. PlanetScale) should override this hook (same design
	 * as `MySqlModel#rowsAffectedFrom`).
	 */
	protected rowsAffectedFrom(result: unknown): number {
		if (isMySql2StyleResult(result)) return result[0].affectedRows;
		throw new Error(
			"MySqlDatabaseKeyValueStore#rowsAffectedFrom: unknown execution result shape. " +
				"When using a non-mysql2 driver (e.g. PlanetScale), override rowsAffectedFrom " +
				"in a subclass to read the affected row count from that driver's result shape.",
		);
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
			.onDuplicateKeyUpdate({ set: { value, expiresAt } });
	}

	/** Deletes `key`. Does not throw if the key does not exist. */
	async delete(key: string): Promise<void> {
		await this.db.delete(this.table).where(eq(this.table.key, key));
	}

	/**
	 * Atomically checks and increments a fixed-window counter using conditional
	 * `INSERT IGNORE` + single-row conditional `UPDATE` statements (`rowsAffectedFrom`).
	 */
	async consumeFixedWindow(
		key: string,
		limit: number,
		windowSeconds: number,
	): Promise<FixedWindowConsumeResult> {
		const windowSec = assertValidWindowSeconds(windowSeconds);

		if (!Number.isFinite(limit) || limit <= 0) {
			const nowMs = Date.now();
			const nowSeconds = Math.floor(nowMs / 1000);
			const active = await this.readActiveState(key, nowMs, nowSeconds);
			return {
				allowed: false,
				count: active?.count ?? 0,
				resetAt: active?.resetAt ?? nowSeconds,
			};
		}

		const limitCeiling = Math.ceil(limit);

		for (let attempt = 0; attempt < MAX_CONSUME_RETRIES; attempt++) {
			const nowMs = Date.now();
			const nowSeconds = Math.floor(nowMs / 1000);
			const newResetAt = nowSeconds + windowSec;
			const newExpiresAt = newResetAt * 1000;
			const initialValue = JSON.stringify({ count: 1, resetAt: newResetAt });

			const insertResult = await this.db
				.insert(this.table)
				.ignore()
				.values({ key, value: initialValue, expiresAt: newExpiresAt });
			if (this.rowsAffectedFrom(insertResult) === 1) {
				return { allowed: true, count: 1, resetAt: newResetAt };
			}

			const activeBelowLimit = sql`case when (${this.table.expiresAt} is null or ${this.table.expiresAt} > ${nowMs}) and json_valid(${this.table.value}) then case when json_type(${this.table.value}) = 'OBJECT' and json_type(json_extract(${this.table.value}, '$.count')) in ('INTEGER', 'UNSIGNED INTEGER') and json_type(json_extract(${this.table.value}, '$.resetAt')) in ('INTEGER', 'UNSIGNED INTEGER') then case when cast(json_extract(${this.table.value}, '$.count') as signed) >= 0 and cast(json_extract(${this.table.value}, '$.resetAt') as signed) > ${nowSeconds} and cast(json_extract(${this.table.value}, '$.count') as signed) < ${limitCeiling} then 1 else 0 end else 0 end else 0 end`;

			const incrementResult = await this.db
				.update(this.table)
				.set({
					value: sql`concat('{"count":', cast(json_extract(${this.table.value}, '$.count') as signed) + 1, ',"resetAt":', cast(json_extract(${this.table.value}, '$.resetAt') as signed), '}')`,
				})
				.where(and(eq(this.table.key, key), sql`${activeBelowLimit} = 1`));

			if (this.rowsAffectedFrom(incrementResult) === 1) {
				const rows = await this.db
					.select({ value: this.table.value })
					.from(this.table)
					.where(eq(this.table.key, key));
				const state = parseFixedWindowState(rows[0]?.value ?? null);
				return {
					allowed: true,
					count: state?.count ?? 1,
					resetAt: state?.resetAt ?? newResetAt,
				};
			}

			const activeAndValid = sql`case when (${this.table.expiresAt} is null or ${this.table.expiresAt} > ${nowMs}) and json_valid(${this.table.value}) then case when json_type(${this.table.value}) = 'OBJECT' and json_type(json_extract(${this.table.value}, '$.count')) in ('INTEGER', 'UNSIGNED INTEGER') and json_type(json_extract(${this.table.value}, '$.resetAt')) in ('INTEGER', 'UNSIGNED INTEGER') then case when cast(json_extract(${this.table.value}, '$.count') as signed) >= 0 and cast(json_extract(${this.table.value}, '$.resetAt') as signed) > ${nowSeconds} then 1 else 0 end else 0 end else 0 end`;

			const resetResult = await this.db
				.update(this.table)
				.set({ value: initialValue, expiresAt: newExpiresAt })
				.where(and(eq(this.table.key, key), sql`${activeAndValid} = 0`));

			if (this.rowsAffectedFrom(resetResult) === 1) {
				return { allowed: true, count: 1, resetAt: newResetAt };
			}

			const active = await this.readActiveState(key, nowMs, nowSeconds);
			if (active && active.count >= limitCeiling) {
				return {
					allowed: false,
					count: active.count,
					resetAt: active.resetAt,
				};
			}
		}

		return {
			allowed: false,
			count: limitCeiling,
			resetAt: Math.floor(Date.now() / 1000) + 1,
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
 * Factory returning a default schema satisfying `MySqlKeyValueRecordTable`.
 * The table name can be changed via the `tableName` argument (default
 * `"kv_entries"`). Migration generation is left to the application via
 * drizzle-kit (this factory only provides the schema definition).
 */
export const mysqlKeyValueTable = (tableName = "kv_entries") =>
	mysqlTable(
		tableName,
		{
			key: varchar("key", { length: 255 }).primaryKey(),
			value: longtext("value").notNull(),
			expiresAt: bigint("expires_at", { mode: "number" }),
		},
		(t) => [
			/** Index for TTL GC (bulk deletion of rows whose `expires_at` is in the past). */
			index(`${tableName}_expires_at_idx`).on(t.expiresAt),
		],
	) satisfies MySqlKeyValueRecordTable;
