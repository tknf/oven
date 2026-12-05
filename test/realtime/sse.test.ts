/**
 * Verifies `broadcastSse` (a function helper that connects a `Broadcaster`
 * subscription to an SSE response). Reads the response's `ReadableStream`
 * obtained via `app.request` with a reader, and checks that published
 * content flows in SSE format (`event:` / `data:`) and that the Content-Type
 * is `text/event-stream`. Unsubscribing on abort itself is omitted since it
 * is difficult to test.
 */
import { Hono } from "hono";
import { SSEStreamingApi } from "hono/streaming";
import { describe, expect, test, vi } from "vite-plus/test";
import { broadcastSse } from "../../src/realtime/sse.js";
import { InMemoryBroadcaster } from "../../src/realtime/in_memory_broadcaster.js";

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
});
