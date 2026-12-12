# Jobs

## What / Why

`@tknf/oven/jobs` models one job as one class: subclass `Job<TPayload>`,
give it a unique `name`, implement `perform(payload)`, and optionally attach a
`StandardSchemaV1` validator (`readonly schema = ...`) to validate and
normalize payloads at runtime. Keep `TPayload` JSON-serializable (no functions,
`Date`, `Map`/`Set`, circular references): the DB-backed queues `JSON.stringify`
it at enqueue and `JSON.parse` it in the worker, while `InlineJobQueue` passes
it through unchanged, so a non-JSON payload can work in development and break in
production.

Three pieces stay deliberately separate:

- **`Job`** — the unit of work (`name` + `perform`).
- **`JobRegistry`** — a name-to-job lookup table. Both the enqueue side
  (`InlineJobQueue`) and every consumer (`QueueConsumer`,
  `{Pg,SQLite,MySql}DatabaseJobWorker`) resolve jobs through the same
  registry, so a missing `register` call surfaces the same way everywhere.
- **`JobQueue`** — the enqueue side. `enqueue<TPayload>(job, payload,
  options?)` is generic so the compiler enforces that `job` and `payload`
  agree at the call site. Adapters: `InlineJobQueue` (dev/test — runs
  immediately, no transport), and two adapters that carry jobs over a real
  transport: `CloudflareJobQueue` (forwards to a Cloudflare Queues binding;
  paired with `QueueConsumer` on the consumer side, both under
  `@tknf/oven/cloudflare`) and `{Pg,SQLite,MySql}DatabaseJobQueue` (uses your
  existing relational database as the queue; paired with the matching
  `*DatabaseJobWorker`).

`Schedule` is a separate, minimal cron-to-handler table (its own zero-dependency
matcher) for periodically calling `run: () => queue.enqueue(job, payload)` —
it doesn't run jobs itself, it just decides when to enqueue them.

```mermaid
flowchart LR
    App["Your app code"] -->|enqueue| JobQueue
    JobQueue --> InlineJobQueue
    JobQueue -.cloudflare subpath.-> CloudflareJobQueue
    JobQueue --> DatabaseJobQueue["{Pg,SQLite,MySql}DatabaseJobQueue"]
    InlineJobQueue --> JobRegistry
    CloudflareJobQueue --> Queue["Cloudflare Queue"] --> QueueConsumer --> JobRegistry
    DatabaseJobQueue --> Table[("jobs table")] --> DatabaseJobWorker["{Pg,SQLite,MySql}DatabaseJobWorker"] --> JobRegistry
    JobRegistry --> Job["Job#perform"]
    Schedule -->|"run() enqueues"| JobQueue
```

## Minimal example

```ts check
// src/domains/greetings/jobs.ts
import { Job } from "@tknf/oven/jobs";

type GreetPayload = { name: string };

export class GreetJob extends Job<GreetPayload> {
  readonly name = "greet";

  async perform(payload: GreetPayload): Promise<void> {
    console.log(`Hello, ${payload.name}!`);
  }
}
```

```ts
// src/lib/jobs.ts
import { InlineJobQueue, JobRegistry } from "@tknf/oven/jobs";
import { GreetJob } from "../domains/greetings/jobs.js";

export const jobRegistry = new JobRegistry();
export const greetJob = new GreetJob();
jobRegistry.register(greetJob);

// Development/test: runs perform() immediately, still through the registry
// (so a forgotten `register` call fails the same way it would in production).
export const jobQueue = new InlineJobQueue(jobRegistry);
```

```ts
// src/domains/greetings/routes.ts
import { Hono } from "hono";
import { jobQueue, greetJob } from "../../lib/jobs.js";

export const greetingsRoutes = new Hono().post("/", async (c) => {
  const { name } = await c.req.json<{ name: string }>();
  await jobQueue.enqueue(greetJob, { name });
  return c.body(null, 202);
});
```

## Common tasks

**Defining a job:** subclass `Job<TPayload>`, give it a unique `name`, and
throw from `perform` on failure — the consumer-side dispatcher (whichever
adapter you use) routes a thrown error to its retry path.

**Registering and enqueuing:**

```ts
const registry = new JobRegistry();
registry.register(new GreetJob());

await jobQueue.enqueue(new GreetJob(), { name: "Alice" }, { delaySeconds: 60, priority: -1 });
```

`options.delaySeconds` must be a non-negative integer; `options.priority`
must be an integer (lower runs first). Both are validated by every adapter
before anything is sent — an invalid value throws instead of being
silently rounded or ignored.

**Running jobs immediately in dev/tests with `InlineJobQueue`:**

```ts
import { InlineJobQueue, JobRegistry } from "@tknf/oven/jobs";

const registry = new JobRegistry();
registry.register(new GreetJob());

const queue = new InlineJobQueue(registry);
await queue.enqueue(new GreetJob(), { name: "Alice" }); // perform() has already run by the time this resolves
```

