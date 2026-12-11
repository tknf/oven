/**
 * Integration test running `DurableObjectKeyValueStore` + `KeyValueDurableObject`
 * against real workerd Durable Objects (docs/testing.md L3; `env.KEY_VALUE` comes
 * from the `wrangler.jsonc` binding, and the class is exported from `main`, see
 * `test/workers/test_worker.ts`). Real timers throughout.
 */
import { env } from "cloudflare:workers";
import { describe, expect, test } from "vite-plus/test";
import { DurableObjectKeyValueStore } from "../../src/cloudflare/durable_object_key_value_store.js";
import { isAtomicFixedWindowCounter } from "../../src/kv/key_value_store.js";
import { RateLimiter } from "../../src/security/rate_limiter.js";

const uniqueKey = (name: string): string => `${name}:${crypto.randomUUID()}`;

describe("DurableObjectKeyValueStore (real Durable Objects)", () => {
	test("get returns what set stored, and delete removes it", async () => {
		const store = new DurableObjectKeyValueStore(env.KEY_VALUE);
		const key = uniqueKey("roundtrip");

		expect(await store.get(key)).toBeNull();
		await store.set(key, "value");
		expect(await store.get(key)).toBe("value");
		await store.delete(key);
		expect(await store.get(key)).toBeNull();
	});

	test("an entry is no longer returned after its TTL", async () => {
		const store = new DurableObjectKeyValueStore(env.KEY_VALUE);
		const key = uniqueKey("ttl");

		await store.set(key, "short", 0.05);
		await new Promise((resolve) => setTimeout(resolve, 100));
		expect(await store.get(key)).toBeNull();
	});

	test("is an AtomicFixedWindowCounter", () => {
		expect(isAtomicFixedWindowCounter(new DurableObjectKeyValueStore(env.KEY_VALUE))).toBe(true);
	});

	test("concurrent consumes never allow more than the limit", async () => {
		const limiter = new RateLimiter(new DurableObjectKeyValueStore(env.KEY_VALUE));
		const key = uniqueKey("concurrent");

		const results = await Promise.all(
			Array.from({ length: 20 }, () => limiter.attempt(key, 5, 60)),
		);

		expect(results.filter((result) => result.allowed)).toHaveLength(5);
		expect(Math.max(...results.map((result) => result.count))).toBe(5);
		expect(await limiter.isLimited(key, 5, 60)).toBe(true);
		await limiter.reset(key);
		expect(await limiter.isLimited(key, 5, 60)).toBe(false);
	});

	test("a non-finite limit denies the attempt and an invalid window throws", async () => {
		const store = new DurableObjectKeyValueStore(env.KEY_VALUE);
		const key = uniqueKey("invalid");

		expect(await store.consumeFixedWindow(key, Number.POSITIVE_INFINITY, 60)).toMatchObject({
			allowed: false,
			count: 0,
		});
		await expect(store.consumeFixedWindow(key, 5, 0)).rejects.toThrow(RangeError);
	});
});
