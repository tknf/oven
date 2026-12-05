/**
 * Integration test running `RateLimiter` + `CloudflareKVStore` against real workerd KV
 * (docs/testing.md L3). Focuses on the path that was the root cause of a production 500 —
 * that `consume` -> `set` does not throw when, mid-window, the remaining TTL passed to
 * `KeyValueStore.set` drops below 60 seconds (a regression test for the 60-second clamp in
 * `cloudflare_kv_store.ts`, following the same style as `test/workers/cloudflare_kv_store.test.ts`).
 */
import { env } from "cloudflare:workers";
import { Hono } from "hono";
import { describe, expect, test } from "vite-plus/test";
import { CloudflareKVStore } from "../../src/cloudflare/cloudflare_kv_store.js";
import { rateLimit } from "../../src/security/rate_limit.js";
import { normalizeRateLimitKey, RateLimiter } from "../../src/security/rate_limiter.js";

describe("RateLimiter (real KV)", () => {
	test("further consumes are rejected once the limit is reached", async () => {
		const limiter = new RateLimiter(new CloudflareKVStore(env.KV));
		const key = "oven:rate-limiter:limit-reached";

		expect(await limiter.consume(key, 2, 30)).toBe(true);
		expect(await limiter.consume(key, 2, 30)).toBe(true);
		expect(await limiter.consume(key, 2, 30)).toBe(false);
	});

	test("isLimited probes the threshold without consuming an attempt", async () => {
		const limiter = new RateLimiter(new CloudflareKVStore(env.KV));
		const key = "oven:rate-limiter:is-limited";

		expect(await limiter.isLimited(key, 2, 30)).toBe(false);
		expect(await limiter.consume(key, 2, 30)).toBe(true);
		const afterFirstConsume = await env.KV.get(key);

		expect(await limiter.isLimited(key, 2, 1)).toBe(false);
		expect(await env.KV.get(key)).toBe(afterFirstConsume);

		expect(await limiter.consume(key, 2, 30)).toBe(true);
		const atLimit = await env.KV.get(key);
		expect(await limiter.isLimited(key, 2, 3_600)).toBe(true);
		expect(await limiter.isLimited(key, 2, 1)).toBe(true);
		expect(await env.KV.get(key)).toBe(atLimit);
		expect(await limiter.consume(key, 2, 30)).toBe(false);
	});

	test("consecutive consumes within the window succeed without throwing even when windowSeconds is under 60 (regression for the production 500)", async () => {
		const limiter = new RateLimiter(new CloudflareKVStore(env.KV));
		const key = "oven:rate-limiter:short-window";

		/**
		 * Setting windowSeconds=5 seconds means the `ttlSeconds` that `consume` passes to
		 * `KeyValueStore.set` (equal to `windowSeconds` itself on the first call, then the
		 * remaining seconds until `resetAt` afterward) is always under 60 seconds. If the
		 * 60-second clamp in `CloudflareKVStore` weren't working, one of these calls would
		 * have hit a KV-side constraint violation and made put throw.
		 */
		for (let i = 0; i < 5; i++) {
			await expect(limiter.consume(key, 10, 5)).resolves.toBe(true);
		}
	});

	test("calling reset immediately clears the counter, allowing consume again", async () => {
		const limiter = new RateLimiter(new CloudflareKVStore(env.KV));
		const key = "oven:rate-limiter:reset";

		expect(await limiter.consume(key, 1, 30)).toBe(true);
		expect(await limiter.consume(key, 1, 30)).toBe(false);

		await limiter.reset(key);

		expect(await limiter.consume(key, 1, 30)).toBe(true);
	});

	test("rateLimit middleware, normalizeRateLimitKey, and attempt work end-to-end in workerd", async () => {
		const limiter = new RateLimiter(new CloudflareKVStore(env.KV));
		const normalized = await normalizeRateLimitKey(["203.0.113.10", "alice@example.com"], {
			prefix: "wrk-attempt",
		});
		const firstAttempt = await limiter.attempt(normalized, 2, 60);
		expect(firstAttempt.allowed).toBe(true);
		expect(firstAttempt.limit).toBe(2);
		expect(firstAttempt.remaining).toBe(1);
		expect(firstAttempt.count).toBe(1);

		const app = new Hono()
			.use(
				rateLimit({
					limiter,
					prefix: "wrk-mw",
					keys: (c) => ["tenant-a", c.req.header("CF-Connecting-IP") ?? "unknown"],
					limit: 2,
					windowSeconds: 60,
				}),
			)
			.get("/ping", (c) => c.text("pong"));

		expect(
			(await app.request("/ping", { headers: { "CF-Connecting-IP": "1.2.3.4" } })).status,
		).toBe(200);
		expect(
			(await app.request("/ping", { headers: { "CF-Connecting-IP": "1.2.3.4" } })).status,
		).toBe(200);
		const limited = await app.request("/ping", { headers: { "CF-Connecting-IP": "1.2.3.4" } });
		expect(limited.status).toBe(429);
		expect(Number(limited.headers.get("Retry-After"))).toBeGreaterThanOrEqual(1);
	});
});
