/**
 * A `SessionStorage` backed by an arbitrary Drizzle (mysql-core) table injected via
 * the constructor. This is a parallel dialect-specific implementation of the same
 * contract (including its design decisions, column contract, and decision not to
 * implement sliding TTL) as `SQLiteDatabaseSessionStorage` in
 * `sqlite_database_session_storage.ts` and `PgDatabaseSessionStorage` in
 * `pg_database_session_storage.ts`, targeting mysql-core (see the JSDoc in
 * `mysql_model.ts` for the "parallel dialect-specific implementation" approach).
 *
 * Only a session id (a 256-bit random hex string returned by `generateSessionId()`) is
 * kept in the cookie; the actual data is stored as a row in the injected table.
 *
 * Both `db` (`MySqlDatabase<TQueryResult, TPreparedQueryHKT>` — both are promoted to
 * class type parameters; see the module JSDoc in `mysql_model.ts`) and `table` are
 * injected via the constructor. The column contract `table` must satisfy
 * (`MySqlSessionRecordTable`):
 * - `id` (TEXT/VARCHAR NOT NULL, expected PRIMARY KEY): the session id
 * - `data` (LONGTEXT/TEXT NOT NULL): `session.data` serialized via `JSON.stringify`
 * - `expiresAt` (a numeric column holding epoch ms, `bigint`, NOT NULL): the expiry
 *   time. If this has already passed at read time, treat it as expired (empty
 *   session)
 *
 * `commit` upserts using mysql-core's `onDuplicateKeyUpdate` (which has no `target`;
 * see "upsert" in `mysql_model.ts`).
 *
 * The reasons for not implementing sliding TTL and for keeping GC out of scope are
 * the same as for `SQLiteDatabaseSessionStorage` (see the module JSDoc in
 * `sqlite_database_session_storage.ts`).
 */
