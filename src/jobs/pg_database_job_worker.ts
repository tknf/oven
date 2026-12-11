/**
 * Postgres (pg-core) version of the consumer that polls and executes rows enqueued by
 * `PgDatabaseJobQueue` (`pg_database_job_queue.ts`). A parallel dialect implementation
 * of `sqlite_database_job_worker.ts`'s `SQLiteDatabaseJobWorker`, sharing the same
 * contract (claim strategy, at-least-once delivery, handling of unknown job names,
 * retry planning) ported to pg-core (same decision as `sqlite_model.ts`'s parallel
 * dialect implementations).
 *
 * **Claim strategy, delivery guarantee, handling of unknown job names**: identical to
 * `sqlite_database_job_worker.ts`'s module JSDoc by default (the same optimistic
 * algorithm is reused across all three dialects). The opt-in `skipLocked` option
 * claims with `SELECT ... FOR UPDATE SKIP LOCKED` instead (see `runOnce`). rowsAffected is likewise counted from the
 * length of the `.returning({ id })` row array (Postgres supports
 * `UPDATE ... RETURNING`, for the same reason as `PgModel#updateWhere`).
 *
 * `db` (`PgDatabase<TQueryResult, TSchema>`; see `pg_model.ts`'s module JSDoc for why
 * `TQueryResult` is promoted to a class type parameter), `table` (`PgJobRecordTable`;
 * see `pg_database_job_queue.ts`), and `registry` (`JobRegistry`) are all
 * constructor-injected.
 *
 * `DatabaseJobWorkerOptions`/`DatabaseJobWorkerHooks` are dialect-independent types, so
 * they are imported and reused from `sqlite_database_job_worker.ts` (not redefined here).
 */
import type { SQL } from "drizzle-orm";
import { and, asc, eq, isNull, lt, lte, or } from "drizzle-orm";
import type { PgDatabase, PgQueryResultHKT } from "drizzle-orm/pg-core";
import { JobPayloadValidationError } from "./job.js";
import type { PgJobRecordTable } from "./pg_database_job_queue.js";
import type {
	DatabaseJobWorkerHooks,
	DatabaseJobWorkerOptions,
} from "./sqlite_database_job_worker.js";
import type { JobRegistry, RegisteredJob } from "./job_registry.js";
import { resolveLeaseRenewalMs, startLeaseRenewal } from "./lease_renewal.js";

export type { DatabaseJobWorkerHooks, DatabaseJobWorkerOptions };

