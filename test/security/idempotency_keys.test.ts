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
});