**Running a DB-backed queue with its worker** (SQLite shown; `Pg`/`MySql`
variants share the same method vocabulary):

```ts
import {
  SQLiteDatabaseJobQueue,
  SQLiteDatabaseJobWorker,
  sqliteJobsTable,
  JobRegistry,
} from "@tknf/oven/jobs";

const jobsTable = sqliteJobsTable(); // default schema; generate its migration via your drizzle-kit setup
const registry = new JobRegistry();
registry.register(new GreetJob());

const queue = new SQLiteDatabaseJobQueue(db, jobsTable);
await queue.enqueue(new GreetJob(), { name: "Alice" });

const worker = new SQLiteDatabaseJobWorker(
  db,
  jobsTable,
  registry,
  {
    maxAttempts: 5,
    backoffSeconds: (attempt) => Math.min(3600, 30 * 2 ** (attempt - 1)), // default shown explicitly
    visibilityTimeoutSeconds: 300,
    leaseRenewalSeconds: 100, // default: a third of visibilityTimeoutSeconds
    batchSize: 10,
  },
  {
    onUnknownJob: (name) => console.warn(`unknown job ${name}`),
    onJobError: (name, error) => console.error(`job ${name} failed`, error),
    onWorkerError: (error) => console.error("worker poll failed", error),
  },
);

// One-off (e.g. driven from a Cloudflare cron via ScheduledDispatcher):
await worker.runOnce();

// Or a long-running poll loop (e.g. a Node worker process):
const controller = new AbortController();
await worker.run({ signal: controller.signal, intervalMs: 1000, maxErrorBackoffMs: 30_000 });
```

By default every worker selects the same top candidates and claims each one
with a conditional `UPDATE`, so with many concurrent workers most claims lose
the race and are skipped. `PgDatabaseJobWorker` and `MySqlDatabaseJobWorker`
accept `skipLocked: true` (`LockingDatabaseJobWorkerOptions`), which claims
each row in its own transaction with `SELECT ... FOR UPDATE SKIP LOCKED`
(PostgreSQL 9.5+, MySQL 8.0+) so concurrent workers take different rows. It
needs a driver with interactive transactions and a connection pool (one
connection shared by concurrent workers serializes or breaks their
transactions):

```ts
const worker = new PgDatabaseJobWorker(db, pgJobsTable(), registry, { skipLocked: true });
```

Use the matching `{Pg,SQLite,MySql}JobsConsole` to inspect/operate on the
table directly (`listPending`, `listFailed`, `retryFailed(id)`,
`deleteJob(id)`) — it has no HTTP or HTML surface of its own; wiring it
into an admin endpoint is your app's job.

**Transactional enqueue, deduplication, and payload schemas:**

- **Transactional enqueue (`with(tx)`):** on `{Pg,SQLite,MySql}DatabaseJobQueue`,
  call `queue.with(tx)` inside a Drizzle transaction callback to enqueue a job
  on that transaction handle so domain writes and queue inserts commit or roll
  back atomically.
- **Deduplication (`uniqueKey`):** pass `{ uniqueKey: "..." }` in
  `EnqueueOptions` (trimmed non-empty string, up to 255 characters) to DB queues
  whose `jobs` table defines `uniqueKey` with a composite `UNIQUE(name, unique_key)`
  index (included by default in `{pg,sqlite,mysql}JobsTable`). Deduplication is
  scoped per `Job#name`: repeated enqueues of the same job with the same
  `uniqueKey` keep the first active row until a worker deletes it upon completion
  or clears `uniqueKey` on permanent failure; omitted keys (`null`) never
  conflict. Existing apps using `{pg,sqlite,mysql}JobsTable()` must generate and
  apply a migration adding `unique_key` before deploying; legacy custom tables
  without `uniqueKey` continue working for non-deduplicated enqueues.
- **Payload schema (`Job#schema`):** set `readonly schema` on a `Job` subclass
  to any `StandardSchemaV1`-compatible validator (sync or async), or call
  `validateJobPayload(job, payload)` directly. `CloudflareJobQueue`,
  `TestJobQueue`, and DB queues validate before enqueueing and `JobRegistry`
  validates again after deserialization before calling `perform`; `InlineJobQueue`
  validates once when delegating to `JobRegistry#perform`. Validation failure
  throws `JobPayloadValidationError` (`jobName`, `issues`). Keep `schema`
  transformations idempotent across a `JSON.stringify`/`JSON.parse` round-trip.

```ts
await db.transaction(async (tx) => {
  await tx.insert(orders).values({ id: orderId, totalCents: 1200 });
  await queue.with(tx).enqueue(
    sendReceiptJob,
    { orderId },
    { uniqueKey: `receipt:${orderId}` },
  );
});
```

