/**
 * Verifies `MySqlDatabaseJobQueue` (the MySQL variant of the producer side that
 * backs the queue with the relational database alone; `src/jobs/
 * mysql_database_job_queue.ts`). The same aspects as
 * `test/jobs/sqlite_database_job_queue.test.ts` are checked against an actual
 * MySQL server (Docker) plus the `jobs` table from
 * `test/test_support/fixtures/mysql_schema.ts` and `mysql_migrations` (migration
 * application, the MySQL counterpart of the technique used in
 * `test/test_support/pg_db.test.ts`).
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
 * OVEN_MYSQL_TEST_URL="mysql://root:root@127.0.0.1:3306/oven_test" vp test --project node -- test/jobs/mysql_database_job_queue.test.ts
 * docker stop oven-mysql-test
 * ```
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { eq } from "drizzle-orm";
import { bigint, int, longtext, mysqlTable, varchar } from "drizzle-orm/mysql-core";
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { createConnection } from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { IdGenerator } from "../../src/support/id_generator.js";
import { Job, JobPayloadValidationError } from "../../src/jobs/job.js";
import { MySqlDatabaseJobQueue } from "../../src/jobs/mysql_database_job_queue.js";
import * as schema from "../test_support/fixtures/mysql_schema.js";

const OVEN_MYSQL_TEST_URL = process.env.OVEN_MYSQL_TEST_URL;
const migrationsFolder = new URL("../test_support/fixtures/mysql_migrations", import.meta.url)
	.pathname;

type GreetJobPayload = { name: string };

/** A minimal job for tests. `MySqlDatabaseJobQueue` never calls `perform`, so it can be empty. */
class GreetJob extends Job<GreetJobPayload> {
	readonly name = "greet";
	async perform(): Promise<void> {}
}

/** A deterministic id-generation stub for tests (same technique as `test/model/mysql_model.test.ts`). */
class StubIdGenerator extends IdGenerator {
	private counter = 0;

	generate(): string {
		this.counter += 1;
		return `job-${String(this.counter).padStart(4, "0")}`;
	}
}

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
	await connection.query("DELETE FROM publishers");
	return { connection, db };
};

