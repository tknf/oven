/**
 * Verifies `MySqlDatabaseJobWorker` (the MySQL variant of the consumer side that
 * backs the queue with the relational database alone; `src/jobs/
 * mysql_database_job_worker.ts`). Checks the same aspects as
 * `test/jobs/sqlite_database_job_worker.test.ts` against an actual MySQL server
 * (Docker) plus the `jobs` table from `test/test_support/fixtures/mysql_schema.ts`
 * and `mysql_migrations`.
 *
 * If the `OVEN_MYSQL_TEST_URL` environment variable is unset, every test in this
 * file is skipped via `describe.skipIf` (the same gate as
 * `test/model/mysql_model.test.ts`).
 *
 * ## Local run instructions
 * ```sh
 * docker run --rm -d --name oven-mysql-test \
 *   -e MYSQL_ROOT_PASSWORD=root -e MYSQL_DATABASE=oven_test \
 *   -p 3306:3306 mysql:8
 * OVEN_MYSQL_TEST_URL="mysql://root:root@127.0.0.1:3306/oven_test" vp test --project node -- test/jobs/mysql_database_job_worker.test.ts
 * docker stop oven-mysql-test
 * ```
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { eq } from "drizzle-orm";
import { bigint, int, longtext, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { randomUUID } from "node:crypto";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { createConnection } from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, onTestFinished, test, vi } from "vite-plus/test";
import { Job, JobPayloadValidationError } from "../../src/jobs/job.js";
import { JobRegistry } from "../../src/jobs/job_registry.js";
import { MySqlDatabaseJobQueue } from "../../src/jobs/mysql_database_job_queue.js";
import { MySqlDatabaseJobWorker } from "../../src/jobs/mysql_database_job_worker.js";
import * as schema from "../test_support/fixtures/mysql_schema.js";

const OVEN_MYSQL_TEST_URL = process.env.OVEN_MYSQL_TEST_URL;
const migrationsFolder = new URL("../test_support/fixtures/mysql_migrations", import.meta.url)
	.pathname;

type GreetJobPayload = { name: string };

/** Override values passed to insertJob. Columns other than the NOT NULL ones (name/payload) have defaults. */
type JobOverrides = Partial<typeof schema.jobs.$inferInsert> &
	Pick<typeof schema.jobs.$inferInsert, "name" | "payload">;

/**
 * Connects, applies migrations, and clears any `jobs` rows left by the previous
 * test before returning. Other tables like `publishers` aren't touched since this
 * file doesn't use them.
 */
const createTestDb = async (url: string) => {
	const connection = await createConnection(url);
	const db = drizzle(connection, { schema, mode: "default" });
	await migrate(db, { migrationsFolder });
	await connection.query("DELETE FROM jobs");
	return { connection, db };
};

