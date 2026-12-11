/**
 * A `SessionStorage` backed by an arbitrary Drizzle (sqlite-core) table injected via
 * the constructor. Only a session id (a 256-bit random hex string returned by
 * `generateSessionId()`) is kept in the cookie; the actual data is stored as a row in
 * the injected table.
 *
 * **Parallel dialect-specific implementation** (see `sqlite_model.ts`): the Postgres
 * counterpart is implemented independently as `PgDatabaseSessionStorage` in
 * `pg_database_session_storage.ts` (no shared abstraction is created, since Drizzle's
 * type system is itself parallel across dialects).
 *
 * Both `db` (`BaseSQLiteDatabase`; assumes a libSQL/`@libsql/client`-family driver, but
 * the type itself is driver-agnostic) and `table` are injected via the constructor.
 * The column contract `table` must satisfy (`SQLiteSessionRecordTable`):
 * - `id` (TEXT NOT NULL, expected PRIMARY KEY): the session id
 * - `data` (TEXT NOT NULL): `session.data` serialized via `JSON.stringify`
 * - `expiresAt` (INTEGER NOT NULL): the expiry time (epoch ms). If this has already
 *   passed at read time, treat it as expired (empty session)
 *
 * **Decision to not support sliding TTL**: the "carry `refreshedAt` inside the value"
 * approach is specific to `KeyValueSessionStorage`'s requirements (avoiding a
 * dependency on Cloudflare KV's `getWithMetadata`). For DB backends, only the column
 * contract of `id`/`data`/`expiresAt` is provided. While running `UPDATE ... SET
 * expires_at = ?` on every request is less of a concern for a DB than for KV,
 * implementing unconditional sliding refresh would still be adding functionality that
 * was not requested, so it is not implemented here (TTL is fixed; the constructor
 * shape is kept aligned so the same threshold-based approach as
 * `KeyValueSessionStorage` could be added later if needed). Deleting expired rows
 * (GC) is likewise kept out of scope for the same reason.
 */
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { and, eq, gt } from "drizzle-orm";
import { index, integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import type { AnySQLiteColumn, SQLiteTable, TableConfig } from "drizzle-orm/sqlite-core";
import { isSessionData, Session } from "./session.js";
import type { SessionCookieOptions, SessionLifetimeOptions } from "./session_storage.js";
import { generateSessionId, SessionStorage } from "./session_storage.js";

/**
 * The type of a Drizzle table that has the columns required by
 * `SQLiteDatabaseSessionStorage`. Uses `AnySQLiteColumn` (a type drizzle-orm provides
 * so it can accept columns of a specific type from any schema — the same "accepting
 * interface not tied to a concrete schema" idea as in `id_generator.ts`) and does not
 * care about the table name or any other columns present.
 */
export type SQLiteSessionRecordTable = SQLiteTable<TableConfig> & {
	id: AnySQLiteColumn<{ data: string; notNull: true }>;
	data: AnySQLiteColumn<{ data: string; notNull: true }>;
	expiresAt: AnySQLiteColumn<{ data: number; notNull: true }>;
};

/**
 * A session table that also stores when each session was created or last
 * regenerated (epoch ms). Required for `absoluteTimeoutSeconds`.
 */
export type SQLiteSessionCreatedAtRecordTable = SQLiteSessionRecordTable & {
	createdAt: AnySQLiteColumn<{ data: number; notNull: true }>;
};

export type SQLiteDatabaseSessionStorageOptions = SessionCookieOptions &
	SessionLifetimeOptions & {
		/** Idle expiry in seconds, extended on every `commit`. Defaults to 30 days. */
		ttlSeconds?: number;
	};

const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 30;

const hasCreatedAtColumn = (
	table: SQLiteSessionRecordTable,
): table is SQLiteSessionCreatedAtRecordTable => "createdAt" in table;

export class SQLiteDatabaseSessionStorage extends SessionStorage {
	private readonly ttlSeconds: number;
	private readonly absoluteTimeoutMs: number | undefined;
	/** The table narrowed to `SQLiteSessionCreatedAtRecordTable` when it has the column. */
	private readonly createdAtTable: SQLiteSessionCreatedAtRecordTable | undefined;

	constructor(
		private readonly db: BaseSQLiteDatabase<"async", unknown>,
		private readonly table: SQLiteSessionRecordTable,
		options: SQLiteDatabaseSessionStorageOptions = {},
	) {
		const { ttlSeconds, absoluteTimeoutSeconds, ...cookieOptions } = options;
		super(cookieOptions);
		this.ttlSeconds = ttlSeconds ?? DEFAULT_TTL_SECONDS;
		this.absoluteTimeoutMs = this.resolveAbsoluteTimeoutMs(absoluteTimeoutSeconds);
		this.createdAtTable = hasCreatedAtColumn(table) ? table : undefined;
		if (this.absoluteTimeoutMs !== undefined && this.createdAtTable === undefined) {
			throw new Error(
				"SQLiteDatabaseSessionStorage: absoluteTimeoutSeconds requires a createdAt column on the session table",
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

		const data = SQLiteDatabaseSessionStorage.parseData(row.data);
		return data ? new Session(id, data) : new Session("");
	}

	/**
	 * Persists session changes.
	 *
	 * - New sessions (`!session.id`) or regenerated sessions (`session.needsRegeneration`)
	 *   insert a row under a fresh id (deleting the old id first on regeneration).
	 * - Existing sessions update only while the row still exists and is unexpired, so
	 *   a concurrent `destroy()` (logout) cannot be resurrected by an in-flight request.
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

		const updated = await this.db
			.update(this.table)
			.set({ data, expiresAt })
			.where(and(eq(this.table.id, oldId), gt(this.table.expiresAt, now)))
			.returning({ id: this.table.id });
		if (updated.length === 0) {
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
 * Factory that returns a default schema satisfying `SQLiteSessionRecordTable`. The
 * table name can be changed via the `tableName` argument (default `"sessions"`).
 * Migration generation is left to the application via drizzle-kit (this factory
 * only provides the schema definition).
 */
export const sqliteSessionsTable = (tableName = "sessions") =>
	sqliteTable(
		tableName,
		{
			id: text("id").primaryKey(),
			data: text("data").notNull(),
			expiresAt: integer("expires_at").notNull(),
		},
		(t) => [
			/** Index for TTL GC (bulk deletion of rows whose `expires_at` is in the past). */
			index(`${tableName}_expires_at_idx`).on(t.expiresAt),
		],
	) satisfies SQLiteSessionRecordTable;