import { and, eq, gt } from "drizzle-orm";
import { bigint, index, longtext, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import type {
	AnyMySqlColumn,
	MySqlDatabase,
	MySqlQueryResultHKT,
	MySqlTable,
	PreparedQueryHKTBase,
	TableConfig,
} from "drizzle-orm/mysql-core";
import { isSessionData, Session } from "./session.js";
import type { SessionCookieOptions, SessionLifetimeOptions } from "./session_storage.js";
import { generateSessionId, SessionStorage } from "./session_storage.js";

/**
 * The type of a Drizzle table that has the columns required by
 * `MySqlDatabaseSessionStorage`. Uses `AnyMySqlColumn` (the same idea as
 * `AnySQLiteColumn` in `SQLiteSessionRecordTable`) and does not care about the table
 * name or any other columns present.
 */
export type MySqlSessionRecordTable = MySqlTable<TableConfig> & {
	id: AnyMySqlColumn<{ data: string; notNull: true }>;
	data: AnyMySqlColumn<{ data: string; notNull: true }>;
	expiresAt: AnyMySqlColumn<{ data: number; notNull: true }>;
};

/**
 * A session table that also stores when each session was created or last
 * regenerated (epoch ms). Required for `absoluteTimeoutSeconds`.
 */
export type MySqlSessionCreatedAtRecordTable = MySqlSessionRecordTable & {
	createdAt: AnyMySqlColumn<{ data: number; notNull: true }>;
};

export type MySqlDatabaseSessionStorageOptions = SessionCookieOptions &
	SessionLifetimeOptions & {
		/** Idle expiry in seconds, extended on every `commit`. Defaults to 30 days. */
		ttlSeconds?: number;
	};

const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 30;

const hasCreatedAtColumn = (
	table: MySqlSessionRecordTable,
): table is MySqlSessionCreatedAtRecordTable => "createdAt" in table;

export class MySqlDatabaseSessionStorage<
	TQueryResult extends MySqlQueryResultHKT,
	TPreparedQueryHKT extends PreparedQueryHKTBase,
> extends SessionStorage {
	private readonly ttlSeconds: number;
	private readonly absoluteTimeoutMs: number | undefined;
	/** The table narrowed to `MySqlSessionCreatedAtRecordTable` when it has the column. */
	private readonly createdAtTable: MySqlSessionCreatedAtRecordTable | undefined;

	constructor(
		private readonly db: MySqlDatabase<TQueryResult, TPreparedQueryHKT>,
		private readonly table: MySqlSessionRecordTable,
		options: MySqlDatabaseSessionStorageOptions = {},
	) {
		const { ttlSeconds, absoluteTimeoutSeconds, ...cookieOptions } = options;
		super(cookieOptions);
		this.ttlSeconds = ttlSeconds ?? DEFAULT_TTL_SECONDS;
		this.absoluteTimeoutMs = this.resolveAbsoluteTimeoutMs(absoluteTimeoutSeconds);
		this.createdAtTable = hasCreatedAtColumn(table) ? table : undefined;
		if (this.absoluteTimeoutMs !== undefined && this.createdAtTable === undefined) {
			throw new Error(
				"MySqlDatabaseSessionStorage: absoluteTimeoutSeconds requires a createdAt column on the session table",
			);
		}
	}

	async get(cookieHeader: string | null): Promise<Session> {
		const id = this.readSessionCookie(cookieHeader);
		if (!id) return new Session("");

		const t = this.createdAtTable;
		const [row] =
			t === undefined
				? await this.db
						.select({ id: this.table.id, data: this.table.data, expiresAt: this.table.expiresAt })
						.from(this.table)
						.where(eq(this.table.id, id))
				: await this.db
						.select({ id: t.id, data: t.data, expiresAt: t.expiresAt, createdAt: t.createdAt })
						.from(t)
						.where(eq(t.id, id));
		if (!row) return new Session("");

		const now = Date.now();
		if (row.expiresAt <= now) return new Session("");

		const createdAt =
			"createdAt" in row && typeof row.createdAt === "number" ? row.createdAt : undefined;
		if (
			this.absoluteTimeoutMs !== undefined &&
			createdAt !== undefined &&
			createdAt + this.absoluteTimeoutMs <= now
		) {
			return new Session("");
		}

		const data = MySqlDatabaseSessionStorage.parseData(row.data);
		return data ? new Session(id, data) : new Session("");
	}

	/**
	 * Persists session changes.
	 *
	 * - New sessions (`!session.id`) or regenerated sessions (`session.needsRegeneration`)
	 *   insert a row under a fresh id (deleting the old id first on regeneration).
	 * - Existing sessions issue a conditional `UPDATE` scoped to unexpired rows (which
	 *   never inserts a deleted row) and re-verify row existence so a concurrent
	 *   `destroy()` cannot be resurrected by an in-flight request.
	 */
	async commit(session: Session): Promise<string> {
		if (session.isDestroyed) return this.buildDestroyCookie();

		const oldId = session.id;
		const now = Date.now();
		const expiresAt = now + this.ttlSeconds * 1000;
		const data = JSON.stringify(session.data);

		if (session.needsRegeneration || !oldId) {
			const id = generateSessionId();
			if (session.needsRegeneration && oldId) {
				await this.db.delete(this.table).where(eq(this.table.id, oldId));
			}
			if (this.createdAtTable === undefined) {
				await this.db.insert(this.table).values({ id, data, expiresAt });
			} else {
				await this.db.insert(this.createdAtTable).values({ id, data, expiresAt, createdAt: now });
			}
			session.acknowledgeRegeneration();
			return this.buildCommitCookie(id);
		}

		await this.db
			.update(this.table)
			.set({ data, expiresAt })
			.where(and(eq(this.table.id, oldId), gt(this.table.expiresAt, now)));
		const [existing] = await this.db
			.select({ id: this.table.id })
			.from(this.table)
			.where(and(eq(this.table.id, oldId), gt(this.table.expiresAt, now)))
			.limit(1);
		if (!existing) {
			session.markDestroyed();
			return this.buildDestroyCookie();
		}

		return this.buildCommitCookie(oldId);
	}

	async destroy(session: Session): Promise<string> {
		if (session.id) await this.db.delete(this.table).where(eq(this.table.id, session.id));
		session.markDestroyed();

		return this.buildDestroyCookie();
	}

	private static parseData(raw: string): Record<string, unknown> | null {
		try {
			const parsed: unknown = JSON.parse(raw);
			return isSessionData(parsed) ? parsed : null;
		} catch {
			return null;
		}
	}
}

/**
 * Factory that returns a default schema satisfying `MySqlSessionRecordTable`. The
 * table name can be changed via the `tableName` argument (default `"sessions"`).
 * Migration generation is left to the application via drizzle-kit (this factory
 * only provides the schema definition).
 */
export const mysqlSessionsTable = (tableName = "sessions") =>
	mysqlTable(
		tableName,
		{
			id: varchar("id", { length: 255 }).primaryKey(),
			data: longtext("data").notNull(),
			expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
		},
		(t) => [
			/** Index for TTL GC (bulk deletion of rows whose `expires_at` is in the past). */
			index(`${tableName}_expires_at_idx`).on(t.expiresAt),
		],
	) satisfies MySqlSessionRecordTable;