describe.skipIf(!OVEN_MYSQL_TEST_URL)("MySqlDatabaseJobWorker", () => {
	let ctx: Awaited<ReturnType<typeof createTestDb>>;

	/** Inserts a single row into the `jobs` table and returns its id. Unspecified columns are filled with initial-state values. */
	const insertJob = async (overrides: JobOverrides): Promise<string> => {
		const id = overrides.id ?? randomUUID();
		const now = Date.now();
		await ctx.db.insert(schema.jobs).values({
			id,
			name: overrides.name,
			uniqueKey: overrides.uniqueKey ?? null,
			payload: overrides.payload,
			runAt: overrides.runAt ?? now,
			priority: overrides.priority ?? 0,
			attempts: overrides.attempts ?? 0,
			lockedAt: overrides.lockedAt ?? null,
			failedAt: overrides.failedAt ?? null,
			lastError: overrides.lastError ?? null,
			createdAt: overrides.createdAt ?? now,
		});
		return id;
	};

	const retrieveJob = async (id: string) => {
		const [row] = await ctx.db.select().from(schema.jobs).where(eq(schema.jobs.id, id));
		return row;
	};

	beforeEach(async () => {
		if (!OVEN_MYSQL_TEST_URL) throw new Error("OVEN_MYSQL_TEST_URL is not set");
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-06T00:00:00.000Z"));
		ctx = await createTestDb(OVEN_MYSQL_TEST_URL);
	});

	afterEach(async () => {
		vi.useRealTimers();
		await ctx.connection.end();
	});

	test("performs a runnable row, and on success deletes the row and returns the count processed", async () => {
		const calls: GreetJobPayload[] = [];
		class GreetJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(payload: GreetJobPayload): Promise<void> {
				calls.push(payload);
			}
		}
		const registry = new JobRegistry();
		registry.register(new GreetJob());
		const id = await insertJob({ name: "greet", payload: JSON.stringify({ name: "Taro" }) });

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry);
		const processed = await worker.runOnce();

		expect(processed).toBe(1);
		expect(calls).toEqual([{ name: "Taro" }]);
		expect(await retrieveJob(id)).toBeUndefined();
	});

	test("a row whose runAt is in the future isn't processed", async () => {
		const registry = new JobRegistry();
		class GreetJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(): Promise<void> {}
		}
		registry.register(new GreetJob());
		const id = await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "Taro" }),
			runAt: Date.now() + 60_000,
		});

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry);
		const processed = await worker.runOnce();

		expect(processed).toBe(0);
		expect(await retrieveJob(id)).toMatchObject({ lockedAt: null });
	});

	test("when perform fails, attempts increases, and if below maxAttempts, runAt advances by the backoff and lockedAt returns to null", async () => {
		const registry = new JobRegistry();
		class FailingJob extends Job<GreetJobPayload> {
			readonly name = "fail";
			async perform(): Promise<void> {
				throw new Error("transient failure");
			}
		}
		registry.register(new FailingJob());
		const onJobError = vi.fn();
		const id = await insertJob({ name: "fail", payload: JSON.stringify({ name: "Taro" }) });

		const worker = new MySqlDatabaseJobWorker(
			ctx.db,
			schema.jobs,
			registry,
			{ maxAttempts: 5, backoffSeconds: (attempt) => attempt * 10 },
			{ onJobError },
		);
		const processed = await worker.runOnce();

		expect(processed).toBe(1);
		expect(onJobError).toHaveBeenCalledWith("fail", expect.any(Error));
		const row = await retrieveJob(id);
		expect(row?.attempts).toBe(1);
		expect(row?.lockedAt).toBeNull();
		expect(row?.failedAt).toBeNull();
		expect(row?.runAt).toBe(Date.now() + 10_000);
	});

	test("upon reaching maxAttempts, failedAt/lastError are set and the row is no longer processed by runOnce", async () => {
		const registry = new JobRegistry();
		class FailingJob extends Job<GreetJobPayload> {
			readonly name = "fail";
			async perform(): Promise<void> {
				throw new Error("permanent failure");
			}
		}
		registry.register(new FailingJob());
		const id = await insertJob({
			name: "fail",
			payload: JSON.stringify({ name: "Taro" }),
			attempts: 2,
		});

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, { maxAttempts: 3 });
		const processed = await worker.runOnce();

		expect(processed).toBe(1);
		const row = await retrieveJob(id);
		expect(row?.attempts).toBe(3);
		expect(row?.failedAt).toBe(Date.now());
		expect(row?.lastError).toBe("Error: permanent failure");

		const second = await worker.runOnce();
		expect(second).toBe(0);
	});

	test("an unregistered job name sets failedAt, fires onUnknownJob, and doesn't retry", async () => {
		const registry = new JobRegistry();
		const onUnknownJob = vi.fn();
		const id = await insertJob({
			name: "not_registered",
			payload: JSON.stringify({}),
		});

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {}, { onUnknownJob });
		const processed = await worker.runOnce();

		expect(processed).toBe(1);
		expect(onUnknownJob).toHaveBeenCalledWith("not_registered");
		const row = await retrieveJob(id);
		expect(row?.failedAt).toBe(Date.now());
		expect(row?.attempts).toBe(0);

		const second = await worker.runOnce();
		expect(second).toBe(0);
	});

	test("a row whose lockedAt is within visibilityTimeout isn't claimed by another worker and isn't processed", async () => {
		const registry = new JobRegistry();
		class GreetJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(): Promise<void> {}
		}
		registry.register(new GreetJob());
		await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "Taro" }),
			lockedAt: Date.now(),
		});

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {
			visibilityTimeoutSeconds: 300,
		});
		const processed = await worker.runOnce();

		expect(processed).toBe(0);
	});

	test("a row whose lockedAt is older than visibilityTimeout is re-claimed and processed", async () => {
		const registry = new JobRegistry();
		const calls: GreetJobPayload[] = [];
		class GreetJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(payload: GreetJobPayload): Promise<void> {
				calls.push(payload);
			}
		}
		registry.register(new GreetJob());
		const id = await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "Taro" }),
			lockedAt: Date.now() - 301_000,
		});

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {
			visibilityTimeoutSeconds: 300,
		});
		const processed = await worker.runOnce();

		expect(processed).toBe(1);
		expect(calls).toEqual([{ name: "Taro" }]);
		expect(await retrieveJob(id)).toBeUndefined();
	});

	test("when there are more rows than batchSize, only batchSize rows are processed, in ascending runAt order", async () => {
		const registry = new JobRegistry();
		const calls: string[] = [];
		class GreetJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(payload: GreetJobPayload): Promise<void> {
				calls.push(payload.name);
			}
		}
		registry.register(new GreetJob());
		/** Sets all three rows' scheduled run time in the past (`runAt <= now`) so they sort ascending by runAt. */
		const now = Date.now();
		await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "first" }),
			runAt: now - 2000,
		});
		await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "second" }),
			runAt: now - 1000,
		});
		await insertJob({ name: "greet", payload: JSON.stringify({ name: "third" }), runAt: now });

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, { batchSize: 2 });
		const processed = await worker.runOnce();

		expect(processed).toBe(2);
		expect(calls).toEqual(["first", "second"]);
	});

	test("a row with a lower priority is claimed first even if its runAt is later", async () => {
		const registry = new JobRegistry();
		const calls: string[] = [];
		class GreetJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(payload: GreetJobPayload): Promise<void> {
				calls.push(payload.name);
			}
		}
		registry.register(new GreetJob());
		const now = Date.now();
		await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "low priority" }),
			runAt: now - 2000,
			priority: 0,
		});
		await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "high priority" }),
			runAt: now - 1000,
			priority: -1,
		});

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry);
		const processed = await worker.runOnce();

		expect(processed).toBe(2);
		expect(calls).toEqual(["high priority", "low priority"]);
	});

	test("run stops when the AbortSignal is aborted", async () => {
		// Only this test reverts to real timers, to verify the setTimeout-based polling wait in real time.
		vi.useRealTimers();

		const registry = new JobRegistry();
		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry);
		const controller = new AbortController();
		setTimeout(() => controller.abort(), 20);

		await expect(worker.run({ signal: controller.signal, intervalMs: 5 })).resolves.toBeUndefined();
	});

	test("run catches transient runOnce errors, notifies onWorkerError, backs off, and recovers", async () => {
		const registry = new JobRegistry();
		const calls: GreetJobPayload[] = [];
		class GreetJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(payload: GreetJobPayload): Promise<void> {
				calls.push(payload);
			}
		}
		registry.register(new GreetJob());
		await insertJob({ name: "greet", payload: JSON.stringify({ name: "recovered" }) });

		const onWorkerError = vi.fn();
		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {}, { onWorkerError });
		const originalRunOnce = worker.runOnce.bind(worker);
		let attempt = 0;
		vi.spyOn(worker, "runOnce").mockImplementation(async () => {
			attempt += 1;
			if (attempt <= 2) throw new Error("transient db failure");
			return originalRunOnce();
		});

		const controller = new AbortController();
		const runPromise = worker.run({
			signal: controller.signal,
			intervalMs: 100,
			maxErrorBackoffMs: 500,
		});

		await vi.advanceTimersByTimeAsync(0);
		expect(attempt).toBe(1);
		expect(onWorkerError).toHaveBeenCalledTimes(1);

		await vi.advanceTimersByTimeAsync(99);
		expect(attempt).toBe(1);

		await vi.advanceTimersByTimeAsync(1);
		expect(attempt).toBe(2);
		expect(onWorkerError).toHaveBeenCalledTimes(2);

		await vi.advanceTimersByTimeAsync(199);
		expect(attempt).toBe(2);

		await vi.advanceTimersByTimeAsync(1);
		await vi.waitFor(() => expect(calls).toEqual([{ name: "recovered" }]));

		controller.abort();
		await vi.advanceTimersByTimeAsync(0);
		await runPromise;
	});

	test("attempts increments at claim time and rows already at maxAttempts abort without calling perform", async () => {
		const registry = new JobRegistry();
		let normalId = "";
		let observedAttemptsDuringPerform: number | undefined;
		const calls: GreetJobPayload[] = [];
		class GreetJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(payload: GreetJobPayload): Promise<void> {
				calls.push(payload);
				const current = await retrieveJob(normalId);
				observedAttemptsDuringPerform = current?.attempts;
			}
		}
		registry.register(new GreetJob());

		normalId = await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "normal" }),
			attempts: 0,
		});
		const poisonId = await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "poison" }),
			attempts: 3,
			lockedAt: Date.now() - 301_000,
		});

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {
			maxAttempts: 3,
			visibilityTimeoutSeconds: 300,
			batchSize: 10,
		});
		const processed = await worker.runOnce();

		expect(processed).toBe(2);
		expect(observedAttemptsDuringPerform).toBe(1);
		expect(calls).toEqual([{ name: "normal" }]);

		const poisonRow = await retrieveJob(poisonId);
		expect(poisonRow?.failedAt).not.toBeNull();
		expect(poisonRow?.lockedAt).toBeNull();
		expect(poisonRow?.attempts).toBe(3);
		expect(poisonRow?.lastError).toContain("exceeded maxAttempts");
		expect(await worker.runOnce()).toBe(0);
	});

	test("fences completion delete and failure update against re-claimed leases", async () => {
		const registry = new JobRegistry();
		let shouldThrow = false;
		let successId = "";
		let failureId = "";
		class FencedJob extends Job<GreetJobPayload> {
			readonly name = "greet";
			async perform(payload: GreetJobPayload): Promise<void> {
				const targetId = payload.name === "success" ? successId : failureId;
				await ctx.db
					.update(schema.jobs)
					.set({ lockedAt: Date.now() + 500_000, attempts: 2 })
					.where(eq(schema.jobs.id, targetId));
				if (shouldThrow) throw new Error("slow failure");
			}
		}
		registry.register(new FencedJob());

		successId = await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "success" }),
		});
		const onJobError = vi.fn();
		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {}, { onJobError });

		expect(await worker.runOnce()).toBe(1);
		const afterSuccess = await retrieveJob(successId);
		expect(afterSuccess?.attempts).toBe(2);
		expect(afterSuccess?.failedAt).toBeNull();

		await ctx.db.delete(schema.jobs).where(eq(schema.jobs.id, successId));

		shouldThrow = true;
		failureId = await insertJob({
			name: "greet",
			payload: JSON.stringify({ name: "failure" }),
		});
		expect(await worker.runOnce()).toBe(1);
		expect(onJobError).toHaveBeenCalledTimes(1);

		const afterFailure = await retrieveJob(failureId);
		expect(afterFailure?.attempts).toBe(2);
		expect(afterFailure?.lockedAt).not.toBeNull();
		expect(afterFailure?.failedAt).toBeNull();
	});

	test("when a persisted payload fails Job#schema, worker fires onJobError with JobPayloadValidationError, sets failedAt without retrying, and clears uniqueKey", async () => {
		const validatedSchema: StandardSchemaV1<unknown, GreetJobPayload> = {
			"~standard": {
				version: 1,
				vendor: "oven-test",
				validate: (value) => {
					if (
						typeof value === "object" &&
						value !== null &&
						"name" in value &&
						typeof value.name === "string" &&
						value.name.trim().length > 0
					) {
						return { value: { name: value.name.trim() } };
					}
					return { issues: [{ message: "name must be non-empty", path: ["name"] }] };
				},
			},
		};
		const calls: GreetJobPayload[] = [];
		class ValidatedGreetJob extends Job<GreetJobPayload> {
			readonly name = "validated-greet";
			readonly schema = validatedSchema;

			async perform(payload: GreetJobPayload): Promise<void> {
				calls.push(payload);
			}
		}

		const job = new ValidatedGreetJob();
		const registry = new JobRegistry();
		registry.register(job);
		const onJobError = vi.fn();

		const badId = await insertJob({
			name: "validated-greet",
			uniqueKey: "schema-key",
			payload: JSON.stringify({ name: "   " }),
		});

		const worker = new MySqlDatabaseJobWorker(
			ctx.db,
			schema.jobs,
			registry,
			{ maxAttempts: 5 },
			{ onJobError },
		);
		expect(await worker.runOnce()).toBe(1);

		expect(calls).toEqual([]);
		expect(onJobError).toHaveBeenCalledTimes(1);
		expect(onJobError.mock.calls[0]?.[0]).toBe("validated-greet");
		expect(onJobError.mock.calls[0]?.[1]).toBeInstanceOf(JobPayloadValidationError);

		const failedRow = await retrieveJob(badId);
		expect(failedRow?.attempts).toBe(1);
		expect(failedRow?.failedAt).toBe(Date.now());
		expect(failedRow?.uniqueKey).toBeNull();

		expect(await worker.runOnce()).toBe(0);

		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs);
		await queue.enqueue(job, { name: "Taro" }, { uniqueKey: "schema-key" });
		expect(await worker.runOnce()).toBe(1);
		expect(calls).toEqual([{ name: "Taro" }]);
	});

	test("permanently failing a job at maxAttempts clears uniqueKey so the key can be re-enqueued", async () => {
		class FailingJob extends Job<GreetJobPayload> {
			readonly name = "fail";

			async perform(): Promise<void> {
				throw new Error("permanent failure");
			}
		}

		const job = new FailingJob();
		const registry = new JobRegistry();
		registry.register(job);

		const id = await insertJob({
			name: "fail",
			uniqueKey: "fail-key",
			payload: JSON.stringify({ name: "Taro" }),
			attempts: 1,
		});

		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {
			maxAttempts: 2,
		});
		expect(await worker.runOnce()).toBe(1);

		const failedRow = await retrieveJob(id);
		expect(failedRow?.attempts).toBe(2);
		expect(failedRow?.failedAt).toBe(Date.now());
		expect(failedRow?.uniqueKey).toBeNull();

		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs);
		await queue.enqueue(job, { name: "Retried" }, { uniqueKey: "fail-key" });
		const rows = await ctx.db
			.select()
			.from(schema.jobs)
			.where(eq(schema.jobs.uniqueKey, "fail-key"));
		expect(rows).toHaveLength(1);
		expect(rows[0]?.payload).toBe(JSON.stringify({ name: "Retried" }));
	});

	test("parent job throwing JobPayloadValidationError when enqueuing a child job retries rather than dead-lettering", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs);
		class ChildJob extends Job<GreetJobPayload> {
			readonly name = "child";
			readonly schema: StandardSchemaV1<unknown, GreetJobPayload> = {
				"~standard": {
					version: 1,
					vendor: "oven-test",
					validate: (value) =>
						typeof value === "object" &&
						value !== null &&
						"name" in value &&
						typeof value.name === "string" &&
						value.name.length > 0
							? { value: { name: value.name } }
							: { issues: [{ message: "empty", path: ["name"] }] },
				},
			};
			readonly calls: GreetJobPayload[] = [];
			async perform(payload: GreetJobPayload): Promise<void> {
				this.calls.push(payload);
			}
		}

		const childJob = new ChildJob();
		let childReady = false;
		class ParentJob extends Job<GreetJobPayload> {
			readonly name = "parent";
			async perform(payload: GreetJobPayload): Promise<void> {
				await queue.enqueue(childJob, { name: childReady ? payload.name : "" });
			}
		}

		const registry = new JobRegistry();
		const parentJob = new ParentJob();
		registry.register(parentJob);
		registry.register(childJob);

		await queue.enqueue(parentJob, { name: "Taro" }, { uniqueKey: "parent-1" });
		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {
			maxAttempts: 3,
			backoffSeconds: () => 10,
		});

		expect(await worker.runOnce()).toBe(1);
		const [pendingRetry] = await ctx.db
			.select()
			.from(schema.jobs)
			.where(eq(schema.jobs.name, "parent"));
		expect(pendingRetry?.attempts).toBe(1);
		expect(pendingRetry?.failedAt).toBeNull();
		expect(pendingRetry?.lockedAt).toBeNull();
		expect(pendingRetry?.uniqueKey).toBe("parent-1");

		childReady = true;
		vi.advanceTimersByTime(10_000);
		expect(await worker.runOnce()).toBe(1);
		expect(await worker.runOnce()).toBe(1);
		expect(childJob.calls).toEqual([{ name: "Taro" }]);
		expect(await ctx.db.select().from(schema.jobs)).toEqual([]);
	});

	test("uniqueKey deduplicates while in-flight and during retry backoff, and clears on completion, poison abort, and unknown job abort", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs);
		let shouldFail = true;
		const calls: GreetJobPayload[] = [];
		class LifecycleJob extends Job<GreetJobPayload> {
			readonly name = "lifecycle";
			async perform(payload: GreetJobPayload): Promise<void> {
				if (payload.name === "in-flight") {
					await queue.enqueue(this, { name: "dup-during-flight" }, { uniqueKey: "k-life" });
				}
				calls.push(payload);
				if (shouldFail) throw new Error("transient");
			}
		}

		const job = new LifecycleJob();
		const registry = new JobRegistry();
		registry.register(job);
		const worker = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, {
			maxAttempts: 3,
			backoffSeconds: () => 5,
		});

		await queue.enqueue(job, { name: "in-flight" }, { uniqueKey: "k-life" });
		expect(await worker.runOnce()).toBe(1);
		await queue.enqueue(job, { name: "dup-during-backoff" }, { uniqueKey: "k-life" });
		let rows = await ctx.db.select().from(schema.jobs);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.payload).toBe(JSON.stringify({ name: "in-flight" }));

		shouldFail = false;
		vi.advanceTimersByTime(5_000);
		expect(await worker.runOnce()).toBe(1);
		expect(calls).toEqual([{ name: "in-flight" }, { name: "in-flight" }]);
		await queue.enqueue(job, { name: "after-complete" }, { uniqueKey: "k-life" });
		rows = await ctx.db.select().from(schema.jobs);
		expect(rows).toHaveLength(1);
		expect(rows[0]?.payload).toBe(JSON.stringify({ name: "after-complete" }));

		const unknownId = await insertJob({
			name: "removed-job",
			uniqueKey: "k-abort",
			payload: JSON.stringify({}),
		});
		expect(await worker.runOnce()).toBe(2);
		expect((await retrieveJob(unknownId))?.uniqueKey).toBeNull();

		const poisonId = await insertJob({
			name: "lifecycle",
			uniqueKey: "k-poison",
			payload: JSON.stringify({ name: "poison" }),
			attempts: 3,
		});
		expect(await worker.runOnce()).toBe(1);
		expect((await retrieveJob(poisonId))?.uniqueKey).toBeNull();
	});

	test("supports async Job#schema validation and legacy tables without uniqueKey column end-to-end", async () => {
		const legacyJobs = mysqlTable("legacy_jobs", {
			id: varchar("id", { length: 255 }).primaryKey(),
			name: varchar("name", { length: 255 }).notNull(),
			payload: longtext("payload").notNull(),
			runAt: bigint("run_at", { mode: "number" }).notNull(),
			priority: int("priority").notNull(),
			attempts: int("attempts").notNull(),
			lockedAt: bigint("locked_at", { mode: "number" }),
			failedAt: bigint("failed_at", { mode: "number" }),
			lastError: longtext("last_error"),
			createdAt: bigint("created_at", { mode: "number" }).notNull(),
		});
		await ctx.connection.query("DROP TABLE IF EXISTS legacy_jobs");
		await ctx.connection.query(
			"CREATE TABLE legacy_jobs (id varchar(255) PRIMARY KEY NOT NULL, name varchar(255) NOT NULL, payload longtext NOT NULL, run_at bigint NOT NULL, priority int NOT NULL, attempts int NOT NULL, locked_at bigint, failed_at bigint, last_error longtext, created_at bigint NOT NULL)",
		);

		try {
			const calls: GreetJobPayload[] = [];
			class AsyncJob extends Job<GreetJobPayload> {
				readonly name = "async-greet";
				readonly schema: StandardSchemaV1<unknown, GreetJobPayload> = {
					"~standard": {
						version: 1,
						vendor: "oven-test",
						validate: async (value) => {
							await Promise.resolve();
							if (
								typeof value === "object" &&
								value !== null &&
								"name" in value &&
								typeof value.name === "string" &&
								value.name.trim().length > 0
							) {
								return { value: { name: value.name.trim().toUpperCase() } };
							}
							return { issues: [{ message: "empty", path: ["name"] }] };
						},
					},
				};
				async perform(payload: GreetJobPayload): Promise<void> {
					calls.push(payload);
					if (payload.name === "FAIL") throw new Error("perm");
				}
			}

			const job = new AsyncJob();
			const registry = new JobRegistry();
			registry.register(job);
			const queue = new MySqlDatabaseJobQueue(ctx.db, legacyJobs);
			const worker = new MySqlDatabaseJobWorker(ctx.db, legacyJobs, registry, {
				maxAttempts: 1,
			});

			await queue.enqueue(job, { name: "  alice  " }, { priority: 5 });
			await queue.enqueue(job, { name: "  fail  " }, { priority: 10 });
			await ctx.db.insert(legacyJobs).values({
				id: "unknown-legacy",
				name: "missing",
				payload: "{}",
				runAt: Date.now(),
				priority: 0,
				attempts: 0,
				lockedAt: null,
				failedAt: null,
				lastError: null,
				createdAt: Date.now(),
			});

			expect(await worker.runOnce()).toBe(3);
			expect(calls).toEqual([{ name: "ALICE" }, { name: "FAIL" }]);
			const remaining = await ctx.db.select().from(legacyJobs);
			expect(remaining).toHaveLength(2);
			expect(remaining.every((r) => r.failedAt !== null)).toBe(true);
		} finally {
			await ctx.connection.query("DROP TABLE IF EXISTS legacy_jobs");
		}
	});

	describe("lease renewal", () => {
		/** Waits (on real timers) until `condition` holds. */
		const until = (condition: () => Promise<boolean>): Promise<void> =>
			vi.waitFor(async () => {
				if (!(await condition())) throw new Error("condition was not met");
			});

		const buildSlowJob = () => {
			const releases: Array<() => void> = [];
			let runs = 0;
			class SlowJob extends Job<GreetJobPayload> {
				readonly name = "slow";
				async perform(): Promise<void> {
					runs += 1;
					await new Promise<void>((resolve) => releases.push(resolve));
				}
			}
			const registry = new JobRegistry();
			registry.register(new SlowJob());
			return { registry, releases, runs: () => runs };
		};

		test("renews the claim while perform runs, so another worker does not re-claim it", async () => {
			const { registry, releases, runs } = buildSlowJob();
			const id = await insertJob({ name: "slow", payload: JSON.stringify({ name: "Taro" }) });
			const options = { visibilityTimeoutSeconds: 30 };
			const first = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, options).runOnce();
			await until(async () => releases.length === 1);

			for (let step = 0; step < 4; step += 1) {
				const before = (await retrieveJob(id))?.lockedAt ?? 0;
				await vi.advanceTimersByTimeAsync(10_000);
				await until(async () => ((await retrieveJob(id))?.lockedAt ?? 0) > before);
			}
			const other = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, options);
			expect(await other.runOnce()).toBe(0);

			releases[0]?.();
			expect(await first).toBe(1);
			expect(await retrieveJob(id)).toBeUndefined();
			expect(runs()).toBe(1);
		});

		test("leaseRenewalSeconds: false lets another worker re-claim a job past the timeout", async () => {
			const { registry, releases, runs } = buildSlowJob();
			await insertJob({ name: "slow", payload: JSON.stringify({ name: "Taro" }) });
			const options = { visibilityTimeoutSeconds: 30, leaseRenewalSeconds: false } as const;
			const first = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, options).runOnce();
			await until(async () => releases.length === 1);

			await vi.advanceTimersByTimeAsync(31_000);
			const second = new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, options).runOnce();
			await until(async () => releases.length === 2);

			expect(runs()).toBe(2);
			for (const release of releases) release();
			await Promise.all([first, second]);
		});

		test("rejects a non-positive leaseRenewalSeconds", () => {
			expect(
				() =>
					new MySqlDatabaseJobWorker(ctx.db, schema.jobs, new JobRegistry(), {
						leaseRenewalSeconds: 0,
					}),
			).toThrow("leaseRenewalSeconds must be a positive number or false");
		});
	});

	describe("skipLocked", () => {
		const buildRegistry = (calls: string[]) => {
			class GreetJob extends Job<GreetJobPayload> {
				readonly name = "greet";
				async perform(payload: GreetJobPayload): Promise<void> {
					calls.push(payload.name);
				}
			}
			const registry = new JobRegistry();
			registry.register(new GreetJob());
			return registry;
		};

		test("claims rows in priority order, dead-letters unknown names, and stops when none remain", async () => {
			const calls: string[] = [];
			const registry = buildRegistry(calls);
			await insertJob({ name: "greet", payload: JSON.stringify({ name: "second" }), priority: 5 });
			await insertJob({ name: "greet", payload: JSON.stringify({ name: "first" }), priority: 0 });
			const unknown = await insertJob({ name: "missing", payload: "{}", priority: 10 });
			const onUnknownJob = vi.fn();

			const worker = new MySqlDatabaseJobWorker(
				ctx.db,
				schema.jobs,
				registry,
				{ skipLocked: true },
				{ onUnknownJob },
			);

			expect(await worker.runOnce()).toBe(3);
			expect(calls).toEqual(["first", "second"]);
			expect(onUnknownJob).toHaveBeenCalledWith("missing");
			expect(await retrieveJob(unknown)).toMatchObject({ failedAt: expect.any(Number) });
			expect(await worker.runOnce()).toBe(0);
		});

		test("concurrent workers on separate connections never run the same row twice", async () => {
			if (!OVEN_MYSQL_TEST_URL) throw new Error("OVEN_MYSQL_TEST_URL is not set");
			const otherConnection = await createConnection(OVEN_MYSQL_TEST_URL);
			onTestFinished(() => otherConnection.end());
			const otherDb = drizzle(otherConnection, { schema, mode: "default" });
			const calls: string[] = [];
			const registry = buildRegistry(calls);
			for (let i = 0; i < 6; i += 1) {
				await insertJob({ name: "greet", payload: JSON.stringify({ name: `job-${i}` }) });
			}
			const options = { skipLocked: true, batchSize: 4 };

			const counts = await Promise.all([
				new MySqlDatabaseJobWorker(ctx.db, schema.jobs, registry, options).runOnce(),
				new MySqlDatabaseJobWorker(otherDb, schema.jobs, registry, options).runOnce(),
			]);

			expect(counts[0] + counts[1]).toBe(6);
			expect([...calls].sort()).toEqual(["job-0", "job-1", "job-2", "job-3", "job-4", "job-5"]);
		});
	});
});
