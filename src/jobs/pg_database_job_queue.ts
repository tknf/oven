/**
 * Postgres (pg-core) version of a `JobQueue` implementation that uses the RDB itself as
 * the job queue. A parallel dialect implementation
 * of `sqlite_database_job_queue.ts`'s `SQLiteDatabaseJobQueue`, sharing the same
 * contract (column contract, algorithm, JSDoc structure) ported to pg-core (see the
 * "parallel dialect implementations" note in `pg_model.ts`'s module JSDoc). This is the
 * producer side, paired with `PgDatabaseJobWorker` (`pg_database_job_worker.ts`).
 *
 * Injecting an arbitrary Drizzle (pg-core) table follows the same convention as
 * `PgDatabaseKeyValueStore` (`kv/pg_database_key_value_store.ts`) and
 * `PgDatabaseSessionStorage` (`session/pg_database_session_storage.ts`) — how the
 * column contract is accepted, typing via `AnyPgColumn`, and constructor injection of
 * db/table.
 *
 * Both `db` (`PgDatabase<TQueryResult, TSchema>`; see `pg_model.ts`'s module JSDoc for
 * why `TQueryResult` is promoted to a class type parameter) and `table` are
 * constructor-injected. `table`'s required column contract (`PgJobRecordTable`) has the
 * same column names and meaning as `SQLiteJobRecordTable`, but `runAt`/`lockedAt`/
 * `failedAt`/`createdAt` (columns that store epoch ms) would be out of range for a
 * 32-bit `integer`, so `bigint(..., { mode: "number" })` is used instead (same
 * reasoning as `createdAt`/`updatedAt` in `pg_model.ts`):
 * - `id` (TEXT NOT NULL, expected PRIMARY KEY)
 * - `name` (TEXT NOT NULL): the job name (must match the registration key in `JobRegistry`)
 * - `payload` (TEXT NOT NULL): the payload string produced by `JSON.stringify`
 * - `runAt` (bigint mode number, NOT NULL): scheduled execution time (epoch ms)
 * - `priority` (INTEGER NOT NULL): priority; lower is higher priority (default 0; kept
 *   as `integer` since 32 bits is enough)
 * - `attempts` (INTEGER NOT NULL): number of execution attempts (starts at 0; kept as
 *   `integer` since 32 bits is enough)
 * - `lockedAt` (bigint mode number, nullable): time a worker claimed the row (epoch ms);
 *   `null` means unclaimed
 * - `failedAt` (bigint mode number, nullable): time of the final failure; rows with a
 *   non-null value are never retried by `PgDatabaseJobWorker`
 * - `lastError` (TEXT, nullable): the most recent error content
 * - `createdAt` (bigint mode number, NOT NULL): time the job was enqueued (epoch ms)
 *
 * ID generation follows the same convention as `PgModel` (default
 * `SnowflakeIdGenerator`; the `id` column is assumed to be a string type).
 */
import { bigint, index, integer, pgTable, text, uniqueIndex } from "drizzle-orm/pg-core";
import type {
	AnyPgColumn,
	PgDatabase,
	PgQueryResultHKT,
	PgTable,
	TableConfig,
} from "drizzle-orm/pg-core";
import type { Job } from "./job.js";
import { validateJobPayload } from "./job.js";
import type { EnqueueOptions } from "./job_queue.js";
import { assertValidEnqueueOptions, JobQueue } from "./job_queue.js";
import type { IdGenerator } from "../support/id_generator.js";
import { SnowflakeIdGenerator } from "../support/id_generator.js";

/**
 * Type of a Drizzle table with the columns required by `PgDatabaseJobQueue`/
 * `PgDatabaseJobWorker`. Uses `AnyPgColumn` (same idea as `PgKeyValueRecordTable`
 * etc.), so the table name and other column layout are unconstrained. `uniqueKey` is
 * optional for backwards compatibility with tables defined before deduplication
 * support; passing `options.uniqueKey` requires it.
 */
export type PgJobRecordTable = PgTable<TableConfig> & {
	id: AnyPgColumn<{ data: string; notNull: true }>;
	name: AnyPgColumn<{ data: string; notNull: true }>;
	payload: AnyPgColumn<{ data: string; notNull: true }>;
	runAt: AnyPgColumn<{ data: number; notNull: true }>;
	priority: AnyPgColumn<{ data: number; notNull: true }>;
	attempts: AnyPgColumn<{ data: number; notNull: true }>;
	lockedAt: AnyPgColumn<{ data: number; notNull: false }>;
	failedAt: AnyPgColumn<{ data: number; notNull: false }>;
	lastError: AnyPgColumn<{ data: string; notNull: false }>;
	uniqueKey?: AnyPgColumn<{ data: string; notNull: false }>;
	createdAt: AnyPgColumn<{ data: number; notNull: true }>;
};

