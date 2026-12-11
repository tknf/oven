/**
 * MySQL (mysql-core) version of the consumer that polls and executes rows enqueued by
 * `MySqlDatabaseJobQueue` (`mysql_database_job_queue.ts`). A parallel dialect
 * implementation of `sqlite_database_job_worker.ts`'s `SQLiteDatabaseJobWorker`, sharing
 * the same contract (claim strategy, at-least-once delivery, handling of unknown job
 * names, retry planning) ported to mysql-core (same decision as `sqlite_model.ts`'s
 * parallel dialect implementations).
 *
 * **Claim strategy, delivery guarantee, handling of unknown job names**: identical to
 * `sqlite_database_job_worker.ts`'s module JSDoc (the same algorithm is reused across
 * all three dialects without relying on dialect-specific features such as
 * `SELECT ... FOR UPDATE SKIP LOCKED`).
 *
 * **How rowsAffected is obtained (a MySQL-specific compromise)**: since MySQL doesn't
 * support `UPDATE ... RETURNING` (see the "handling the lack of RETURNING support" note
 * in `mysql_model.ts`'s module JSDoc), claim success can't be determined from the row
 * count of `.returning({ id })` as in the SQLite/Pg versions. This class uses the same
 * technique as `MySqlModel#rowsAffectedFrom` (reading `affectedRows` off mysql2's
 * `[ResultSetHeader, FieldPacket[]]` result shape) via a `protected rowsAffectedFrom`
 * hook. The default implementation only supports the mysql2 shape; subclasses using a
 * non-mysql2 driver (e.g. PlanetScale) should override it.
 *
 * `db` (`MySqlDatabase<TQueryResult, TPreparedQueryHKT, TSchema>`; see `mysql_model.ts`'s
 * module JSDoc), `table` (`MySqlJobRecordTable`; see `mysql_database_job_queue.ts`), and
 * `registry` (`JobRegistry`) are all constructor-injected.
 *
 * `DatabaseJobWorkerOptions`/`DatabaseJobWorkerHooks` are dialect-independent types, so
 * they are imported and reused from `sqlite_database_job_worker.ts` (not redefined here).
 */
import { and, asc, eq, isNull, lt, lte, or } from "drizzle-orm";
import type {
	MySqlDatabase,
	MySqlQueryResultHKT,
	PreparedQueryHKTBase,
} from "drizzle-orm/mysql-core";
import { JobPayloadValidationError } from "./job.js";
import type { MySqlJobRecordTable } from "./mysql_database_job_queue.js";
import type {
	DatabaseJobWorkerHooks,
	DatabaseJobWorkerOptions,
} from "./sqlite_database_job_worker.js";
import type { JobRegistry, RegisteredJob } from "./job_registry.js";
import { resolveLeaseRenewalMs, startLeaseRenewal } from "./lease_renewal.js";

export type { DatabaseJobWorkerHooks, DatabaseJobWorkerOptions };

const DEFAULT_MAX_ATTEMPTS = 5;
const DEFAULT_VISIBILITY_TIMEOUT_SECONDS = 300;
const DEFAULT_BATCH_SIZE = 10;
const DEFAULT_INTERVAL_MS = 1000;
const DEFAULT_MAX_ERROR_BACKOFF_MS = 30_000;
const DEFAULT_BACKOFF_SECONDS = (attempt: number): number =>
	Math.min(3600, 30 * 2 ** (attempt - 1));

/** The subset of columns from a `runOnce` candidate row needed for processing. */
type ClaimCandidate = {
	id: string;
	name: string;
	payload: string;
	attempts: number;
};

/**
 * Shape of a mysql2 driver `update` result (`[ResultSetHeader, FieldPacket[]]`).
 * Identical to `mysql_model.ts`'s `MySql2StyleResult` (duplicated here since it's a
 * private helper — same reasoning as the `sleep` duplication in
 * `sqlite_database_job_worker.ts`).
 */
type MySql2StyleResult = readonly [{ affectedRows: number }, ...unknown[]];

/** Whether `value` has the mysql2 result shape readable by the default `rowsAffectedFrom` implementation. */
const isMySql2StyleResult = (value: unknown): value is MySql2StyleResult =>
	Array.isArray(value) &&
	value.length > 0 &&
	typeof value[0] === "object" &&
	value[0] !== null &&
	"affectedRows" in value[0] &&
	typeof value[0].affectedRows === "number";

/**
 * Returns a Promise that resolves after `ms` milliseconds, or as soon as `signal` is
 * aborted, whichever comes first. Identical implementation to the same-named helper in
 * `sqlite_database_job_worker.ts` (duplicating it across each dialect file follows the
 * project's "three similar lines beat premature abstraction" policy).
 */
const sleep = (ms: number, signal: AbortSignal): Promise<void> =>
	new Promise((resolve) => {
		if (signal.aborted) {
			resolve();
			return;
		}

		const onAbort = (): void => {
			clearTimeout(timer);
			resolve();
		};
		const timer = setTimeout(() => {
			signal.removeEventListener("abort", onAbort);
			resolve();
		}, ms);
		signal.addEventListener("abort", onAbort, { once: true });
	});

