/**
 * Integration test running `IdempotencyKeys` + `CloudflareKVStore` inside real
 * Cloudflare `workerd` (docs/testing.md L3): verifies response replay,
 * synchronous `409` in-flight conflicts, query/payload `422` mismatches, and
 * deterministic `multipart/form-data` replay after upstream `parseBody()`.
 */
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, test } from "vite-plus/test";
import { CloudflareKVStore } from "../../src/cloudflare/cloudflare_kv_store.js";
import { IdempotencyKeys } from "../../src/security/idempotency_keys.js";

describe("IdempotencyKeys (real workerd KV)", () => {
	test("replays completed responses, enforces 409/422, and handles multipart FormData", async () => {
		const idempotency = new IdempotencyKeys(new CloudflareKVStore(env.KV), {
			prefix: "oven:idem:",
		});
		let calls = 0;

		let releaseSlow = () => {};
		const slowGate = new Promise<void>((resolve) => {
			releaseSlow = resolve;
		});
		let slowStartedResolve = () => {};
		const slowStarted = new Promise<void>((resolve) => {
			slowStartedResolve = resolve;
		});

		const app = new Hono();
		app.use("/form/*", async (c, next) => {
			await c.req.parseBody();
			await next();
		});
		app.use("*", idempotency.use);
		app.post("/orders", async (c) => {
			calls += 1;
			const body = await c.req.json<{ amount: number }>();
			return c.json({ calls, amount: body.amount, dryRun: c.req.query("dryRun") ?? null }, 201);
		});
		app.post("/slow", async (c) => {
			calls += 1;
			slowStartedResolve();
			await slowGate;
			return c.json({ slow: true, calls });
		});
		app.post("/form/upload", async (c) => {
			calls += 1;
			const fd = await c.req.formData();
			return c.json({ calls, note: fd.get("note") });
		});

		const first = await app.request("/orders?dryRun=false", {
			method: "POST",
			headers: { "Idempotency-Key": "wrk-1", "Content-Type": "application/json" },
			body: JSON.stringify({ amount: 250 }),
		});
		expect(first.status).toBe(201);
		expect(await first.json()).toEqual({ calls: 1, amount: 250, dryRun: "false" });

		const replay = await app.request("/orders?dryRun=false", {
			method: "POST",
			headers: { "Idempotency-Key": "wrk-1", "Content-Type": "application/json" },
			body: JSON.stringify({ amount: 250 }),
		});
		expect(replay.status).toBe(201);
		expect(replay.headers.get("Idempotency-Replayed")).toBe("true");
		expect(await replay.json()).toEqual({ calls: 1, amount: 250, dryRun: "false" });

		const queryMismatch = await app.request("/orders?dryRun=true", {
			method: "POST",
			headers: { "Idempotency-Key": "wrk-1", "Content-Type": "application/json" },
			body: JSON.stringify({ amount: 250 }),
		});
		expect(queryMismatch.status).toBe(422);

		const slowPromise = app.request("/slow", {
			method: "POST",
			headers: { "Idempotency-Key": "wrk-slow" },
			body: "x",
		});
		await slowStarted;
		const conflict = await app.request("/slow", {
			method: "POST",
			headers: { "Idempotency-Key": "wrk-slow" },
			body: "x",
		});
		expect(conflict.status).toBe(409);
		releaseSlow();
		expect((await slowPromise).status).toBe(200);

		const makeForm = (note: string) => {
			const fd = new FormData();
			fd.append("note", note);
			fd.append("file", new File(["data"], "a.txt", { type: "text/plain" }));
			return fd;
		};
		const f1 = await app.request("/form/upload", {
			method: "POST",
			headers: { "Idempotency-Key": "wrk-form" },
			body: makeForm("ok"),
		});
		const f2 = await app.request("/form/upload", {
			method: "POST",
			headers: { "Idempotency-Key": "wrk-form" },
			body: makeForm("ok"),
		});
		expect(f1.status).toBe(200);
		expect(f2.status).toBe(200);
		expect(f2.headers.get("Idempotency-Replayed")).toBe("true");
	});
});
