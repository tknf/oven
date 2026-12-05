/**
 * Verifies `IdempotencyKeys` (`src/security/idempotency_keys.ts`):
 * response replay (`Idempotency-Replayed: true`), downstream request body
 * preservation, payload-mismatch `422`, concurrent in-flight `409 Conflict`,
 * scoping by `(scope, method, path, headerKey)`, `Set-Cookie`/hop-by-hop
 * filtering, `5xx`/error lock cleanup, TTL expiry, and body-size caps.
 */
import type { Env } from "hono";
import { Hono } from "hono";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { InMemoryKeyValueStore } from "../../src/kv/in_memory_key_value_store.js";
import { KeyValueStore } from "../../src/kv/key_value_store.js";
import { IdempotencyKeys } from "../../src/security/idempotency_keys.js";

afterEach(() => {
	vi.useRealTimers();
});

const createDeferred = () => {
	let resolve = () => {};
	const promise = new Promise<void>((res) => {
		resolve = res;
	});
	return { promise, resolve };
};

describe("IdempotencyKeys", () => {
	test("validates constructor options", () => {
		const store = new InMemoryKeyValueStore();

		expect(() => new IdempotencyKeys(store, { ttlSeconds: 0 })).toThrow(/ttlSeconds/);
		expect(() => new IdempotencyKeys(store, { ttlSeconds: Number.NaN })).toThrow(/ttlSeconds/);
		expect(() => new IdempotencyKeys(store, { inFlightTtlSeconds: -1 })).toThrow(
			/inFlightTtlSeconds/,
		);
		expect(() => new IdempotencyKeys(store, { header: "   " })).toThrow(/header/);
		expect(() => new IdempotencyKeys(store, { methods: [] })).toThrow(/at least one HTTP method/);
		expect(() => new IdempotencyKeys(store, { methods: ["  "] })).toThrow(/non-empty/);
		expect(() => new IdempotencyKeys(store, { maxRequestBodyBytes: 0 })).toThrow(
			/maxRequestBodyBytes/,
		);
		expect(() => new IdempotencyKeys(store, { maxResponseBodyBytes: 1.5 })).toThrow(
			/maxResponseBodyBytes/,
		);
		expect(() => new IdempotencyKeys(store, { maxKeyLength: 0 })).toThrow(/maxKeyLength/);
		expect(() => new IdempotencyKeys(store, { prefix: "" })).toThrow(/prefix/);
		expect(() => new IdempotencyKeys(store, { prefix: "   " })).toThrow(/prefix/);
		expect(() => new IdempotencyKeys(store, { prefix: "a".repeat(129) })).toThrow(/prefix/);
		expect(() => new IdempotencyKeys(store, { prefix: "bad\nprefix" })).toThrow(/prefix/);
	});

	test("safe methods bypass idempotency handling even with an Idempotency-Key header", async () => {
		const store = new InMemoryKeyValueStore();
		const idempotency = new IdempotencyKeys(store);
		let calls = 0;

		const app = new Hono();
		app.use("*", idempotency.use);
		app.get("/items", (c) => {
			calls += 1;
			return c.json({ calls });
		});

		const first = await app.request("/items", { headers: { "Idempotency-Key": "k1" } });
		const second = await app.request("/items", { headers: { "Idempotency-Key": "k1" } });

		expect(await first.json()).toEqual({ calls: 1 });
		expect(await second.json()).toEqual({ calls: 2 });
		expect(first.headers.get("Idempotency-Replayed")).toBeNull();
		expect(second.headers.get("Idempotency-Replayed")).toBeNull();
	});

	test("handles missing, blank, control-char, and overlong Idempotency-Key headers", async () => {
		const store = new InMemoryKeyValueStore();
		const optionalApp = new Hono();
		let optionalCalls = 0;
		optionalApp.use("*", new IdempotencyKeys(store).use);
		optionalApp.post("/items", (c) => {
			optionalCalls += 1;
			return c.json({ optionalCalls });
		});

		expect((await optionalApp.request("/items", { method: "POST" })).status).toBe(200);
		expect((await optionalApp.request("/items", { method: "POST" })).status).toBe(200);
		expect(optionalCalls).toBe(2);

		const requiredApp = new Hono();
		requiredApp.use("*", new IdempotencyKeys(store, { required: true, maxKeyLength: 10 }).use);
		requiredApp.post("/items", (c) => c.text("ok"));

		expect((await requiredApp.request("/items", { method: "POST" })).status).toBe(400);
		expect(
			(
				await requiredApp.request("/items", {
					method: "POST",
					headers: { "Idempotency-Key": "   " },
				})
			).status,
		).toBe(400);
		expect(
			(
				await requiredApp.request("/items", {
					method: "POST",
					headers: { "Idempotency-Key": "a".repeat(11) },
				})
			).status,
		).toBe(400);
		expect(
			(
				await requiredApp.request("/items", {
					method: "POST",
					headers: { "Idempotency-Key": "bad\tkey" },
				})
			).status,
		).toBe(400);
	});

	test("replays status, safe headers, JSON/binary/204 bodies and strips Set-Cookie without re-running handler", async () => {
		const store = new InMemoryKeyValueStore();
		const idempotency = new IdempotencyKeys(store);
		let jsonCalls = 0;
		let noContentCalls = 0;
		let binaryCalls = 0;

		const app = new Hono();
		app.use("*", idempotency.use);
		app.post("/orders", async (c) => {
			jsonCalls += 1;
			const payload = await c.req.json<{ amount: number }>();
			c.header("Location", "/orders/1");
			c.header("X-Custom", "v1");
			c.header("Set-Cookie", "session=secret; HttpOnly");
			return c.json({ orderId: "1", amount: payload.amount, attempt: jsonCalls }, 201);
		});
		app.put("/ping", (c) => {
			noContentCalls += 1;
			c.header("X-Ping", String(noContentCalls));
			return c.body(null, 204);
		});
		app.post("/binary", (c) => {
			binaryCalls += 1;
			return c.body(new Uint8Array([1, 2, 255, binaryCalls]), 200, {
				"Content-Type": "application/octet-stream",
			});
		});

		const first = await app.request("/orders", {
			method: "POST",
			headers: { "Idempotency-Key": "order-1", "Content-Type": "application/json" },
			body: JSON.stringify({ amount: 500 }),
		});
		expect(first.status).toBe(201);
		expect(first.headers.get("Idempotency-Replayed")).toBeNull();
		expect(first.headers.get("Set-Cookie")).toBe("session=secret; HttpOnly");
		expect(await first.json()).toEqual({ orderId: "1", amount: 500, attempt: 1 });

		const retry = await app.request("/orders", {
			method: "POST",
			headers: { "Idempotency-Key": "order-1", "Content-Type": "application/json" },
			body: JSON.stringify({ amount: 500 }),
		});
		expect(retry.status).toBe(201);
		expect(retry.headers.get("Idempotency-Replayed")).toBe("true");
		expect(retry.headers.get("Location")).toBe("/orders/1");
		expect(retry.headers.get("X-Custom")).toBe("v1");
		expect(retry.headers.get("Set-Cookie")).toBeNull();
		expect(await retry.json()).toEqual({ orderId: "1", amount: 500, attempt: 1 });
		expect(jsonCalls).toBe(1);

		const noContentFirst = await app.request("/ping", {
			method: "PUT",
			headers: { "Idempotency-Key": "ping-1" },
		});
		const noContentRetry = await app.request("/ping", {
			method: "PUT",
			headers: { "Idempotency-Key": "ping-1" },
		});
		expect(noContentFirst.status).toBe(204);
		expect(noContentRetry.status).toBe(204);
		expect(noContentRetry.headers.get("Idempotency-Replayed")).toBe("true");
		expect(noContentRetry.headers.get("X-Ping")).toBe("1");
		expect(noContentCalls).toBe(1);

		const binFirst = await app.request("/binary", {
			method: "POST",
			headers: { "Idempotency-Key": "bin-1" },
			body: new Uint8Array([9, 8]),
		});
		const binRetry = await app.request("/binary", {
			method: "POST",
			headers: { "Idempotency-Key": "bin-1" },
			body: new Uint8Array([9, 8]),
		});
		expect(new Uint8Array(await binFirst.arrayBuffer())).toEqual(new Uint8Array([1, 2, 255, 1]));
		expect(new Uint8Array(await binRetry.arrayBuffer())).toEqual(new Uint8Array([1, 2, 255, 1]));
		expect(binaryCalls).toBe(1);
	});

	test("returns 422 on payload mismatch and isolates keys across method, path, and scope", async () => {
		const store = new InMemoryKeyValueStore();
		const idempotency = new IdempotencyKeys<Env & { Variables: { userId: string } }>(store, {
			scope: (c) => c.get("userId") ?? "",
		});
		let calls = 0;

		const app = new Hono<Env & { Variables: { userId: string } }>();
		app.use("*", async (c, next) => {
			c.set("userId", c.req.header("X-User") ?? "user-a");
			await next();
		});
		app.use("*", idempotency.use);
		app.all("*", async (c) => {
			calls += 1;
			const body = await c.req.text();
			return c.json({ calls, method: c.req.method, path: c.req.path, body });
		});

		const baseRes = await app.request("/a", {
			method: "POST",
			headers: { "Idempotency-Key": "shared", "X-User": "user-a" },
			body: "payload-1",
		});
		expect(await baseRes.json()).toEqual({
			calls: 1,
			method: "POST",
			path: "/a",
			body: "payload-1",
		});

		// Different body on same (scope, method, path, key) -> 422
		const mismatch = await app.request("/a", {
			method: "POST",
			headers: { "Idempotency-Key": "shared", "X-User": "user-a" },
			body: "payload-2",
		});
		expect(mismatch.status).toBe(422);
		expect(calls).toBe(1);

		// Different path -> new execution
		const diffPath = await app.request("/b", {
			method: "POST",
			headers: { "Idempotency-Key": "shared", "X-User": "user-a" },
			body: "payload-1",
		});
		expect(await diffPath.json()).toEqual({
			calls: 2,
			method: "POST",
			path: "/b",
			body: "payload-1",
		});

		// Different method -> new execution
		const diffMethod = await app.request("/a", {
			method: "PUT",
			headers: { "Idempotency-Key": "shared", "X-User": "user-a" },
			body: "payload-1",
		});
		expect(await diffMethod.json()).toEqual({
			calls: 3,
			method: "PUT",
			path: "/a",
			body: "payload-1",
		});

		// Different scope -> new execution
		const diffScope = await app.request("/a", {
			method: "POST",
			headers: { "Idempotency-Key": "shared", "X-User": "user-b" },
			body: "payload-1",
		});
		expect(await diffScope.json()).toEqual({
			calls: 4,
			method: "POST",
			path: "/a",
			body: "payload-1",
		});
	});

	test("returns 409 Conflict when an identical request is in flight and 422 if payload differs", async () => {
		const store = new InMemoryKeyValueStore();
		const idempotency = new IdempotencyKeys(store);
		const started = createDeferred();
		const gate = createDeferred();
		let calls = 0;

		const app = new Hono();
		app.use("*", idempotency.use);
		app.post("/pay", async (c) => {
			calls += 1;
			started.resolve();
			await gate.promise;
			return c.json({ paid: true, calls }, 201);
		});

		const firstPromise = app.request("/pay", {
			method: "POST",
			headers: { "Idempotency-Key": "pay-1" },
			body: '{"cents":100}',
		});

		await started.promise;

		const inFlightSameBody = await app.request("/pay", {
			method: "POST",
			headers: { "Idempotency-Key": "pay-1" },
			body: '{"cents":100}',
		});
		expect(inFlightSameBody.status).toBe(409);

		const inFlightDiffBody = await app.request("/pay", {
			method: "POST",
			headers: { "Idempotency-Key": "pay-1" },
			body: '{"cents":200}',
		});
		expect(inFlightDiffBody.status).toBe(422);

		gate.resolve();
		const first = await firstPromise;
		expect(first.status).toBe(201);
		expect(await first.json()).toEqual({ paid: true, calls: 1 });

		const replayed = await app.request("/pay", {
			method: "POST",
			headers: { "Idempotency-Key": "pay-1" },
			body: '{"cents":100}',
		});
		expect(replayed.status).toBe(201);
		expect(replayed.headers.get("Idempotency-Replayed")).toBe("true");
		expect(await replayed.json()).toEqual({ paid: true, calls: 1 });
		expect(calls).toBe(1);
	});

	test("releases lock on handler throws and 5xx responses, and honors ttlSeconds/inFlightTtlSeconds expiry", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const store = new InMemoryKeyValueStore();
		const idempotency = new IdempotencyKeys(store, { ttlSeconds: 60, inFlightTtlSeconds: 10 });
		let mode: "throw" | "500" | "ok" = "throw";
		let calls = 0;

		const app = new Hono();
		app.onError((err, c) => c.text(err.message, 500));
		app.use("*", idempotency.use);
		app.post("/work", (c) => {
			calls += 1;
			if (mode === "throw") throw new Error("boom");
			if (mode === "500") return c.text("downstream down", 502);
			return c.json({ calls });
		});

		const errRes = await app.request("/work", {
			method: "POST",
			headers: { "Idempotency-Key": "w1" },
		});
		expect(errRes.status).toBe(500);

		mode = "500";
		const serverErrRes = await app.request("/work", {
			method: "POST",
			headers: { "Idempotency-Key": "w1" },
		});
		expect(serverErrRes.status).toBe(502);

		mode = "ok";
		const okRes = await app.request("/work", {
			method: "POST",
			headers: { "Idempotency-Key": "w1" },
		});
		expect(okRes.status).toBe(200);
		expect(await okRes.json()).toEqual({ calls: 3 });

		const cached = await app.request("/work", {
			method: "POST",
			headers: { "Idempotency-Key": "w1" },
		});
		expect(await cached.json()).toEqual({ calls: 3 });
		expect(cached.headers.get("Idempotency-Replayed")).toBe("true");

		// After ttlSeconds expires, execution runs again cleanly.
		vi.advanceTimersByTime(61 * 1000);
		const afterTtl = await app.request("/work", {
			method: "POST",
			headers: { "Idempotency-Key": "w1" },
		});
		expect(afterTtl.headers.get("Idempotency-Replayed")).toBeNull();
		expect(await afterTtl.json()).toEqual({ calls: 4 });

		// Simulate an abandoned in-flight lock that expires after inFlightTtlSeconds.
		const hangStarted = createDeferred();
		const hangGate = createDeferred();
		const hangApp = new Hono();
		let hangCalls = 0;
		hangApp.use("*", new IdempotencyKeys(store, { ttlSeconds: 60, inFlightTtlSeconds: 10 }).use);
		hangApp.post("/hang", async (c) => {
			hangCalls += 1;
			if (hangCalls === 1) {
				hangStarted.resolve();
				await hangGate.promise;
			}
			return c.json({ hangCalls });
		});

		const stalledReq = hangApp.request("/hang", {
			method: "POST",
			headers: { "Idempotency-Key": "hang-1" },
		});
		await hangStarted.promise;

		expect(
			(
				await hangApp.request("/hang", {
					method: "POST",
					headers: { "Idempotency-Key": "hang-1" },
				})
			).status,
		).toBe(409);

		vi.advanceTimersByTime(11 * 1000);
		const recovered = await hangApp.request("/hang", {
			method: "POST",
			headers: { "Idempotency-Key": "hang-1" },
		});
		expect(recovered.status).toBe(200);
		expect(await recovered.json()).toEqual({ hangCalls: 2 });

		hangGate.resolve();
		await stalledReq;
	});

	test("enforces maxRequestBodyBytes (413) and maxResponseBodyBytes (bypass cache cleanly)", async () => {
		const store = new InMemoryKeyValueStore();
		const idempotency = new IdempotencyKeys(store, {
			maxRequestBodyBytes: 8,
			maxResponseBodyBytes: 8,
		});
		let calls = 0;

		const app = new Hono();
		app.use("*", idempotency.use);
		app.post("/big-req", (c) => {
			calls += 1;
			return c.text("ok");
		});
		app.post("/big-res", (c) => {
			calls += 1;
			return c.text(`123456789-${calls}`);
		});

		const reqTooLarge = await app.request("/big-req", {
			method: "POST",
			headers: { "Idempotency-Key": "r1" },
			body: "123456789",
		});
		expect(reqTooLarge.status).toBe(413);
		expect(calls).toBe(0);

		const res1 = await app.request("/big-res", {
			method: "POST",
			headers: { "Idempotency-Key": "res1" },
			body: "ok",
		});
		const res2 = await app.request("/big-res", {
			method: "POST",
			headers: { "Idempotency-Key": "res1" },
			body: "ok",
		});
		expect(await res1.text()).toBe("123456789-1");
		expect(await res2.text()).toBe("123456789-2");
		expect(calls).toBe(2);
	});

	test("blocks synchronous same-isolate Promise.all races and fences stale locks by lockId", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
		const inner = new InMemoryKeyValueStore();
		class AsyncDelayStore extends KeyValueStore {
			async get(key: string): Promise<string | null> {
				await Promise.resolve();
				return inner.get(key);
			}
			async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
				await Promise.resolve();
				return inner.set(key, value, ttlSeconds);
			}
			async delete(key: string): Promise<void> {
				await Promise.resolve();
				return inner.delete(key);
			}
		}

		const app = new Hono();
		let calls = 0;
		const req1Started = createDeferred();
		const req1Gate = createDeferred();
		const req2Started = createDeferred();
		const req2Gate = createDeferred();

		app.use("*", new IdempotencyKeys(new AsyncDelayStore(), { inFlightTtlSeconds: 5 }).use);
		app.post("/race", async (c) => {
			calls += 1;
			if (calls === 1) {
				req1Started.resolve();
				await req1Gate.promise;
				return c.json({ winner: 1 }, 200);
			}
			if (calls === 2) {
				req2Started.resolve();
				await req2Gate.promise;
				return c.json({ winner: 2 }, 201);
			}
			return c.json({ winner: calls }, 200);
		});

		const reqA = app.request("/race", {
			method: "POST",
			headers: { "Idempotency-Key": "burst-1" },
			body: "same",
		});
		const reqB = app.request("/race", {
			method: "POST",
			headers: { "Idempotency-Key": "burst-1" },
			body: "same",
		});
		await req1Started.promise;
		const firstFinished = await Promise.race([
			Promise.resolve(reqA).then((res) => ({ active: reqB, dup: res })),
			Promise.resolve(reqB).then((res) => ({ active: reqA, dup: res })),
		]);
		expect(firstFinished.dup.status).toBe(409);
		expect(calls).toBe(1);

		const syncMismatch = await app.request("/race", {
			method: "POST",
			headers: { "Idempotency-Key": "burst-1" },
			body: "different",
		});
		expect(syncMismatch.status).toBe(422);
		expect(calls).toBe(1);

		// Advance past inFlightTtlSeconds so request 1 becomes stale while still suspended.
		vi.advanceTimersByTime(6 * 1000);
		const req2Promise = app.request("/race", {
			method: "POST",
			headers: { "Idempotency-Key": "burst-1" },
			body: "same",
		});
		await req2Started.promise;

		// Stale request 1 finishes BEFORE request 2 finishes; must NOT clobber request 2's active lock.
		req1Gate.resolve();
		await firstFinished.active;

		const duringReq2 = await app.request("/race", {
			method: "POST",
			headers: { "Idempotency-Key": "burst-1" },
			body: "same",
		});
		expect(duringReq2.status).toBe(409);

		// Finish request 2 and assert its 201 result wins replay.
		req2Gate.resolve();
		const res2 = await req2Promise;
		expect(res2.status).toBe(201);

		const replay = await app.request("/race", {
			method: "POST",
			headers: { "Idempotency-Key": "burst-1" },
			body: "same",
		});
		expect(replay.status).toBe(201);
		expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
		expect(await replay.json()).toEqual({ winner: 2 });
	});

	test("binds query string into fingerprint (422 on mismatch) and excludes 401/403/404/408/429 from cache", async () => {
		const store = new InMemoryKeyValueStore();
		const app = new Hono();
		let calls = 0;

		app.use("*", new IdempotencyKeys(store).use);
		app.post("/items", async (c) => {
			calls += 1;
			const statusParam = Number(c.req.query("status") ?? "200");
			const payload = await c.req.text();
			return new Response(`${statusParam}:${calls}:${payload}`, { status: statusParam });
		});

		const first = await app.request("/items?dryRun=true", {
			method: "POST",
			headers: { "Idempotency-Key": "q-1" },
			body: "same",
		});
		expect(first.status).toBe(200);

		const diffQuery = await app.request("/items?dryRun=false", {
			method: "POST",
			headers: { "Idempotency-Key": "q-1" },
			body: "same",
		});
		expect(diffQuery.status).toBe(422);
		expect(calls).toBe(1);

		// Transient error statuses are not cached and release lock; permanent client errors (400, 422) are cached.
		for (const statusCode of [401, 403, 404, 408, 429]) {
			const r1 = await app.request(`/items?status=${statusCode}`, {
				method: "POST",
				headers: { "Idempotency-Key": `s-${statusCode}` },
				body: "x",
			});
			const r2 = await app.request(`/items?status=${statusCode}`, {
				method: "POST",
				headers: { "Idempotency-Key": `s-${statusCode}` },
				body: "x",
			});
			expect(r1.status).toBe(statusCode);
			expect(r2.status).toBe(statusCode);
			expect(r2.headers.get("Idempotency-Replayed")).toBeNull();
		}

		for (const cachedStatus of [400, 422]) {
			const c1 = await app.request(`/items?status=${cachedStatus}`, {
				method: "POST",
				headers: { "Idempotency-Key": `c-${cachedStatus}` },
				body: "x",
			});
			const c2 = await app.request(`/items?status=${cachedStatus}`, {
				method: "POST",
				headers: { "Idempotency-Key": `c-${cachedStatus}` },
				body: "x",
			});
			expect(c1.status).toBe(cachedStatus);
			expect(c2.status).toBe(cachedStatus);
			expect(c2.headers.get("Idempotency-Replayed")).toBe("true");
		}
	});

	test("preserves Content-Encoding & upstream c.header, strips sensitive/Connection headers, skips cloning SSE/oversized, and survives store.set failure", async () => {
		const inner = new InMemoryKeyValueStore();
		let failNextSet = false;
		class FlakyStore extends KeyValueStore {
			async get(key: string): Promise<string | null> {
				return inner.get(key);
			}
			async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
				if (failNextSet) {
					failNextSet = false;
					throw new Error("KV write timeout");
				}
				return inner.set(key, value, ttlSeconds);
			}
			async delete(key: string): Promise<void> {
				return inner.delete(key);
			}
		}

		const app = new Hono();
		let requestCounter = 0;
		app.use("*", async (c, next) => {
			requestCounter += 1;
			c.header("X-Request-Id", `req-${requestCounter}`);
			await next();
		});
		app.use("*", new IdempotencyKeys(new FlakyStore(), { maxResponseBodyBytes: 64 }).use);

		app.post("/encoded", () => {
			const encoded = new Uint8Array([0x1f, 0x8b, 0x08, 0x00]);
			return new Response(encoded, {
				status: 200,
				headers: {
					"Content-Encoding": "gzip",
					"Content-Type": "application/json",
					"Clear-Site-Data": '"cookies"',
					"WWW-Authenticate": "Bearer",
					"Set-Cookie2": "legacy=1",
					Connection: "X-Custom-Hop, Keep-Alive",
					"X-Custom-Hop": "secret-hop",
					"X-Safe": "kept",
				},
			});
		});

		let cloneSpyCalls = 0;
		app.post("/oversized-header", () => {
			const res = new Response("1234", {
				status: 200,
				headers: { "Content-Length": "99999" },
			});
			const originalClone = res.clone.bind(res);
			res.clone = () => {
				cloneSpyCalls += 1;
				return originalClone();
			};
			return res;
		});

		let sseCloneCalls = 0;
		app.post("/sse", () => {
			const res = new Response("data: hi\n\n", {
				status: 200,
				headers: { "Content-Type": "text/event-stream; charset=utf-8" },
			});
			const originalClone = res.clone.bind(res);
			res.clone = () => {
				sseCloneCalls += 1;
				return originalClone();
			};
			return res;
		});

		let flakyCalls = 0;
		app.post("/flaky", (c) => {
			flakyCalls += 1;
			failNextSet = flakyCalls === 1;
			return c.json({ ok: true, flakyCalls }, 201);
		});

		await app.request("/encoded", {
			method: "POST",
			headers: { "Idempotency-Key": "enc-1" },
		});
		const encReplay = await app.request("/encoded", {
			method: "POST",
			headers: { "Idempotency-Key": "enc-1" },
		});
		expect(encReplay.status).toBe(200);
		expect(encReplay.headers.get("Idempotency-Replayed")).toBe("true");
		expect(encReplay.headers.get("Content-Encoding")).toBe("gzip");
		expect(encReplay.headers.get("X-Request-Id")).toBe("req-2");
		expect(encReplay.headers.get("X-Safe")).toBe("kept");
		expect(encReplay.headers.get("Clear-Site-Data")).toBeNull();
		expect(encReplay.headers.get("WWW-Authenticate")).toBeNull();
		expect(encReplay.headers.get("Set-Cookie2")).toBeNull();
		expect(encReplay.headers.get("X-Custom-Hop")).toBeNull();
		expect(new Uint8Array(await encReplay.arrayBuffer())).toEqual(
			new Uint8Array([0x1f, 0x8b, 0x08, 0x00]),
		);

		const bigRes = await app.request("/oversized-header", {
			method: "POST",
			headers: { "Idempotency-Key": "hdr-big" },
		});
		expect(bigRes.status).toBe(200);
		expect(cloneSpyCalls).toBe(0);

		const sseRes = await app.request("/sse", {
			method: "POST",
			headers: { "Idempotency-Key": "sse-1" },
		});
		expect(sseRes.status).toBe(200);
		expect(sseCloneCalls).toBe(0);

		const flakyFirst = await app.request("/flaky", {
			method: "POST",
			headers: { "Idempotency-Key": "flaky-1" },
		});
		expect(failNextSet).toBe(false);
		expect(flakyFirst.status).toBe(201);
		expect(await flakyFirst.json()).toEqual({ ok: true, flakyCalls: 1 });

		// Lock was released after commit error, so next call succeeds cleanly rather than 409.
		const flakySecond = await app.request("/flaky", {
			method: "POST",
			headers: { "Idempotency-Key": "flaky-1" },
		});
		expect(flakySecond.status).toBe(201);
		expect(await flakySecond.json()).toEqual({ ok: true, flakyCalls: 2 });
	});

	test("hashes Hono bodyCache deterministically across multipart/form-data and preserves downstream reads", async () => {
		const store = new InMemoryKeyValueStore();
		const app = new Hono();
		let calls = 0;

		app.use("/form/*", async (c, next) => {
			await c.req.parseBody();
			await next();
		});
		app.use("/form/*", new IdempotencyKeys(store, { maxRequestBodyBytes: 64 }).use);
		app.post("/form/upload", async (c) => {
			calls += 1;
			const fd = await c.req.formData();
			const buf = await c.req.arrayBuffer();
			const file = fd.get("doc");
			const text = file instanceof File ? await file.text() : "";
			return c.json({
				calls,
				title: fd.get("title"),
				fileText: text,
				bufSize: buf.byteLength,
			});
		});

		const makeForm = (title: string, fileContent: string) => {
			const fd = new FormData();
			fd.append("title", title);
			fd.append("doc", new File([fileContent], "note.txt", { type: "text/plain" }));
			return fd;
		};

		const first = await app.request("/form/upload", {
			method: "POST",
			headers: { "Idempotency-Key": "upload-1" },
			body: makeForm("hello", "abc"),
		});
		expect(first.status).toBe(200);
		const firstJson = await first.json();
		expect(firstJson).toMatchObject({ calls: 1, title: "hello", fileText: "abc" });

		// Fresh FormData generates a brand-new multipart boundary; replay must still match 200!
		const replay = await app.request("/form/upload", {
			method: "POST",
			headers: { "Idempotency-Key": "upload-1" },
			body: makeForm("hello", "abc"),
		});
		expect(replay.status).toBe(200);
		expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
		expect(await replay.json()).toEqual(firstJson);
		expect(calls).toBe(1);

		const mismatch = await app.request("/form/upload", {
			method: "POST",
			headers: { "Idempotency-Key": "upload-1" },
			body: makeForm("hello", "xyz"),
		});
		expect(mismatch.status).toBe(422);

		const tooLarge = await app.request("/form/upload", {
			method: "POST",
			headers: { "Idempotency-Key": "upload-big" },
			body: makeForm("hello", "x".repeat(80)),
		});
		expect(tooLarge.status).toBe(413);
	});
});
