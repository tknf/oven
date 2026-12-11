/**
 * A `SessionStorage` backed by an arbitrary Drizzle (pg-core) table injected via the
 * constructor. This is a parallel dialect-specific implementation of the same
 * contract (including its design decisions, column contract, and decision not to
 * implement sliding TTL) as `SQLiteDatabaseSessionStorage` in
 * `sqlite_database_session_storage.ts`, targeting pg-core (see the JSDoc in
 * `pg_model.ts` for the "parallel dialect-specific implementation" approach).
 *
 * Only a session id (a 256-bit random hex string returned by `generateSessionId()`) is
 * kept in the cookie; the actual data is stored as a row in the injected table.
 *
 * Both `db` (`PgDatabase<TQueryResult, TSchema>` — `TQueryResult` is promoted to a
 * class type parameter; see the module JSDoc in `pg_model.ts`) and `table` are
 * injected via the constructor. The column contract `table` must satisfy
 * (`PgSessionRecordTable`):
 * - `id` (TEXT NOT NULL, expected PRIMARY KEY): the session id
 * - `data` (TEXT NOT NULL): `session.data` serialized via `JSON.stringify`
 * - `expiresAt` (a numeric column holding epoch ms, NOT NULL): the expiry time. If
 *   this has already passed at read time, treat it as expired (empty session)
 *
 * The reasons for not implementing sliding TTL and for keeping GC out of scope are
 * the same as for `SQLiteDatabaseSessionStorage` (see the module JSDoc in
 * `sqlite_database_session_storage.ts`).
 */
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { and, eq, gt } from "drizzle-orm";
import { bigint, index, pgTable, text } from "drizzle-orm/pg-core";
import type { AnyPgColumn, PgTable, TableConfig } from "drizzle-orm/pg-core";
import { isSessionData, Session } from "./session.js";
import type { SessionCookieOptions, SessionLifetimeOptions } from "./session_storage.js";
import { generateSessionId, SessionStorage } from "./session_storage.js";

/**
 * The type of a Drizzle table that has the columns required by
 * `PgDatabaseSessionStorage`. Uses `AnyPgColumn` (the same idea as `AnySQLiteColumn`
 * in `SQLiteSessionRecordTable`) and does not care about the table name or any other
 * columns present.
 */
export type PgSessionRecordTable = PgTable<TableConfig> & {
	id: AnyPgColumn<{ data: string; notNull: true }>;
	data: AnyPgColumn<{ data: string; notNull: true }>;
	expiresAt: AnyPgColumn<{ data: number; notNull: true }>;
};

/**
 * A session table that also stores when each session was created or last
 * regenerated (epoch ms). Required for `absoluteTimeoutSeconds`.
 */
export type PgSessionCreatedAtRecordTable = PgSessionRecordTable & {
	createdAt: AnyPgColumn<{ data: number; notNull: true }>;
};

export type PgDatabaseSessionStorageOptions = SessionCookieOptions &
	SessionLifetimeOptions & {
		/** Idle expiry in seconds, extended on every `commit`. Defaults to 30 days. */
		ttlSeconds?: number;
	};

const DEFAULT_TTL_SECONDS = 60 * 60 * 24 * 30;

const hasCreatedAtColumn = (table: PgSessionRecordTable): table is PgSessionCreatedAtRecordTable =>
	"createdAt" in table;

export class PgDatabaseSessionStorage<
	TQueryResult extends PgQueryResultHKT,
> extends SessionStorage {
	private readonly ttlSeconds: number;
	private readonly absoluteTimeoutMs: number | undefined;
	/** The table narrowed to `PgSessionCreatedAtRecordTable` when it has the column. */
	private readonly createdAtTable: PgSessionCreatedAtRecordTable | undefined;

	constructor(
		private readonly db: PgDatabase<TQueryResult>,
		private readonly table: PgSessionRecordTable,
		options: PgDatabaseSessionStorageOptions = {},
	) {
		const { ttlSeconds, absoluteTimeoutSeconds, ...cookieOptions } = options;
		super(cookieOptions);
		this.ttlSeconds = ttlSeconds ?? DEFAULT_TTL_SECONDS;
		this.absoluteTimeoutMs = this.resolveAbsoluteTimeoutMs(absoluteTimeoutSeconds);
		this.createdAtTable = hasCreatedAtColumn(table) ? table : undefined;
		if (this.absoluteTimeoutMs !== undefined && this.createdAtTable === undefined) {
			throw new Error(
				"PgDatabaseSessionStorage: absoluteTimeoutSeconds requires a createdAt column on the session table",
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

		const data = PgDatabaseSessionStorage.parseData(row.data);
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
 * Factory that returns a default schema satisfying `PgSessionRecordTable`. The table
 * name can be changed via the `tableName` argument (default `"sessions"`). Migration
 * generation is left to the application via drizzle-kit (this factory only provides
 * the schema definition).
 */
export const pgSessionsTable = (tableName = "sessions") =>
	pgTable(
		tableName,
		{
			id: text("id").primaryKey(),
			data: text("data").notNull(),
			expiresAt: bigint("expires_at", { mode: "number" }).notNull(),
		},
		(t) => [
			/** Index for TTL GC (bulk deletion of rows whose `expires_at` is in the past). */
			index(`${tableName}_expires_at_idx`).on(t.expiresAt),
		],
	) satisfies PgSessionRecordTable;
