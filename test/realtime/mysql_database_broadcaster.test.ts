/**
 * Verifies `MySqlDatabaseBroadcaster` (the MySQL variant of the `Broadcaster`
 * implementation that turns an RDB into a polling-based pub/sub;
 * `src/realtime/mysql_database_broadcaster.ts`). Covers the same aspects as
 * `test/realtime/sqlite_database_broadcaster.test.ts` against a real MySQL
 * server (Docker), using the `broadcasts` table and `mysql_migrations` from
 * `test/test_support/fixtures/mysql_schema.ts` (migrations applied the same
 * way as `test/jobs/mysql_database_job_queue.test.ts`).
 *
 * If the `OVEN_MYSQL_TEST_URL` environment variable is not set, all tests in
 * this file are skipped via `describe.skipIf` (same gate as
 * `test/jobs/mysql_database_job_queue.test.ts`).
 *
 * ## Running locally
 * ```sh
 * docker run --rm -d --name oven-mysql-test \
 *   -e MYSQL_ROOT_PASSWORD=root -e MYSQL_DATABASE=oven_test \
 *   -p 3306:3306 mysql:8
 * OVEN_MYSQL_TEST_URL="mysql://root:root@127.0.0.1:3306/oven_test" vp test --project node -- test/realtime/mysql_database_broadcaster.test.ts
 * docker stop oven-mysql-test
 * ```
 */
import { drizzle } from "drizzle-orm/mysql2";
import { migrate } from "drizzle-orm/mysql2/migrator";
import { createConnection } from "mysql2/promise";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import type { BroadcastMessage } from "../../src/realtime/broadcaster.js";
import { MySqlDatabaseBroadcaster } from "../../src/realtime/mysql_database_broadcaster.js";
import * as schema from "../test_support/fixtures/mysql_schema.js";

const OVEN_MYSQL_TEST_URL = process.env.OVEN_MYSQL_TEST_URL;
const migrationsFolder = new URL("../test_support/fixtures/mysql_migrations", import.meta.url)
	.pathname;

/** Waits `ms` milliseconds of real time. A test-only helper to reliably span one polling cycle. */
const sleep = (ms: number): Promise<void> => new Promise((resolve) => setTimeout(resolve, ms));

/**
 * Connects, applies migrations, and clears `broadcasts` rows left over from
 * the previous test before returning. Other tables such as `jobs` or
 * `publishers` are not touched since this file does not use them.
 */
const createTestDb = async (url: string) => {
	const connection = await createConnection(url);
	const db = drizzle(connection, { schema, mode: "default" });
	await migrate(db, { migrationsFolder });
	await connection.query("DELETE FROM broadcasts");
	return { connection, db };
};