export type PgDatabaseJobQueueOptions = {
	/** `IdGenerator` used for id generation. Defaults to `SnowflakeIdGenerator` (same convention as `PgModel`). */
	idGenerator?: IdGenerator;
};

export class PgDatabaseJobQueue<
	TQueryResult extends PgQueryResultHKT,
	TSchema extends Record<string, unknown> = Record<string, never>,
> extends JobQueue {
	private readonly idGenerator: IdGenerator;

	constructor(
		private readonly db: PgDatabase<TQueryResult, TSchema>,
		private readonly table: PgJobRecordTable,
		options: PgDatabaseJobQueueOptions = {},
	) {
		super();
		this.idGenerator = options.idGenerator ?? new SnowflakeIdGenerator();
	}

	/**
	 * Returns a queue instance bound to transaction `tx` (matching `PgModel#with`;
	 * pg-core's `PgTransaction` extends `PgDatabase`) so domain writes and job
	 * enqueues commit or roll back atomically.
	 */
	with(tx: PgDatabase<TQueryResult, TSchema>): PgDatabaseJobQueue<TQueryResult, TSchema> {
		return new PgDatabaseJobQueue(tx, this.table, { idGenerator: this.idGenerator });
	}

	/**
	 * Validates `options` and `payload` (via `job.schema` if declared),
	 * JSON-stringifies the validated payload, and inserts a single row. When
	 * `options.uniqueKey` is specified, duplicate enqueues while a pending row holds
	 * the same key are ignored via `ON CONFLICT DO NOTHING`.
	 */
	async enqueue<TPayload>(
		job: Job<TPayload>,
		payload: TPayload,
		options?: EnqueueOptions,
	): Promise<void> {
		assertValidEnqueueOptions(options);
		if (options?.uniqueKey !== undefined && !this.table.uniqueKey) {
			throw new Error(
				"uniqueKey requires a jobs table with a uniqueKey column (e.g. from pgJobsTable())",
			);
		}
		const validated = await validateJobPayload(job, payload);

		const now = Date.now();
		const values = {
			id: this.idGenerator.generate(),
			name: job.name,
			payload: JSON.stringify(validated),
			runAt: now + (options?.delaySeconds ?? 0) * 1000,
			priority: options?.priority ?? 0,
			attempts: 0,
			lockedAt: null,
			failedAt: null,
			lastError: null,
			...(this.table.uniqueKey ? { uniqueKey: options?.uniqueKey ?? null } : {}),
			createdAt: now,
		};

		if (options?.uniqueKey !== undefined && this.table.uniqueKey) {
			await this.db
				.insert(this.table)
				.values(values)
				.onConflictDoNothing({ target: [this.table.name, this.table.uniqueKey] });
			return;
		}

		await this.db.insert(this.table).values(values);
	}
}

/**
 * Factory that returns a default schema satisfying `PgJobRecordTable`. The table name
 * can be changed via the `tableName` argument (default `"jobs"`). Migration generation
 * is the application's responsibility via drizzle-kit (this factory only provides the
 * schema definition).
 */
export const pgJobsTable = (tableName = "jobs") =>
	pgTable(
		tableName,
		{
			id: text("id").primaryKey(),
			name: text("name").notNull(),
			payload: text("payload").notNull(),
			runAt: bigint("run_at", { mode: "number" }).notNull(),
			priority: integer("priority").notNull(),
			attempts: integer("attempts").notNull(),
			lockedAt: bigint("locked_at", { mode: "number" }),
			failedAt: bigint("failed_at", { mode: "number" }),
			lastError: text("last_error"),
			uniqueKey: text("unique_key"),
			createdAt: bigint("created_at", { mode: "number" }).notNull(),
		},
		(t) => [
			/**
			 * Composite index for the claim-candidate SELECT (`PgDatabaseJobWorker#claim`),
			 * which scans with
			 * `WHERE failed_at IS NULL AND run_at <= now ... ORDER BY priority, run_at`.
			 */
			index(`${tableName}_priority_run_at_idx`).on(t.priority, t.runAt),
			/** Unique index supporting pending per-job-name deduplication via `EnqueueOptions.uniqueKey`. */
			uniqueIndex(`${tableName}_unique_key_idx`).on(t.name, t.uniqueKey),
		],
	) satisfies PgJobRecordTable;