/** Options for `PgDatabaseJobWorker` and `MySqlDatabaseJobWorker`. */
export type LockingDatabaseJobWorkerOptions = DatabaseJobWorkerOptions & {
	/**
	 * Claim each row in a transaction with `SELECT ... FOR UPDATE SKIP LOCKED`
	 * (PostgreSQL 9.5+, MySQL 8.0+) instead of the default optimistic conditional
	 * `UPDATE`, so many concurrent workers do not compete for the same candidates.
	 * Requires a driver that supports interactive transactions. Default `false`.
	 */
	skipLocked?: boolean;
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

/** A candidate this worker claimed, with what `processClaimedRow` needs. */
type ClaimedRow = {
	candidate: ClaimCandidate;
	registered: RegisteredJob;
	claimedAt: number;
	claimedAttempts: number;
};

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

export class PgDatabaseJobWorker<
	TQueryResult extends PgQueryResultHKT,
	TSchema extends Record<string, unknown> = Record<string, never>,
> {
	private readonly maxAttempts: number;
	private readonly backoffSeconds: (attempt: number) => number;
	private readonly visibilityTimeoutSeconds: number;
	private readonly batchSize: number;
	private readonly leaseRenewalMs: number | undefined;
	private readonly skipLocked: boolean;
	private readonly hooks: DatabaseJobWorkerHooks;

	constructor(
		private readonly db: PgDatabase<TQueryResult, TSchema>,
		private readonly table: PgJobRecordTable,
		private readonly registry: JobRegistry,
		options: LockingDatabaseJobWorkerOptions = {},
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
		this.skipLocked = options.skipLocked ?? false;
		this.hooks = hooks;
	}

	/**
	 * Claims up to `batchSize` runnable rows and processes them. Candidates are claimed
	 * in `priority` ascending order (lower is higher priority), with `runAt` ascending
	 * as the tiebreaker. Returns the number of rows successfully claimed and attempted
	 * (including unknown jobs and errors; skipped rows are not counted).
	 *
	 * With `skipLocked: true`, each claim runs in its own transaction that selects the
	 * next runnable row with `FOR UPDATE SKIP LOCKED`, so concurrent workers take
	 * different rows instead of racing for the same candidates.
	 */
	async runOnce(): Promise<number> {
		const now = Date.now();
		const staleBefore = now - this.visibilityTimeoutSeconds * 1000;
		const unclaimed = or(isNull(this.table.lockedAt), lt(this.table.lockedAt, staleBefore));
		const runnable = and(isNull(this.table.failedAt), lte(this.table.runAt, now), unclaimed);
		const candidates = (executor: PgDatabase<TQueryResult, TSchema>) =>
			executor
				.select({
					id: this.table.id,
					name: this.table.name,
					payload: this.table.payload,
					attempts: this.table.attempts,
				})
				.from(this.table)
				.where(runnable)
				.orderBy(asc(this.table.priority), asc(this.table.runAt));

		let processed = 0;
		if (this.skipLocked) {
			for (let i = 0; i < this.batchSize; i += 1) {
				const settled = await this.db.transaction(async (tx) => {
					const [candidate] = await candidates(tx).limit(1).for("update", { skipLocked: true });
					return candidate === undefined
						? undefined
						: this.settleCandidate(tx, candidate, unclaimed);
				});
				if (settled === undefined) break;
				if (settled === "skipped") continue;
				processed += 1;
				if (settled !== "aborted") {
					await this.processClaimedRow(
						settled.candidate,
						settled.registered,
						settled.claimedAt,
						settled.claimedAttempts,
					);
				}
			}
			return processed;
		}

		for (const candidate of await candidates(this.db).limit(this.batchSize)) {
			const settled = await this.settleCandidate(this.db, candidate, unclaimed);
			if (settled === "skipped") continue;
			processed += 1;
			if (settled !== "aborted") {
				await this.processClaimedRow(
					settled.candidate,
					settled.registered,
					settled.claimedAt,
					settled.claimedAttempts,
				);
			}
		}

		return processed;
	}

	/**
	 * Decides one candidate: dead-letters an unregistered name or an exhausted row
	 * (`"aborted"`), or claims it by setting `lockedAt` and incrementing `attempts`.
	 * Every update is conditional on the row still being unclaimed, so a row another
	 * worker took first yields `"skipped"` (counted from the `.returning()` row count,
	 * the same technique as `PgModel#updateWhere`).
	 */
	private async settleCandidate(
		executor: PgDatabase<TQueryResult, TSchema>,
		candidate: ClaimCandidate,
		unclaimed: SQL | undefined,
	): Promise<"skipped" | "aborted" | ClaimedRow> {
		const releaseUniqueKey = this.table.uniqueKey ? { uniqueKey: null } : {};
		const registered = this.registry.resolve(candidate.name);
		if (!registered) {
			const aborted = await executor
				.update(this.table)
				.set({
					failedAt: Date.now(),
					lastError: `Aborted: unregistered job name "${candidate.name}"`,
					...releaseUniqueKey,
				})
				.where(and(eq(this.table.id, candidate.id), isNull(this.table.failedAt), unclaimed))
				.returning({ id: this.table.id });
			if (aborted.length !== 1) return "skipped";
			this.hooks.onUnknownJob?.(candidate.name);
			return "aborted";
		}

		if (candidate.attempts >= this.maxAttempts) {
			const aborted = await executor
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
			return aborted.length === 1 ? "aborted" : "skipped";
		}

		const claimedAt = Date.now();
		const claimedAttempts = candidate.attempts + 1;
		const claimed = await executor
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
		if (claimed.length !== 1) return "skipped";
		return { candidate, registered, claimedAt, claimedAttempts };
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