describe.skipIf(!OVEN_MYSQL_TEST_URL)("MySqlDatabaseBroadcaster", () => {
	let ctx: Awaited<ReturnType<typeof createTestDb>>;

	beforeEach(async () => {
		if (!OVEN_MYSQL_TEST_URL) throw new Error("OVEN_MYSQL_TEST_URL is not set");
		ctx = await createTestDb(OVEN_MYSQL_TEST_URL);
	});

	afterEach(async () => {
		await ctx.connection.end();
	});

	test("delivers published messages to subscribed listeners via polling", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});
		const received: BroadcastMessage[] = [];
		broadcaster.subscribe("room:1", (message) => received.push(message));
		await sleep(50);

		await broadcaster.publish("room:1", { data: "hello" });

		await vi.waitFor(
			() => expect(received).toEqual([{ id: expect.any(String), data: "hello", event: undefined }]),
			{
				timeout: 2000,
				interval: 20,
			},
		);
	});

	test("does not deliver messages published before subscribe (verifies cursor initialization)", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});

		await broadcaster.publish("room:1", { data: "before-subscribe" });

		const received: BroadcastMessage[] = [];
		broadcaster.subscribe("room:1", (message) => received.push(message));

		await sleep(150);
		expect(received).toEqual([]);
	});

	test("delivers correctly to each of two subscribed channels and not to an unsubscribed channel", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});
		const room1: BroadcastMessage[] = [];
		const room2: BroadcastMessage[] = [];
		broadcaster.subscribe("room:1", (message) => room1.push(message));
		broadcaster.subscribe("room:2", (message) => room2.push(message));
		await sleep(50);

		await broadcaster.publish("room:1", { data: "for-room-1" });
		await broadcaster.publish("room:2", { data: "for-room-2" });
		await broadcaster.publish("room:3", { data: "for-unsubscribed-room" });

		await vi.waitFor(
			() => {
				expect(room1).toEqual([{ id: expect.any(String), data: "for-room-1", event: undefined }]);
				expect(room2).toEqual([{ id: expect.any(String), data: "for-room-2", event: undefined }]);
			},
			{ timeout: 2000, interval: 20 },
		);

		await sleep(100);
		expect(room1).toHaveLength(1);
		expect(room2).toHaveLength(1);
	});

	test("does not deliver to a listener after unsubscribe", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});
		const received: BroadcastMessage[] = [];
		const unsubscribe = broadcaster.subscribe("room:1", (message) => received.push(message));
		await sleep(50);

		unsubscribe();
		await broadcaster.publish("room:1", { data: "after-unsubscribe" });

		await sleep(150);
		expect(received).toEqual([]);
	});

	test("unsubscribe is idempotent and does not throw when called twice", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});
		const unsubscribe = broadcaster.subscribe("room:1", () => {});

		unsubscribe();
		expect(() => unsubscribe()).not.toThrow();
	});

	test("delivery to other listeners on the same channel continues even if a listener throws", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});
		const received: BroadcastMessage[] = [];
		broadcaster.subscribe("room:1", () => {
			throw new Error("internal listener error");
		});
		broadcaster.subscribe("room:1", (message) => received.push(message));
		await sleep(50);

		await broadcaster.publish("room:1", { data: "hello" });

		await vi.waitFor(
			() => expect(received).toEqual([{ id: expect.any(String), data: "hello", event: undefined }]),
			{
				timeout: 2000,
				interval: 20,
			},
		);
	});

	test("rows older than retentionSeconds are deleted on publish", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			retentionSeconds: 1,
			gcInterval: 1,
		});

		await ctx.db.insert(schema.broadcasts).values({
			channel: "room:1",
			data: "stale",
			event: null,
			createdAt: Date.now() - 2000,
		});

		await broadcaster.publish("room:1", { data: "fresh" });

		const rows = await ctx.db.select().from(schema.broadcasts);
		expect(rows.map((row) => row.data)).toEqual(["fresh"]);
	});

	test("does not fetch beyond pollLimit (cuts off at the limit and fetches the rest on the next poll)", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			pollLimit: 2,
		});
		const received: BroadcastMessage[] = [];
		broadcaster.subscribe("room:1", (message) => received.push(message));
		await sleep(50);

		await broadcaster.publish("room:1", { data: "1" });
		await broadcaster.publish("room:1", { data: "2" });
		await broadcaster.publish("room:1", { data: "3" });

		await vi.waitFor(() => expect(received).toHaveLength(3), { timeout: 2000, interval: 20 });
		expect(received.map((message) => message.data)).toEqual(["1", "2", "3"]);
	});

	test("GC delete does not run before gcInterval publishes and runs once the threshold is reached", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			retentionSeconds: 1,
			gcInterval: 3,
		});

		await ctx.db.insert(schema.broadcasts).values({
			channel: "room:1",
			data: "stale",
			event: null,
			createdAt: Date.now() - 2000,
		});

		await broadcaster.publish("room:1", { data: "1" });
		await broadcaster.publish("room:1", { data: "2" });

		let rows = await ctx.db.select().from(schema.broadcasts);
		expect(rows.map((row) => row.data)).toContain("stale");

		await broadcaster.publish("room:1", { data: "3" });

		rows = await ctx.db.select().from(schema.broadcasts);
		expect(rows.map((row) => row.data)).not.toContain("stale");
	});

	test("the same message is not delivered twice (verifies cursor advancement)", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});
		const received: BroadcastMessage[] = [];
		broadcaster.subscribe("room:1", (message) => received.push(message));
		await sleep(50);

		await broadcaster.publish("room:1", { data: "hello" });

		await vi.waitFor(() => expect(received).toHaveLength(1), { timeout: 2000, interval: 20 });

		await sleep(100);
		expect(received).toHaveLength(1);
	});

	test("publish from one instance reaches a subscriber on another instance via the same db/table", async () => {
		const publisher = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});
		const subscriber = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
		});
		const received: BroadcastMessage[] = [];
		subscriber.subscribe("room:1", (message) => received.push(message));
		await sleep(50);

		await publisher.publish("room:1", { data: "from-another-instance" });

		await vi.waitFor(
			() =>
				expect(received).toEqual([
					{ id: expect.any(String), data: "from-another-instance", event: undefined },
				]),
			{ timeout: 2000, interval: 20 },
		);
	});

	test("delivers late-committing lower-ID rows within commitLagMs once without duplicating higher IDs", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			commitLagMs: 1000,
		});
		const received: BroadcastMessage[] = [];
		const unsub = broadcaster.subscribe("room:1", (message) => received.push(message));
		await sleep(50);

		await ctx.db.insert(schema.broadcasts).values({
			id: 10,
			channel: "room:1",
			data: "tx-higher",
			event: null,
			createdAt: Date.now(),
		});

		await vi.waitFor(
			() => expect(received).toEqual([{ id: "10", data: "tx-higher", event: undefined }]),
			{
				timeout: 2000,
				interval: 20,
			},
		);

		await ctx.db.insert(schema.broadcasts).values({
			id: 5,
			channel: "room:1",
			data: "tx-late-commit",
			event: null,
			createdAt: Date.now(),
		});

		await vi.waitFor(
			() => expect(received.map((m) => m.data)).toEqual(["tx-higher", "tx-late-commit"]),
			{ timeout: 2000, interval: 20 },
		);

		await sleep(80);
		expect(received).toHaveLength(2);
		unsub();
	});

	test("expires unfulfilled ID gaps after commitLagMs without stalling forward pollLimit delivery", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			commitLagMs: 80,
			pollLimit: 2,
		});
		const received: BroadcastMessage[] = [];
		const unsub = broadcaster.subscribe("room:1", (message) => received.push(message));
		await sleep(50);

		await ctx.db.insert(schema.broadcasts).values([
			{ id: 5, channel: "room:1", data: "five", event: null, createdAt: Date.now() },
			{ id: 6, channel: "room:1", data: "six", event: null, createdAt: Date.now() },
		]);
		await ctx.db.insert(schema.broadcasts).values({
			id: 7,
			channel: "room:1",
			data: "seven",
			event: null,
			createdAt: Date.now(),
		});

		await vi.waitFor(() => expect(received.map((m) => m.data)).toEqual(["five", "six", "seven"]), {
			timeout: 2000,
			interval: 20,
		});

		await sleep(120);
		await ctx.db.insert(schema.broadcasts).values({
			id: 3,
			channel: "room:1",
			data: "too-late-after-lag",
			event: null,
			createdAt: Date.now(),
		});

		await sleep(60);
		expect(received.map((m) => m.data)).toEqual(["five", "six", "seven"]);
		unsub();
	});

	test("ignores stale in-flight polls after unsubscribe and re-subscribe without cursor corruption", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 30,
		});
		const unsubFirst = broadcaster.subscribe("room:1", () => {});
		await sleep(60);

		const originalQuery = ctx.connection.query.bind(ctx.connection);
		let intercepted = false;
		let resolveGate: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			resolveGate = resolve;
		});
		let markInFlight: (() => void) | undefined;
		const inFlight = new Promise<void>((resolve) => {
			markInFlight = resolve;
		});

		const querySpy = vi.spyOn(ctx.connection, "query").mockImplementation((async (
			...args: Parameters<typeof originalQuery>
		) => {
			const [queryArg] = args;
			const sqlText = (typeof queryArg === "string" ? queryArg : queryArg.sql).toLowerCase();
			const result = await originalQuery(...args);
			const [rows] = result;
			if (!intercepted && sqlText.includes("where") && Array.isArray(rows) && rows.length > 0) {
				intercepted = true;
				markInFlight?.();
				await gate;
			}
			return result;
		}) as typeof ctx.connection.query);

		let unsubSecond: (() => void) | undefined;
		try {
			await broadcaster.publish("room:1", { data: "stale-before-unsub" });
			await inFlight;

			unsubFirst();
			await broadcaster.publish("room:1", { data: "between-subs" });

			const receivedSecond: BroadcastMessage[] = [];
			unsubSecond = broadcaster.subscribe("room:1", (message) => receivedSecond.push(message));
			await sleep(60);

			resolveGate?.();
			await sleep(80);
			expect(receivedSecond).toEqual([]);

			await broadcaster.publish("room:1", { data: "after-resub" });
			await vi.waitFor(
				() =>
					expect(receivedSecond).toEqual([
						{ id: expect.any(String), data: "after-resub", event: undefined },
					]),
				{ timeout: 2000, interval: 20 },
			);
		} finally {
			resolveGate?.();
			unsubSecond?.();
			querySpy.mockRestore();
		}
	});

	test("replay returns channel-scoped messages after afterId within retentionSeconds and coordinates commitLagMs gaps", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			retentionSeconds: 10,
			commitLagMs: 1000,
		});

		const now = Date.now();
		await ctx.db.insert(schema.broadcasts).values([
			{ channel: "room:1", data: "expired", event: null, createdAt: now - 20_000 },
			{ channel: "room:1", data: "first", event: "msg", createdAt: now },
			{ channel: "room:2", data: "other-channel", event: null, createdAt: now },
			{ channel: "room:1", data: "second", event: null, createdAt: now },
		]);

		const allRoom1 = await broadcaster.replay("room:1", "0");
		expect(allRoom1).toHaveLength(2);
		expect(allRoom1[0]).toEqual({ id: expect.any(String), data: "first", event: "msg" });
		expect(allRoom1[1]).toEqual({ id: expect.any(String), data: "second", event: undefined });
		expect(await broadcaster.replay("room:1", allRoom1[0]?.id ?? "0")).toEqual([allRoom1[1]]);
		expect(await broadcaster.replay("room:1", "bad-id")).toEqual([]);

		const room1Live: BroadcastMessage[] = [];
		const room2Live: BroadcastMessage[] = [];
		const unsub1 = broadcaster.subscribe("room:1", (m) => room1Live.push(m));
		const unsub2 = broadcaster.subscribe("room:2", (m) => room2Live.push(m));
		await sleep(50);

		const highId = 100;
		const siblingId = 96;
		const lateId = 95;
		await ctx.db.insert(schema.broadcasts).values([
			{
				id: siblingId,
				channel: "room:2",
				data: "room2-existing",
				event: null,
				createdAt: Date.now(),
			},
			{ id: highId, channel: "room:1", data: "room1-high", event: null, createdAt: Date.now() },
		]);

		const replayedGap = await broadcaster.replay("room:1", "93");
		expect(replayedGap).toEqual([{ id: String(highId), data: "room1-high", event: undefined }]);

		await ctx.db.insert(schema.broadcasts).values({
			id: lateId,
			channel: "room:1",
			data: "room1-late-commit",
			event: null,
			createdAt: Date.now(),
		});

		await vi.waitFor(
			() =>
				expect(
					room1Live.some((m) => m.id === String(lateId) && m.data === "room1-late-commit"),
				).toBe(true),
			{ timeout: 2000, interval: 20 },
		);
		await sleep(60);
		expect(room1Live.filter((m) => m.id === String(lateId))).toHaveLength(1);
		expect(room2Live.filter((m) => m.id === String(siblingId)).length).toBeLessThanOrEqual(1);

		unsub1();
		unsub2();
	});

	test("replay gap tracking does not surface un-GCd expired rows on subsequent pollOnce", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			retentionSeconds: 10,
			commitLagMs: 1000,
		});

		const now = Date.now();
		await ctx.db.insert(schema.broadcasts).values([
			{ id: 10, channel: "room:1", data: "client-last-seen", event: null, createdAt: now - 2_000 },
			{ id: 11, channel: "room:1", data: "expired-ungcd", event: null, createdAt: now - 20_000 },
			{ id: 12, channel: "room:1", data: "fresh-replayed", event: null, createdAt: now },
		]);

		const live: BroadcastMessage[] = [];
		const unsub = broadcaster.subscribe("room:1", (m) => live.push(m));
		try {
			const replayed = await broadcaster.replay("room:1", "10");
			expect(replayed).toEqual([{ id: "12", data: "fresh-replayed", event: undefined }]);

			await ctx.db.insert(schema.broadcasts).values({
				id: 13,
				channel: "room:1",
				data: "after-replay",
				event: null,
				createdAt: Date.now(),
			});

			await vi.waitFor(
				() => expect(live.some((m) => m.id === "13" && m.data === "after-replay")).toBe(true),
				{ timeout: 2000, interval: 20 },
			);
			await sleep(60);
			expect(live.some((m) => m.id === "11" || m.data === "expired-ungcd")).toBe(false);
		} finally {
			unsub();
		}
	});

	test("defers cold-start cursor initialization during active replay so concurrent publishes are never skipped", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			commitLagMs: 0,
		});
		await broadcaster.publish("room:1", { data: "before-sub" });
		const [beforeRow] = await ctx.db.select({ id: schema.broadcasts.id }).from(schema.broadcasts);
		if (!beforeRow) throw new Error("expected before-sub row to be inserted");
		const beforeSubId = String(beforeRow.id);

		const originalQuery = ctx.connection.query.bind(ctx.connection);
		let replayIntercepted = false;
		let resolveGate: (() => void) | undefined;
		const gate = new Promise<void>((resolve) => {
			resolveGate = resolve;
		});
		let markReplayRead: (() => void) | undefined;
		const replayRead = new Promise<void>((resolve) => {
			markReplayRead = resolve;
		});

		const querySpy = vi.spyOn(ctx.connection, "query").mockImplementation((async (
			...args: Parameters<typeof originalQuery>
		) => {
			const [firstArg] = args;
			const sqlText = (
				typeof firstArg === "string"
					? firstArg
					: typeof firstArg === "object" &&
						  firstArg !== null &&
						  "sql" in firstArg &&
						  typeof firstArg.sql === "string"
						? firstArg.sql
						: ""
			).toLowerCase();
			const result = await originalQuery(...args);
			if (!replayIntercepted && sqlText.includes("created_at") && sqlText.includes("where")) {
				replayIntercepted = true;
				markReplayRead?.();
				await gate;
			}
			return result;
		}) as typeof ctx.connection.query);

		const live: BroadcastMessage[] = [];
		let unsub: (() => void) | undefined;
		try {
			unsub = broadcaster.subscribe("room:1", (m) => live.push(m));
			const replayPromise = broadcaster.replay("room:1", beforeSubId);

			await replayRead;
			await broadcaster.publish("room:1", { data: "concurrent-live" });
			await sleep(50);
			resolveGate?.();

			expect(await replayPromise).toEqual([]);
			await vi.waitFor(() => expect(live.some((m) => m.data === "concurrent-live")).toBe(true), {
				timeout: 2000,
				interval: 20,
			});
		} finally {
			resolveGate?.();
			unsub?.();
			querySpy.mockRestore();
		}
	});

	test("replay avoids re-registering recently delivered gap IDs and never evicts live gaps", async () => {
		const broadcaster = new MySqlDatabaseBroadcaster(ctx.db, schema.broadcasts, {
			pollIntervalMs: 10,
			commitLagMs: 1000,
			pollLimit: 100,
		});

		await ctx.db.insert(schema.broadcasts).values({
			id: 93,
			channel: "room:1",
			data: "base",
			event: null,
			createdAt: Date.now(),
		});

		const live: BroadcastMessage[] = [];
		const unsub = broadcaster.subscribe("room:1", (m) => live.push(m));
		try {
			await sleep(40);
			await ctx.db.insert(schema.broadcasts).values({
				id: 96,
				channel: "room:1",
				data: "m-96",
				event: null,
				createdAt: Date.now(),
			});
			await vi.waitFor(() => expect(live.some((m) => m.id === "96")).toBe(true), {
				timeout: 2000,
				interval: 20,
			});

			await ctx.db.insert(schema.broadcasts).values({
				id: 95,
				channel: "room:1",
				data: "m-95",
				event: null,
				createdAt: Date.now(),
			});
			await vi.waitFor(() => expect(live.some((m) => m.id === "95")).toBe(true), {
				timeout: 2000,
				interval: 20,
			});

			const liveRows = Array.from({ length: 64 }, (_, i) => ({
				id: 102 + i * 2,
				channel: "room:1",
				data: `live-${102 + i * 2}`,
				event: null,
				createdAt: Date.now(),
			}));
			await ctx.db.insert(schema.broadcasts).values(liveRows);
			await vi.waitFor(() => expect(live.some((m) => m.id === "228")).toBe(true), {
				timeout: 2000,
				interval: 20,
			});

			await broadcaster.replay("room:1", "93");
			await ctx.db.insert(schema.broadcasts).values({
				id: 101,
				channel: "room:1",
				data: "late-live-101",
				event: null,
				createdAt: Date.now(),
			});
			await vi.waitFor(() => expect(live.some((m) => m.id === "101")).toBe(true), {
				timeout: 2000,
				interval: 20,
			});
			await sleep(60);
			expect(live.filter((m) => m.id === "95")).toHaveLength(1);
			expect(live.filter((m) => m.id === "101")).toHaveLength(1);
		} finally {
			unsub();
		}
	});
});
