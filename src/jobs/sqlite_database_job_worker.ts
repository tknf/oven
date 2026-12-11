/**
 * The consumer side that polls and executes rows enqueued by `SQLiteDatabaseJobQueue`
 * (`sqlite_database_job_queue.ts`). Since the RDB alone handles the queue, no external
 * middleware such as Cloudflare Queues is required.
 *
 * **Claim strategy**: candidates are SELECTed, then each row is individually UPDATEd
 * (an optimistic claim) before being processed. This does not rely on dialect-specific
 * features such as `SELECT ... FOR UPDATE SKIP LOCKED` (a constraint that lets the same
 * algorithm be reused across SQLite/Postgres/MySQL — same decision as the parallel
 * dialect implementations in `sqlite_model.ts`). rowsAffected is counted the same way
 * as `SQLiteModel#updateWhere` — from the length of the `.returning({ id })` row array
 * (avoiding any dependency on a driver-specific execution result type).
 *
 * **Delivery guarantee is at-least-once**: if a worker crashes after `perform`
 * completes but before the DELETE, another worker will re-claim and re-run the same row
 * once `visibilityTimeoutSeconds` has elapsed. Job `perform` implementations must be
 * idempotent.
 *
 * **Unknown job names are never retried**: a row whose `registry.resolve` fails is
 * immediately marked with `failedAt` and removed from further processing (calling
 * `hooks.onUnknownJob`). This shares the same philosophy as `QueueConsumer` in
 * `cloudflare/queue_consumer.ts`, but where CF's QueueConsumer discards the message
 * itself via `message.ack()`, the DB queue instead leaves the row with `failedAt` set.
 * Since a DB queue's rows are themselves an observable record (they can later be
 * inspected with `SELECT * FROM jobs WHERE failed_at IS NOT NULL`), leaving a "failed"
 * row is more consistent here than discarding it.
 *
 * `db` (`BaseSQLiteDatabase`; assumes a libSQL/`@libsql/client`-family driver, but the
 * type itself is driver-independent), `table` (`SQLiteJobRecordTable`; see
 * `sqlite_database_job_queue.ts`), and `registry` (`JobRegistry`) are all
 * constructor-injected. `db`'s type is genericized over `TSchema` for the same reason
 * as `SQLiteDatabaseJobQueue` (so a `db` created with `drizzle(client, { schema })` can
 * be accepted as-is).
 *
 * **Parallel dialect implementations**: the Postgres version is implemented
 * independently as `pg_database_job_worker.ts`, and the MySQL version as
 * `mysql_database_job_worker.ts` (same decision as `sqlite_model.ts`).
 * `DatabaseJobWorkerOptions`/`DatabaseJobWorkerHooks` are dialect-independent in shape,
 * but for now are exported only from this file (whether to split them into a shared
 * file will be decided when porting to Pg/MySQL).
 */
import { and, asc, eq, isNull, lt, lte, or } from "drizzle-orm";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import { JobPayloadValidationError } from "./job.js";
import type { SQLiteJobRecordTable } from "./sqlite_database_job_queue.js";
import type { JobRegistry, RegisteredJob } from "./job_registry.js";
import { resolveLeaseRenewalMs, startLeaseRenewal } from "./lease_renewal.js";

export type DatabaseJobWorkerOptions = {
	/** Maximum retry count (including the initial attempt). Default 5. Once reached, `failedAt` is set and the row is no longer processed. */
	maxAttempts?: number;
	/**
	 * Function computing backoff seconds from the number of failed attempts
	 * (1-indexed). Defaults to exponential backoff `30 * 2 ** (attempt - 1)`, capped at
	 * 3600 seconds (1 hour).
	 */
	backoffSeconds?: (attempt: number) => number;
	/**
	 * Claim visibility timeout in seconds. A row whose `lockedAt` is older than this
	 * many seconds is considered abandoned (the worker that claimed it is assumed
	 * dead), allowing another worker to re-claim it. Default 300 seconds.
	 */
	visibilityTimeoutSeconds?: number;
	/**
	 * How often, in seconds, a running job renews its claim (moves `lockedAt`
	 * forward) so a job that runs longer than `visibilityTimeoutSeconds` is not
	 * re-claimed by another worker. Defaults to a third of
	 * `visibilityTimeoutSeconds`. Pass `false` to disable renewal, which
	 * restores the earlier behavior: a job still running after the timeout may
	 * run again on another worker.
	 */
	leaseRenewalSeconds?: number | false;
	/** Maximum number of rows `runOnce` processes per call. Default 10. */
	batchSize?: number;
};

