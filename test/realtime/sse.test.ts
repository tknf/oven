/**
 * Verifies `broadcastSse` (a function helper that connects a `Broadcaster`
 * subscription to an SSE response). Reads the response's `ReadableStream`
 * obtained via `app.request` with a reader, and checks that published
 * content flows in SSE format (`event:` / `data:`) and that the Content-Type
 * is `text/event-stream`. Unsubscribing on abort itself is omitted since it
 * is difficult to test.
 */
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzlePg } from "drizzle-orm/pglite";
import { migrate as migratePg } from "drizzle-orm/pglite/migrator";
import { Hono } from "hono";
import { SSEStreamingApi } from "hono/streaming";
import { describe, expect, test, vi } from "vite-plus/test";
import { Broadcaster } from "../../src/realtime/broadcaster.js";
import type { BroadcastMessage } from "../../src/realtime/broadcaster.js";
import { InMemoryBroadcaster } from "../../src/realtime/in_memory_broadcaster.js";
import { PgDatabaseBroadcaster } from "../../src/realtime/pg_database_broadcaster.js";
import { SQLiteDatabaseBroadcaster } from "../../src/realtime/sqlite_database_broadcaster.js";
import { broadcastSse } from "../../src/realtime/sse.js";
import { createTestDb } from "../../src/test/db.js";
import * as pgSchema from "../test_support/fixtures/pg_schema.js";
import * as sqliteSchema from "../test_support/fixtures/schema.js";

const sqliteMigrationsFolder = new URL("../test_support/fixtures/migrations", import.meta.url)
	.pathname;
const pgMigrationsFolder = new URL("../test_support/fixtures/pg_migrations", import.meta.url)
	.pathname;

const readUntil = async (
	reader: ReadableStreamDefaultReader<Uint8Array>,
	predicate: (accumulated: string) => boolean,
	initial = "",
	timeoutMs = 2000,
): Promise<string> => {
	const decoder = new TextDecoder();
	let accumulated = initial;
	const deadline = Date.now() + timeoutMs;
	while (!predicate(accumulated)) {
		const remaining = deadline - Date.now();
		if (remaining <= 0) {
			throw new Error(`Timed out waiting for SSE output; received so far:\n${accumulated}`);
		}
		let timer: ReturnType<typeof setTimeout> | undefined;
		const chunk = await Promise.race([
			reader.read(),
			new Promise<never>((_, reject) => {
				timer = setTimeout(
					() =>
						reject(new Error(`Timed out waiting for SSE chunk; received so far:\n${accumulated}`)),
					remaining,
				);
			}),
		]).finally(() => {
			if (timer !== undefined) clearTimeout(timer);
		});
		if (chunk.value) accumulated += decoder.decode(chunk.value);
		if (chunk.done) break;
	}
	return accumulated;
};