describe.skipIf(!OVEN_MYSQL_TEST_URL)("MySqlDatabaseJobQueue", () => {
	let ctx: Awaited<ReturnType<typeof createTestDb>>;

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

	test("enqueue inserts a single row, filling id/priority/attempts/lockedAt/failedAt with initial values", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});

		await queue.enqueue(new GreetJob(), { name: "Taro" });

		const rows = await ctx.db.select().from(schema.jobs);
		expect(rows).toEqual([
			{
				id: "job-0001",
				name: "greet",
				uniqueKey: null,
				payload: JSON.stringify({ name: "Taro" }),
				runAt: Date.now(),
				priority: 0,
				attempts: 0,
				lockedAt: null,
				failedAt: null,
				lastError: null,
				createdAt: Date.now(),
			},
		]);
	});

	test("specifying priority inserts that value", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});

		await queue.enqueue(new GreetJob(), { name: "Taro" }, { priority: -1 });

		const [row] = await ctx.db.select().from(schema.jobs);
		expect(row?.priority).toBe(-1);
	});

	test("specifying delaySeconds pushes runAt into the future by that many seconds", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});

		await queue.enqueue(new GreetJob(), { name: "Taro" }, { delaySeconds: 60 });

		const [row] = await ctx.db.select().from(schema.jobs);
		expect(row?.runAt).toBe(Date.now() + 60_000);
	});

	test("payload is inserted as a JSON.stringify'd string", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});

		await queue.enqueue(new GreetJob(), { name: "Hanako" });

		const [row] = await ctx.db.select().from(schema.jobs);
		expect(row?.payload).toBe('{"name":"Hanako"}');
	});

	test("specifying an invalid delaySeconds throws without inserting", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});

		await expect(
			queue.enqueue(new GreetJob(), { name: "Taro" }, { delaySeconds: -1 }),
		).rejects.toThrow(/delaySeconds/);

		const rows = await ctx.db.select().from(schema.jobs);
		expect(rows).toEqual([]);
	});

	test("when idGenerator is omitted, id is a numeric string assigned by SnowflakeIdGenerator", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs);

		await queue.enqueue(new GreetJob(), { name: "Taro" });

		const [row] = await ctx.db.select().from(schema.jobs);
		expect(row?.id).toMatch(/^\d+$/);
	});

	test("with(tx) commits domain writes and enqueued jobs atomically and rolls both back on failure", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});
		const now = Date.now();

		await expect(
			ctx.db.transaction(async (tx) => {
				await tx.insert(schema.publishers).values({
					id: "pub-rollback",
					name: "Rollback Publisher",
					contactEmail: "rollback@example.com",
					status: "active",
					createdAt: now,
					updatedAt: now,
				});
				await queue.with(tx).enqueue(new GreetJob(), { name: "RolledBack" });
				throw new Error("boom");
			}),
		).rejects.toThrow("boom");

		expect(await ctx.db.select().from(schema.publishers)).toEqual([]);
		expect(await ctx.db.select().from(schema.jobs)).toEqual([]);

		await ctx.db.transaction(async (tx) => {
			await tx.insert(schema.publishers).values({
				id: "pub-commit",
				name: "Committed Publisher",
				contactEmail: "commit@example.com",
				status: "active",
				createdAt: now,
				updatedAt: now,
			});
			await queue.with(tx).enqueue(new GreetJob(), { name: "Committed" });
		});

		const publishers = await ctx.db.select().from(schema.publishers);
		const jobs = await ctx.db.select().from(schema.jobs);
		expect(publishers).toHaveLength(1);
		expect(publishers[0]?.id).toBe("pub-commit");
		expect(jobs).toHaveLength(1);
		expect(jobs[0]?.id).toBe("job-0002");
		expect(jobs[0]?.payload).toBe(JSON.stringify({ name: "Committed" }));
	});

	test("with(tx) releases uniqueKey on rollback and distinct jobs may share a uniqueKey", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});
		class OtherJob extends Job<GreetJobPayload> {
			readonly name = "other-greet";
			async perform(): Promise<void> {}
		}

		await expect(
			ctx.db.transaction(async (tx) => {
				await queue.with(tx).enqueue(new GreetJob(), { name: "RolledBack" }, { uniqueKey: "k-1" });
				throw new Error("rollback");
			}),
		).rejects.toThrow("rollback");

		await queue.enqueue(new GreetJob(), { name: "CommittedGreet" }, { uniqueKey: "k-1" });
		await queue.enqueue(new OtherJob(), { name: "CommittedOther" }, { uniqueKey: "k-1" });

		const rows = await ctx.db.select().from(schema.jobs);
		expect(rows).toHaveLength(2);
		expect(rows.map((r) => [r.name, r.uniqueKey])).toEqual([
			["greet", "k-1"],
			["other-greet", "k-1"],
		]);
	});

	test("uniqueKey deduplicates pending jobs while preserving the first row and allowing NULL or post-delete re-enqueue", async () => {
		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});
		const job = new GreetJob();
		const firstRunAt = Date.now();

		await queue.enqueue(
			job,
			{ name: "First" },
			{ uniqueKey: "sync-1", priority: 10, delaySeconds: 0 },
		);
		await queue.enqueue(
			job,
			{ name: "Duplicate" },
			{ uniqueKey: "sync-1", priority: 99, delaySeconds: 60 },
		);
		await queue.enqueue(job, { name: "Unkeyed-1" });
		await queue.enqueue(job, { name: "Unkeyed-2" });

		const rows = await ctx.db.select().from(schema.jobs);
		expect(rows).toHaveLength(3);
		const keyedRow = rows.find((row) => row.uniqueKey === "sync-1");
		expect(keyedRow?.id).toBe("job-0001");
		expect(keyedRow?.payload).toBe(JSON.stringify({ name: "First" }));
		expect(keyedRow?.priority).toBe(10);
		expect(keyedRow?.runAt).toBe(firstRunAt);

		await ctx.db.delete(schema.jobs).where(eq(schema.jobs.id, "job-0001"));
		await queue.enqueue(job, { name: "Re-enqueued" }, { uniqueKey: "sync-1" });

		const afterReenqueue = await ctx.db
			.select()
			.from(schema.jobs)
			.where(eq(schema.jobs.uniqueKey, "sync-1"));
		expect(afterReenqueue).toHaveLength(1);
		expect(afterReenqueue[0]?.payload).toBe(JSON.stringify({ name: "Re-enqueued" }));
	});

	test("uniqueKey throws when the jobs table does not define a uniqueKey column", async () => {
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
		const queue = new MySqlDatabaseJobQueue(ctx.db, legacyJobs);

		await expect(
			queue.enqueue(new GreetJob(), { name: "Taro" }, { uniqueKey: "k1" }),
		).rejects.toThrow(/uniqueKey/);
	});

	test("Job#schema validates and normalizes payloads before insert and rejects invalid payloads without inserting", async () => {
		const trimmedSchema: StandardSchemaV1<unknown, GreetJobPayload> = {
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

		class ValidatedGreetJob extends Job<GreetJobPayload> {
			readonly name = "validated-greet";
			readonly schema = trimmedSchema;

			async perform(): Promise<void> {}
		}

		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});
		const job = new ValidatedGreetJob();

		await expect(queue.enqueue(job, { name: "   " })).rejects.toBeInstanceOf(
			JobPayloadValidationError,
		);
		expect(await ctx.db.select().from(schema.jobs)).toEqual([]);

		await queue.enqueue(job, { name: "  Hanako  " });
		const [row] = await ctx.db.select().from(schema.jobs);
		expect(row?.payload).toBe(JSON.stringify({ name: "Hanako" }));
	});

	test("supports async Job#schema validation before insert", async () => {
		class AsyncValidatedJob extends Job<GreetJobPayload> {
			readonly name = "async-validated-greet";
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
						return { issues: [{ message: "invalid name", path: ["name"] }] };
					},
				},
			};

			async perform(): Promise<void> {}
		}

		const queue = new MySqlDatabaseJobQueue(ctx.db, schema.jobs, {
			idGenerator: new StubIdGenerator(),
		});
		await queue.enqueue(new AsyncValidatedJob(), { name: "  taro  " });
		const [row] = await ctx.db.select().from(schema.jobs);
		expect(row?.payload).toBe(JSON.stringify({ name: "TARO" }));
	});
});