**Pruning expired rows from a DB-backed `KeyValueStore`/`SessionStorage`**
(`{Pg,SQLite,MySql}PruneExpiredRecordsJob`): the DB-backed `KeyValueStore`
(`@tknf/oven/kv`) deletes an expired row only when a `get` hits it, and the
DB-backed `SessionStorage` (`@tknf/oven/session`) never deletes expired rows
(it treats them as empty) — nothing actively sweeps rows nobody reads again (see
[Storage, Key-Value, and Cache](./storage-kv.md) and [Sessions](./sessions.md)).
This job fills that gap: give it one or more `targets` (a table plus its
primary key column and expiry column), and it batch-deletes every row whose
expiry has passed, across every target, each time it runs.

```ts
import {
  SQLitePruneExpiredRecordsJob,
  Schedule,
} from "@tknf/oven/jobs";
import { sqliteKeyValueTable } from "@tknf/oven/kv";
import { sqliteSessionsTable } from "@tknf/oven/session";
import { db } from "../db/client.js"; // a Drizzle db built once for the process

const kvTable = sqliteKeyValueTable();
const sessionsTable = sqliteSessionsTable();

const pruneJob = new SQLitePruneExpiredRecordsJob(db, [
  { table: kvTable, pkColumn: kvTable.key, expiresAtColumn: kvTable.expiresAt },
  { table: sessionsTable, pkColumn: sessionsTable.id, expiresAtColumn: sessionsTable.expiresAt },
]);

// Invoked directly (not enqueued) — see the Gotchas note on why.
const schedule = new Schedule([
  { name: "prune-expired-records", cron: "0 3 * * *", run: () => pruneJob.perform({}) },
]);

// Node long-running process:
const controller = new AbortController();
await schedule.run({
  signal: controller.signal,
  onError: (name, error) => console.error(`scheduled entry ${name} failed`, error),
});

// Or, driven from a Cloudflare `scheduled` handler via `ScheduledDispatcher`
// (see Deployment): `run: () => pruneJob.perform({})` inside the matching entry.
```

`targets` accepts any table shaped like the KV/session record contracts (or
your own — only `pkColumn`/`expiresAtColumn` matter), so one job instance
can sweep both stores, or several KV/session tables with different table
names, in a single run. `options.batchSize` (default 500) and
`options.maxBatches` (default 1000) bound how much work one `perform()` call
does per target — see the Gotchas note below.

Each `perform()` call visits targets in order. A failure stops work on that target,
but subsequent targets are still pruned. After the sweep, any failures are thrown
as an `AggregateError`; its `errors` array retains the original errors in target
order. Successful deletions are not rolled back. `Schedule` passes the error to
`onError` and runs the entry again at its next matching time; already-pruned rows
need no special handling.

**Deploying to Cloudflare Queues:** see [Deployment](./deployment.md)
for wiring `CloudflareJobQueue` (producer) and `QueueConsumer` (consumer,
called from your Worker's `queue(batch, env, ctx)` handler) to a Queue
binding, and `ScheduledDispatcher`/`Schedule#runDue` to a `scheduled`
handler.

## Gotchas / Security notes

- **Delivery is at-least-once everywhere — `perform` must be idempotent.**
  `QueueConsumer` retries on a thrown error; the DB workers re-claim a row
  once `visibilityTimeoutSeconds` elapses if a worker crashed between
  finishing `perform` and deleting the row. Either path can re-run the same
  payload.
- **A running DB job renews its claim.** While `perform` runs, the worker moves
  the row's `lockedAt` forward every `leaseRenewalSeconds` (default: a third of
  `visibilityTimeoutSeconds`), so a job that runs longer than the timeout is not
  re-claimed by another worker. A worker that stops renewing (a crash, or a
  blocked event loop for longer than the timeout) still loses the row. Pass
  `leaseRenewalSeconds: false` to disable renewal.
- **`InlineJobQueue` is for development and tests, not production.** It
  never actually waits `delaySeconds` (only validates it) and runs
  synchronously with no retry/backoff — every failure propagates straight
  to the caller of `enqueue`.
- **Unregistered job names are never retried, only reported.**
  `QueueConsumer` acks-and-discards; the DB workers mark the row
  `failedAt` immediately. Both call `hooks.onUnknownJob` so you can detect
  it — an unknown name usually means a stale message from a job that was
  since removed, and retrying it would only create a poison message. A
  message body that isn't even shaped like `{ name, payload }` (e.g. `null`
  or a non-string `name`) is treated the same way — acked and reported to
  `onUnknownJob` with `""` — so one malformed message can't block the rest
  of the batch.