describe("broadcastSse", () => {
	test("sets Content-Type to text/event-stream", async () => {
		const broadcaster = new InMemoryBroadcaster();
		const app = new Hono();
		app.get("/sse", (c) => broadcastSse(c, broadcaster, ["room:1"]));

		const res = await app.request("/sse");

		expect(res.headers.get("Content-Type")).toBe("text/event-stream");
		await res.body?.cancel();
	});

	test("publish to a subscribed channel can be read from the reader in SSE format", async () => {
		const broadcaster = new InMemoryBroadcaster();
		const app = new Hono();
		app.get("/sse", (c) => broadcastSse(c, broadcaster, ["room:1"]));

		const res = await app.request("/sse");
		const reader = res.body?.getReader();
		if (!reader) throw new Error("response body is not readable");

		await broadcaster.publish("room:1", { data: "hello", event: "message" });
		const { value } = await reader.read();
		const text = new TextDecoder().decode(value);

		expect(text).toBe("event: message\ndata: hello\n\n");

		await reader.cancel();
	});

	test("can subscribe to multiple channels and publish to an unsubscribed channel is not delivered", async () => {
		const broadcaster = new InMemoryBroadcaster();
		const app = new Hono();
		app.get("/sse", (c) => broadcastSse(c, broadcaster, ["room:1", "room:2"]));

		const res = await app.request("/sse");
		const reader = res.body?.getReader();
		if (!reader) throw new Error("response body is not readable");

		await broadcaster.publish("room:other", { data: "ignored" });
		await broadcaster.publish("room:2", { data: "hello" });
		const { value } = await reader.read();
		const text = new TextDecoder().decode(value);

		expect(text).toBe("data: hello\n\n");

		await reader.cancel();
	});

	test("throws RangeError for non-positive or non-integer maxQueueSize", async () => {
		const broadcaster = new InMemoryBroadcaster();
		const captured: unknown[] = [];
		const app = new Hono();
		app.onError((err, c) => {
			captured.push(err);
			return c.text("error", 500);
		});
		app.get("/zero", (c) => broadcastSse(c, broadcaster, ["room:1"], { maxQueueSize: 0 }));
		app.get("/float", (c) => broadcastSse(c, broadcaster, ["room:1"], { maxQueueSize: 1.5 }));

		expect((await app.request("/zero")).status).toBe(500);
		expect((await app.request("/float")).status).toBe(500);
		expect(captured[0]).toBeInstanceOf(RangeError);
		expect(captured[1]).toBeInstanceOf(RangeError);
	});

	test("skips invalid CR/LF event names, invokes onError, and keeps streaming valid frames", async () => {
		const broadcaster = new InMemoryBroadcaster();
		const errors: unknown[] = [];
		const app = new Hono();
		app.get("/sse", (c) =>
			broadcastSse(c, broadcaster, ["room:1"], {
				onError: (err) => errors.push(err),
			}),
		);

		const res = await app.request("/sse");
		const reader = res.body?.getReader();
		if (!reader) throw new Error("response body is not readable");

		await broadcaster.publish("room:1", { data: "bad", event: "msg\r\ninjected: 1" });
		await broadcaster.publish("room:1", { data: "good", event: "ok" });

		const { value } = await reader.read();
		expect(new TextDecoder().decode(value)).toBe("event: ok\ndata: good\n\n");
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(Error);

		await reader.cancel();
	});

	test("disconnects, unsubscribes, and notifies onError when queued messages exceed maxQueueSize", async () => {
		const broadcaster = new InMemoryBroadcaster();
		const errors: unknown[] = [];
		let releaseFirstWrite: (() => void) | undefined;
		const writeSpy = vi
			.spyOn(SSEStreamingApi.prototype, "write")
			.mockImplementationOnce(async () => {
				await new Promise<void>((resolve) => {
					releaseFirstWrite = resolve;
				});
				return new SSEStreamingApi(new WritableStream(), new ReadableStream());
			});

		const app = new Hono();
		app.get("/sse", (c) =>
			broadcastSse(c, broadcaster, ["room:1"], {
				maxQueueSize: 2,
				onError: (err) => errors.push(err),
			}),
		);

		try {
			const res = await app.request("/sse");
			const reader = res.body?.getReader();
			if (!reader) throw new Error("response body is not readable");

			await broadcaster.publish("room:1", { data: "1" });
			await broadcaster.publish("room:1", { data: "2" });
			await broadcaster.publish("room:1", { data: "3" });
			await broadcaster.publish("room:1", { data: "4" });

			expect(errors).toHaveLength(1);
			expect(errors[0]).toBeInstanceOf(Error);
			expect((errors[0] as Error).message).toContain("maxQueueSize");

			const subscribeSpy = vi.spyOn(broadcaster, "publish");
			await broadcaster.publish("room:1", { data: "after-overflow" });
			expect(subscribeSpy).toHaveBeenCalledTimes(1);

			releaseFirstWrite?.();
			while (!(await reader.read()).done) {
				// Drain any remaining buffered chunk until closed
			}
		} finally {
			releaseFirstWrite?.();
			writeSpy.mockRestore();
		}
	});

	test("notifies onError and closes the stream when write rejects", async () => {
		const broadcaster = new InMemoryBroadcaster();
		const errors: unknown[] = [];
		const writeSpy = vi
			.spyOn(SSEStreamingApi.prototype, "write")
			.mockRejectedValueOnce(new Error("broken pipe"));

		const app = new Hono();
		app.get("/sse", (c) =>
			broadcastSse(c, broadcaster, ["room:1"], {
				onError: (err) => errors.push(err),
			}),
		);

		try {
			const res = await app.request("/sse");
			const reader = res.body?.getReader();
			if (!reader) throw new Error("response body is not readable");

			await broadcaster.publish("room:1", { data: "boom" });

			await vi.waitFor(() => expect(errors).toHaveLength(1));
			expect(errors[0]).toBeInstanceOf(Error);
			expect((errors[0] as Error).message).toBe("broken pipe");
			const chunk = await reader.read();
			expect(chunk.done).toBe(true);
		} finally {
			writeSpy.mockRestore();
		}
	});

	test("emits SSE id field and skips invalid CR/LF id values while keeping the stream open", async () => {
		const broadcaster = new InMemoryBroadcaster();
		const errors: unknown[] = [];
		const app = new Hono();
		app.get("/sse", (c) =>
			broadcastSse(c, broadcaster, ["room:1"], {
				onError: (err) => errors.push(err),
			}),
		);

		const res = await app.request("/sse");
		const reader = res.body?.getReader();
		if (!reader) throw new Error("response body is not readable");

		await broadcaster.publish("room:1", { id: "bad\nid", data: "ignored" });
		await broadcaster.publish("room:1", { id: "42", event: "message", data: "valid" });

		const { value } = await reader.read();
		expect(new TextDecoder().decode(value)).toBe("event: message\ndata: valid\nid: 42\n\n");
		expect(errors).toHaveLength(1);
		expect(errors[0]).toBeInstanceOf(Error);

		await reader.cancel();
	});

	test("replays missed messages on Last-Event-ID, buffers and deduplicates concurrent live events, and orders across channels", async () => {
		const liveListeners = new Map<string, Set<(message: BroadcastMessage) => void>>();
		let releaseReplay: (() => void) | undefined;
		const replayGate = new Promise<void>((resolve) => {
			releaseReplay = resolve;
		});
		let markReplayStarted: (() => void) | undefined;
		const replayStarted = new Promise<void>((resolve) => {
			markReplayStarted = resolve;
		});

		const replaySpy = vi.fn(async (channel: string, afterId: string) => {
			expect(afterId).toBe("2");
			markReplayStarted?.();
			await replayGate;
			if (channel === "room:1") {
				return [
					{ id: "3", data: "r1-3", event: "msg" },
					{ id: "5", data: "r1-5" },
				];
			}
			return [{ id: "4", data: "r2-4" }];
		});

		class ReplayStubBroadcaster extends Broadcaster {
			async publish(channel: string, message: BroadcastMessage): Promise<void> {
				for (const listener of liveListeners.get(channel) ?? []) {
					listener(message);
				}
			}

			subscribe(channel: string, listener: (message: BroadcastMessage) => void): () => void {
				let set = liveListeners.get(channel);
				if (!set) {
					set = new Set();
					liveListeners.set(channel, set);
				}
				set.add(listener);
				return () => {
					set.delete(listener);
				};
			}

			async replay(channel: string, afterId: string): Promise<BroadcastMessage[]> {
				return replaySpy(channel, afterId);
			}
		}

		const broadcaster = new ReplayStubBroadcaster();
		const app = new Hono()
			.get("/sse", (c) => broadcastSse(c, broadcaster, ["room:1", "room:2"]))
			.get("/disabled", (c) => broadcastSse(c, broadcaster, ["room:1"], { lastEventId: null }));

		const res = await app.request("/sse", { headers: { "Last-Event-ID": "2" } });
		const reader = res.body?.getReader();
		if (!reader) throw new Error("response body is not readable");

		await replayStarted;
		// Overlapping live event ("5") and brand-new live event ("6") arrive while replay is in-flight.
		await broadcaster.publish("room:1", { id: "5", data: "r1-5" });
		await broadcaster.publish("room:1", { id: "6", data: "r1-6" });
		releaseReplay?.();

		const decoder = new TextDecoder();
		let output = "";
		await vi.waitFor(
			async () => {
				const { value, done } = await reader.read();
				if (value) output += decoder.decode(value);
				expect(done).toBe(false);
				expect(output).toContain("id: 6\n\n");
			},
			{ timeout: 2000, interval: 5 },
		);

		expect(output).toBe(
			"event: msg\ndata: r1-3\nid: 3\n\n" +
				"data: r2-4\nid: 4\n\n" +
				"data: r1-5\nid: 5\n\n" +
				"data: r1-6\nid: 6\n\n",
		);
		await reader.cancel();

		// Passing `lastEventId: null` suppresses replay even when header is present.
		replaySpy.mockClear();
		const disabledRes = await app.request("/disabled", { headers: { "Last-Event-ID": "2" } });
		expect(replaySpy).not.toHaveBeenCalled();
		await disabledRes.body?.cancel();
	});

	test("notifies onError and closes the stream when broadcaster.replay throws", async () => {
		class FailingReplayBroadcaster extends Broadcaster {
			async publish(): Promise<void> {}
			subscribe(): () => void {
				return () => {};
			}
			async replay(): Promise<BroadcastMessage[]> {
				throw new Error("replay failed");
			}
		}

		const errors: unknown[] = [];
		const app = new Hono();
		app.get("/sse", (c) =>
			broadcastSse(c, new FailingReplayBroadcaster(), ["room:1"], {
				onError: (err) => errors.push(err),
			}),
		);

		const res = await app.request("/sse", { headers: { "Last-Event-ID": "1" } });
		const reader = res.body?.getReader();
		if (!reader) throw new Error("response body is not readable");

		await vi.waitFor(() => expect(errors).toHaveLength(1));
		expect(errors[0]).toBeInstanceOf(Error);
		expect((errors[0] as Error).message).toBe("replay failed");
		expect((await reader.read()).done).toBe(true);
	});

	test("replays missed SSE events end-to-end against SQLiteDatabaseBroadcaster and PgDatabaseBroadcaster (with commitLagMs)", async () => {
		const sqliteCtx = await createTestDb({
			schema: sqliteSchema,
			migrationsFolder: sqliteMigrationsFolder,
		});
		const sqliteBroadcaster = new SQLiteDatabaseBroadcaster(sqliteCtx.db, sqliteSchema.broadcasts, {
			pollIntervalMs: 10,
		});

		const pgClient = new PGlite();
		const pgDb = drizzlePg(pgClient, { schema: pgSchema });
		await migratePg(pgDb, { migrationsFolder: pgMigrationsFolder });
		const pgBroadcaster = new PgDatabaseBroadcaster(pgDb, pgSchema.broadcasts, {
			pollIntervalMs: 10,
			commitLagMs: 1000,
		});

		try {
			await sqliteBroadcaster.publish("room:1", { data: "m1", event: "chat" });
			await sqliteBroadcaster.publish("room:1", { data: "m2", event: "chat" });
			await sqliteBroadcaster.publish("room:1", { data: "m3", event: "chat" });

			const sqliteApp = new Hono().get("/events", (c) =>
				broadcastSse(c, sqliteBroadcaster, ["room:1"]),
			);
			const sqliteRes = await sqliteApp.request("/events", { headers: { "Last-Event-ID": "1" } });
			const sqliteReader = sqliteRes.body?.getReader();
			if (!sqliteReader) throw new Error("response body is not readable");

			const sqliteOut = await readUntil(sqliteReader, (out) => out.includes("id: 3\n\n"));
			expect(sqliteOut).toBe("event: chat\ndata: m2\nid: 2\n\nevent: chat\ndata: m3\nid: 3\n\n");
			await sqliteReader.cancel();

			// Postgres reconnect with a late-committing transaction filling an ID gap below tip.
			await pgDb.insert(pgSchema.broadcasts).values([
				{ id: 1, channel: "room:1", data: "pg-1", event: "chat", createdAt: Date.now() },
				{ id: 10, channel: "room:1", data: "pg-10", event: "chat", createdAt: Date.now() },
			]);
			const pgApp = new Hono().get("/events", (c) => broadcastSse(c, pgBroadcaster, ["room:1"]));
			const pgRes = await pgApp.request("/events", { headers: { "Last-Event-ID": "1" } });
			const pgReader = pgRes.body?.getReader();
			if (!pgReader) throw new Error("response body is not readable");

			const initialPgOut = await readUntil(pgReader, (out) => out.includes("id: 10\n\n"));

			await pgDb.insert(pgSchema.broadcasts).values({
				id: 5,
				channel: "room:1",
				data: "pg-5-late",
				event: "chat",
				createdAt: Date.now(),
			});

			const pgOut = await readUntil(pgReader, (out) => out.includes("id: 5\n\n"), initialPgOut);
			expect(pgOut).toContain("data: pg-10\nid: 10\n\n");
			expect(pgOut).toContain("data: pg-5-late\nid: 5\n\n");
			await pgReader.cancel();
		} finally {
			sqliteCtx.client.close();
			await pgClient.close();
		}
	});

	test("deduplicates duplicate channels, trims Last-Event-ID, rejects NUL bytes, does not deduplicate empty ids, clears stale decimal dedup sets, and aborts stalled replay overflow", async () => {
		const listeners = new Map<string, Set<(message: BroadcastMessage) => void>>();
		const replayCalls: Array<{ channel: string; afterId: string }> = [];
		let releaseBlockedWrite: (() => void) | undefined;

		class CustomReplayBroadcaster extends Broadcaster {
			async publish(channel: string, message: BroadcastMessage): Promise<void> {
				for (const listener of listeners.get(channel) ?? []) {
					listener(message);
				}
			}
			subscribe(channel: string, listener: (message: BroadcastMessage) => void): () => void {
				let set = listeners.get(channel);
				if (!set) {
					set = new Set();
					listeners.set(channel, set);
				}
				set.add(listener);
				return () => {
					set.delete(listener);
				};
			}
			async replay(channel: string, afterId: string): Promise<BroadcastMessage[]> {
				replayCalls.push({ channel, afterId });
				return [
					{ id: "", data: "replay-empty-id" },
					{ id: "3", data: "replay-3" },
					{ id: "5", data: "replay-5" },
				];
			}
		}

		const broadcaster = new CustomReplayBroadcaster();
		const errors: unknown[] = [];
		const app = new Hono().get("/sse", (c) =>
			broadcastSse(c, broadcaster, ["room:1", "room:1"], {
				maxQueueSize: 2,
				onError: (err) => errors.push(err),
			}),
		);

		const res = await app.request("/sse", { headers: { "Last-Event-ID": "  2  " } });
		const reader = res.body?.getReader();
		if (!reader) throw new Error("response body is not readable");

		const initialOut = await readUntil(reader, (out) => out.includes("id: 5\n\n"));
		expect(replayCalls).toEqual([{ channel: "room:1", afterId: "2" }]);
		expect(initialOut).toBe(
			"data: replay-empty-id\n\ndata: replay-3\nid: 3\n\ndata: replay-5\nid: 5\n\n",
		);

		// Duplicate channel names subscribe once; NUL bytes in id or event are rejected; empty id is not deduplicated.
		await broadcaster.publish("room:1", { id: "bad\0id", data: "skip-1" });
		await broadcaster.publish("room:1", { event: "bad\0evt", data: "skip-2" });
		await broadcaster.publish("room:1", { id: "", data: "live-empty-id" });
		await broadcaster.publish("room:1", { id: "5", data: "dup-5" });
		await broadcaster.publish("room:1", { id: "6", data: "live-6" });
		// After live advances past maxReplayed (5), old channel dedup entries are cleared cleanly.
		await broadcaster.publish("room:1", { id: "3", data: "after-clear-3" });

		const liveOut = await readUntil(reader, (out) =>
			out.includes("data: after-clear-3\nid: 3\n\n"),
		);
		expect(errors).toHaveLength(2);
		expect(liveOut).toBe(
			"data: live-empty-id\n\ndata: live-6\nid: 6\n\ndata: after-clear-3\nid: 3\n\n",
		);
		await reader.cancel();

		// Overflowing liveBuffer while writeSSE is stalled during replay aborts & closes cleanly.
		const writeSpy = vi
			.spyOn(SSEStreamingApi.prototype, "writeSSE")
			.mockImplementation(async () => {
				await new Promise<void>((resolve) => {
					releaseBlockedWrite = resolve;
				});
			});

		try {
			const overflowErrors: unknown[] = [];
			class SlowWriteBroadcaster extends Broadcaster {
				async publish(channel: string, message: BroadcastMessage): Promise<void> {
					for (const l of listeners.get(channel) ?? []) l(message);
				}
				subscribe(channel: string, l: (message: BroadcastMessage) => void): () => void {
					let set = listeners.get(channel);
					if (!set) {
						set = new Set();
						listeners.set(channel, set);
					}
					set.add(l);
					return () => set.delete(l);
				}
				async replay(): Promise<BroadcastMessage[]> {
					return [{ id: "10", data: "stalled-frame" }];
				}
			}

			const overflowBroadcaster = new SlowWriteBroadcaster();
			const overflowApp = new Hono().get("/overflow", (c) =>
				broadcastSse(c, overflowBroadcaster, ["room:overflow"], {
					maxQueueSize: 1,
					onError: (err) => overflowErrors.push(err),
				}),
			);

			const overflowRes = await overflowApp.request("/overflow", {
				headers: { "Last-Event-ID": "9" },
			});
			const overflowReader = overflowRes.body?.getReader();
			if (!overflowReader) throw new Error("response body is not readable");

			await vi.waitFor(() => expect(releaseBlockedWrite).toBeDefined());
			await overflowBroadcaster.publish("room:overflow", { id: "11", data: "buf-1" });
			await overflowBroadcaster.publish("room:overflow", { id: "12", data: "buf-2-overflow" });

			expect(overflowErrors).toHaveLength(1);
			expect((await overflowReader.read()).done).toBe(true);
			releaseBlockedWrite?.();
		} finally {
			releaseBlockedWrite?.();
			writeSpy.mockRestore();
		}
	});
});