export class MySqlDatabaseJobWorker<
	TQueryResult extends MySqlQueryResultHKT,
	TPreparedQueryHKT extends PreparedQueryHKTBase,
	TSchema extends Record<string, unknown> = Record<string, never>,
> {
	private readonly maxAttempts: number;
	private readonly backoffSeconds: (attempt: number) => number;
	private readonly visibilityTimeoutSeconds: number;
	private readonly batchSize: number;
	private readonly leaseRenewalMs: number | undefined;
	private readonly hooks: DatabaseJobWorkerHooks;

	constructor(
		private readonly db: MySqlDatabase<TQueryResult, TPreparedQueryHKT, TSchema>,
		private readonly table: MySqlJobRecordTable,
		private readonly registry: JobRegistry,
		options: DatabaseJobWorkerOptions = {},
		hooks: DatabaseJobWorkerHooks = {},
	) {
		this.maxAttempts = options.maxAttempts ?? DEFAULT_MAX_ATTEMPTS;
		this.backoffSeconds = options.backoffSeconds ?? DEFAULT_BACKOFF_SECONDS;
		this.visibilityTimeoutSeconds =
			options.visibilityTimeoutSeconds ?? DEFAULT_VISIBILITY_TIMEOUT_SECONDS;
		this.batchSize = options.batchSize ?? DEFAULT_BATCH_SIZE;
		this.leaseRenewalMs = resolveLeaseRenewalMs(
			options.leaseRenewalSeconds,
			this.visibilityTimeoutSeconds,
		);
		this.hooks = hooks;
	}

	/**
	 * Reads the number of rows actually changed from an `update()` result (see the
	 * "how rowsAffected is obtained" note in the module JSDoc). The default
	 * implementation reads the mysql2 result shape. Subclasses using a non-mysql2
	 * driver (e.g. PlanetScale) should override this method (same design as
	 * `MySqlModel#rowsAffectedFrom`).
	 */
	protected rowsAffectedFrom(result: unknown): number {
		if (isMySql2StyleResult(result)) return result[0].affectedRows;
		throw new Error(
			"MySqlDatabaseJobWorker#rowsAffectedFrom: unknown execution result shape. " +
				"When using a non-mysql2 driver (e.g. PlanetScale), override rowsAffectedFrom " +
				"in a subclass to read the affected row count from that driver's result shape.",
		);
	}

	/**
	 * Claims up to `batchSize` runnable rows and processes them. Candidates are claimed
	 * in `priority` ascending order (lower is higher priority), with `runAt` ascending
	 * as the tiebreaker. Returns the number of rows successfully claimed and attempted
	 * (including unknown jobs and errors; skipped rows are not counted).
	 */
	async runOnce(): Promise<number> {
		const now = Date.now();
		const staleBefore = now - this.visibilityTimeoutSeconds * 1000;
		const unclaimed = or(isNull(this.table.lockedAt), lt(this.table.lockedAt, staleBefore));

		const candidates = await this.db
			.select({
				id: this.table.id,
				name: this.table.name,
				payload: this.table.payload,
				attempts: this.table.attempts,
			})
			.from(this.table)
			.where(and(isNull(this.table.failedAt), lte(this.table.runAt, now), unclaimed))
			.orderBy(asc(this.table.priority), asc(this.table.runAt))
			.limit(this.batchSize);

		let processed = 0;
		for (const candidate of candidates) {
			const releaseUniqueKey = this.table.uniqueKey ? { uniqueKey: null } : {};
			const registered = this.registry.resolve(candidate.name);
			if (!registered) {
				const abortedResult = await this.db
					.update(this.table)
					.set({
						failedAt: Date.now(),
						lastError: `Aborted: unregistered job name "${candidate.name}"`,
						...releaseUniqueKey,
					})
					.where(and(eq(this.table.id, candidate.id), isNull(this.table.failedAt), unclaimed));
				if (this.rowsAffectedFrom(abortedResult) !== 1) continue;

				processed += 1;
				this.hooks.onUnknownJob?.(candidate.name);
				continue;
			}

			if (candidate.attempts >= this.maxAttempts) {
				const abortedResult = await this.db
					.update(this.table)
					.set({
						failedAt: Date.now(),
						lockedAt: null,
						lastError: `Aborted: exceeded maxAttempts (${this.maxAttempts}) before completing`,
						...releaseUniqueKey,
					})
					.where(
						and(
							eq(this.table.id, candidate.id),
							isNull(this.table.failedAt),
							eq(this.table.attempts, candidate.attempts),
							unclaimed,
						),
					);
				if (this.rowsAffectedFrom(abortedResult) === 1) processed += 1;
				continue;
			}

			const claimedAt = Date.now();
			const claimedAttempts = candidate.attempts + 1;
			const result = await this.db
				.update(this.table)
				.set({ lockedAt: claimedAt, attempts: claimedAttempts })
				.where(
					and(
						eq(this.table.id, candidate.id),
						isNull(this.table.failedAt),
						eq(this.table.attempts, candidate.attempts),
						unclaimed,
					),
				);
			/**
			 * If another worker already claimed this row, the affected count is 0 (via
			 * `rowsAffectedFrom`; see the "how rowsAffected is obtained" note in the
			 * module JSDoc). In that case, skip this row and move on to the next candidate.
			 */
			if (this.rowsAffectedFrom(result) !== 1) continue;

			processed += 1;
			await this.processClaimedRow(candidate, registered, claimedAt, claimedAttempts);
		}

		return processed;
	}

	/**
	 * Polling loop for long-running processes such as Node. Same contract as `run` in
	 * `sqlite_database_job_worker.ts` (repeats `runOnce` until `signal.aborted`, waiting
	 * `intervalMs` when a batch processes zero rows, and reporting/backing off on
	 * infrastructure errors).
	 */
	async run({
		signal,
		intervalMs = DEFAULT_INTERVAL_MS,
		maxErrorBackoffMs = DEFAULT_MAX_ERROR_BACKOFF_MS,
	}: {
		signal: AbortSignal;
		intervalMs?: number;
		maxErrorBackoffMs?: number;
	}): Promise<void> {
		let consecutiveErrors = 0;

		while (!signal.aborted) {
			try {
				const processed = await this.runOnce();
				consecutiveErrors = 0;
				if (processed === 0) {
					await sleep(intervalMs, signal);
				}
			} catch (error) {
				if (signal.aborted) break;
				consecutiveErrors += 1;
				this.hooks.onWorkerError?.(error);
				const backoffMs = Math.min(
					maxErrorBackoffMs,
					intervalMs * 2 ** Math.min(consecutiveErrors - 1, 20),
				);
				await sleep(backoffMs, signal);
			}
		}
	}

	/**
	 * Processes a single claimed row. JSON-parses and schema-validates `payload` before
	 * executing `perform`; payload validation failures fail permanently, while execution
	 * errors (including validation errors thrown by child enqueues) follow `markFailure`.
	 */
	private async processClaimedRow(
		candidate: ClaimCandidate,
		registered: RegisteredJob,
		claimedAt: number,
		claimedAttempts: number,
	): Promise<void> {
		let validated: unknown;
		try {
			const payload: unknown = JSON.parse(candidate.payload);
			validated = registered.validate ? await registered.validate(payload) : payload;
		} catch (error) {
			this.hooks.onJobError?.(candidate.name, error);
			if (error instanceof JobPayloadValidationError) {
				await this.markPermanentFailure(candidate, error, claimedAt, claimedAttempts);
				return;
			}
			await this.markFailure(candidate, error, claimedAt, claimedAttempts);
			return;
		}

		const renewal = startLeaseRenewal(claimedAt, this.leaseRenewalMs, async (current, next) => {
			const result = await this.db
				.update(this.table)
				.set({ lockedAt: next })
				.where(
					and(
						eq(this.table.id, candidate.id),
						eq(this.table.lockedAt, current),
						eq(this.table.attempts, claimedAttempts),
					),
				);
			return this.rowsAffectedFrom(result) === 1;
		});
		let lease = claimedAt;
		try {
			try {
				await (registered.execute ? registered.execute(validated) : registered.perform(validated));
			} finally {
				lease = await renewal.stop();
			}
			await this.db
				.delete(this.table)
				.where(
					and(
						eq(this.table.id, candidate.id),
						eq(this.table.lockedAt, lease),
						eq(this.table.attempts, claimedAttempts),
					),
				);
		} catch (error) {
			this.hooks.onJobError?.(candidate.name, error);
			await this.markFailure(candidate, error, lease, claimedAttempts);
		}
	}

	/** Marks a row permanently failed (`failedAt`/`lastError`), clearing `uniqueKey` if present. */
	private async markPermanentFailure(
		candidate: ClaimCandidate,
		error: unknown,
		claimedAt: number,
		claimedAttempts: number,
	): Promise<void> {
		const now = Date.now();
		const leaseFenced = and(
			eq(this.table.id, candidate.id),
			eq(this.table.lockedAt, claimedAt),
			eq(this.table.attempts, claimedAttempts),
		);
		await this.db
			.update(this.table)
			.set({
				failedAt: now,
				lastError: String(error),
				...(this.table.uniqueKey ? { uniqueKey: null } : {}),
			})
			.where(leaseFenced);
	}

	/**
	 * Builds a retry plan for a failed row (`attempts` was already incremented when the
	 * row was claimed). Same lease-fenced algorithm as `markFailure` in
	 * `sqlite_database_job_worker.ts`.
	 */
	private async markFailure(
		candidate: ClaimCandidate,
		error: unknown,
		claimedAt: number,
		claimedAttempts: number,
	): Promise<void> {
		if (claimedAttempts >= this.maxAttempts) {
			await this.markPermanentFailure(candidate, error, claimedAt, claimedAttempts);
			return;
		}

		const now = Date.now();
		await this.db
			.update(this.table)
			.set({ runAt: now + this.backoffSeconds(claimedAttempts) * 1000, lockedAt: null })
			.where(
				and(
					eq(this.table.id, candidate.id),
					eq(this.table.lockedAt, claimedAt),
					eq(this.table.attempts, claimedAttempts),
				),
			);
	}
}