/** Optional hooks for bridging in-flight events to logging etc. (same vocabulary as `QueueConsumerHooks`). */
export type DatabaseJobWorkerHooks = {
	/** Called when no job is registered for `name` (the row has already been marked `failedAt`). */
	onUnknownJob?: (name: string) => void;
	/** Called when a job's `perform` throws (right before the retry decision). */
	onJobError?: (name: string, error: unknown) => void;
	/** Called when `runOnce()` throws an infrastructure/database error inside `run()`, before backing off. */
	onWorkerError?: (error: unknown) => void;
};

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
 * Returns a Promise that resolves after `ms` milliseconds, or as soon as `signal` is
 * aborted, whichever comes first. Reliably clears the timer on abort and the event
 * listener on timeout, so `SQLiteDatabaseJobWorker#run`'s polling loop can stop without
 * leaking resources.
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

export class SQLiteDatabaseJobWorker<
	TSchema extends Record<string, unknown> = Record<string, never>,
> {
	private readonly maxAttempts: number;
	private readonly backoffSeconds: (attempt: number) => number;
	private readonly visibilityTimeoutSeconds: number;
	private readonly batchSize: number;
	private readonly leaseRenewalMs: number | undefined;
	private readonly hooks: DatabaseJobWorkerHooks;

	constructor(
		private readonly db: BaseSQLiteDatabase<"async", unknown, TSchema>,
		private readonly table: SQLiteJobRecordTable,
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
				const aborted = await this.db
					.update(this.table)
					.set({
						failedAt: Date.now(),
						lastError: `Aborted: unregistered job name "${candidate.name}"`,
						...releaseUniqueKey,
					})
					.where(and(eq(this.table.id, candidate.id), isNull(this.table.failedAt), unclaimed))
					.returning({ id: this.table.id });
				if (aborted.length !== 1) continue;

				processed += 1;
				this.hooks.onUnknownJob?.(candidate.name);
				continue;
			}

			if (candidate.attempts >= this.maxAttempts) {
				const aborted = await this.db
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
					)
					.returning({ id: this.table.id });
				if (aborted.length === 1) processed += 1;
				continue;
			}

			const claimedAt = Date.now();
			const claimedAttempts = candidate.attempts + 1;
			const claimed = await this.db
				.update(this.table)
				.set({ lockedAt: claimedAt, attempts: claimedAttempts })
				.where(
					and(
						eq(this.table.id, candidate.id),
						isNull(this.table.failedAt),
						eq(this.table.attempts, candidate.attempts),
						unclaimed,
					),
				)
				.returning({ id: this.table.id });
			/**
			 * If another worker already claimed this row, the result is 0 rows (same
			 * technique as `SQLiteModel#updateWhere` — counting rowsAffected from the
			 * `.returning()` row count). In that case, skip this row and move on to the
			 * next candidate.
			 */
			if (claimed.length !== 1) continue;

			processed += 1;
			await this.processClaimedRow(candidate, registered, claimedAt, claimedAttempts);
		}

		return processed;
	}

	/**
	 * Polling loop for long-running processes such as Node. Repeats `runOnce` until
	 * `signal.aborted`. Waits `intervalMs` (default 1000) only when a batch processed
	 * zero rows; otherwise it proceeds straight to the next `runOnce` without waiting.
	 * Transient errors thrown by `runOnce` are reported via `hooks.onWorkerError` and
	 * retried with exponential backoff capped at `maxErrorBackoffMs` (default 30,000ms).
	 *
	 * Not for environments without a long-running loop, such as Cloudflare Workers —
	 * instead, call `runOnce()` directly from a cron via `ScheduledDispatcher`
	 * (`cloudflare/scheduled_dispatcher.ts`).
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
			const renewed = await this.db
				.update(this.table)
				.set({ lockedAt: next })
				.where(
					and(
						eq(this.table.id, candidate.id),
						eq(this.table.lockedAt, current),
						eq(this.table.attempts, claimedAttempts),
					),
				)
				.returning({ id: this.table.id });
			return renewed.length === 1;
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
	 * row was claimed). If the limit (`maxAttempts`) is reached, marks it permanently
	 * failed (`markPermanentFailure`). Otherwise, advances `runAt` to
	 * `backoffSeconds(claimedAttempts)` seconds later and resets `lockedAt` to `null`
	 * (so another worker can re-claim it without waiting for `visibilityTimeoutSeconds`).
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