- **The DB-backed workers don't use dialect-specific locking** (no
  `SELECT ... FOR UPDATE SKIP LOCKED`) — claiming is a SELECT followed by
  an optimistic per-row UPDATE that records `lockedAt` and increments
  `attempts` at claim time, so the same claim algorithm works identically
  across SQLite/Postgres/MySQL. This means claim throughput is bounded by
  row-level contention, not designed for very high concurrency. Rows that
  already reached `maxAttempts` (e.g. after repeated worker crashes) are
  marked `failedAt` immediately without running `perform()`, and completion
  `DELETE` / failure `UPDATE` queries are fenced by both `lockedAt` and
  `attempts` so a slow worker whose lease expired cannot overwrite a newer
  worker's claim.
- **`{Pg,SQLite,MySql}DatabaseJobWorker#run` is for long-running processes**
  (e.g. Node). Transient errors thrown by `runOnce()` are reported to
  `hooks.onWorkerError` and retried with exponential backoff up to
  `maxErrorBackoffMs` (default `30_000`). It is not for Cloudflare Workers —
  there, call `runOnce()` directly from a `scheduled` handler via
  `ScheduledDispatcher` instead.
- **`Schedule#runDue` matches at minute granularity.** Calling it more than
  once within the same minute runs the same due entries again — the caller
  is responsible for not doing that (e.g. don't call it from both a
  1-second poll loop and a cron trigger for the same schedule). `Schedule#run`
  tracks processed minute epochs so early timer wakeups do not double-fire
  the same minute and slow `runDue` calls catch up without skipping a minute.
- **Payloads must be JSON-serializable**, and TypeScript types alone do not
  validate persisted data at runtime. On the DB-backed queues a `Date` becomes
  a string, functions are dropped, and circular references throw at enqueue.
  Set `readonly schema` (a `StandardSchemaV1` validator) on `Job` subclasses to
  validate and transform payloads (must be idempotent across `JSON.stringify` /
  `JSON.parse`) at enqueue time (`CloudflareJobQueue`, `TestJobQueue`, and DB
  queues) and inside `JobRegistry` (`InlineJobQueue` runs `JobRegistry` once).
  Failures raise `JobPayloadValidationError`, and `{Pg,SQLite,MySql}DatabaseJobWorker`
  fails claimed rows permanently only when that row's own `schema` rejects the
  stored payload — errors thrown later by `Job#perform` (such as a failed child
  `enqueue`) still follow normal retry backoff.
- **`{Pg,SQLite,MySql}DatabaseJobQueue#with(tx)` binds a DB queue handle to an
  active Drizzle transaction**, preserving `idGenerator` and queue options so
  domain writes and enqueues succeed or fail together. `with(tx)` is specific to
  the DB-backed queues (not present on `InlineJobQueue` or `CloudflareJobQueue`).
- **`EnqueueOptions#uniqueKey` requires a `uniqueKey` column and `UNIQUE(name, unique_key)`
  index** on the DB `jobs` table (added to `{pg,sqlite,mysql}JobsTable` — existing
  deployments using those factories must generate and run the migration before
  deploying, while custom tables without `uniqueKey` work as long as `uniqueKey`
  is omitted). Calling `enqueue` with `uniqueKey` on a legacy table without that
  column throws. `uniqueKey` must be a trimmed non-empty string up to 255
  characters and is scoped per `Job#name`. Note that MySQL's default
  case-/accent-insensitive collation treats keys differing only in case or
  accents (such as `"a"` vs `"A"`) as duplicates unless the column uses a binary
  collation (`utf8mb4_bin`). Duplicate enqueues keep the original row while it
  remains active in the table (pending, locked, or awaiting retry); completed rows
  are deleted by workers, and `{Pg,SQLite,MySql}DatabaseJobWorker` sets `uniqueKey`
  to `null` on permanent failure/abort so new work can reuse that key.
- **`{Pg,SQLite,MySql}PruneExpiredRecordsJob` is meant to be invoked
  directly** (`pruneJob.perform({})` from a `Schedule` entry or a
  `scheduled` handler), not enqueued through a persistent `JobQueue` — it
  always runs against the same `db` it was constructed with, so there is
  nothing for a transport to carry. `options.maxBatches` (default 1000)
  caps how many batches a single `perform()` call processes per target;
  a backlog larger than `batchSize * maxBatches` is left for the next
  scheduled run rather than blocking the current one indefinitely.

## See also

- [Storage, Key-Value, and Cache](./storage-kv.md) — jobs and caching share
  the same backend-independent, constructor-injected design; the DB-backed
  job queues sit next to the DB-backed `KeyValueStore` adapters that
  `{Pg,SQLite,MySql}PruneExpiredRecordsJob` GCs.
- [Sessions](./sessions.md) — `{Pg,SQLite,MySql}PruneExpiredRecordsJob`
  also GCs a dedicated `sessions` table.
- [Concepts](./concepts.md) — the composition/constructor-injection
  convention used across oven, including `JobQueue`/`JobRegistry`.
