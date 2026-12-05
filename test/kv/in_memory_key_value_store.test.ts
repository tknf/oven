/**
 * Verifies `InMemoryKeyValueStore` (a `KeyValueStore` implementation for
 * development and testing): set/get round-trips, TTL expiry, overwrite,
 * and delete (docs/testing.md L1).
 */
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { InMemoryKeyValueStore } from "../../src/kv/in_memory_key_value_store.js";

describe("InMemoryKeyValueStore", () => {
	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
	});

	afterEach(() => {
		vi.useRealTimers();
	});

	test("a value set can be retrieved with get", async () => {
		const store = new InMemoryKeyValueStore();

		await store.set("key", "value");

		await expect(store.get("key")).resolves.toBe("value");
	});

	test("a nonexistent key returns null", async () => {
		const store = new InMemoryKeyValueStore();

		await expect(store.get("missing")).resolves.toBeNull();
	});

	test("get succeeds before ttlSeconds elapses", async () => {
		const store = new InMemoryKeyValueStore();

		await store.set("key", "value", 60);
		vi.advanceTimersByTime(59_000);

		await expect(store.get("key")).resolves.toBe("value");
	});

	test("after ttlSeconds elapses, returns null and removes the entry", async () => {
		const store = new InMemoryKeyValueStore();

		await store.set("key", "value", 60);
		vi.advanceTimersByTime(60_000);

		await expect(store.get("key")).resolves.toBeNull();
	});

	test("set on the same key overwrites the value", async () => {
		const store = new InMemoryKeyValueStore();

		await store.set("key", "first");
		await store.set("key", "second");

		await expect(store.get("key")).resolves.toBe("second");
	});

	test("a deleted key returns null from get", async () => {
		const store = new InMemoryKeyValueStore();

		await store.set("key", "value");
		await store.delete("key");

		await expect(store.get("key")).resolves.toBeNull();
	});

	describe("consumeFixedWindow", () => {
		test("increments up to limit, then leaves count and expiry unchanged", async () => {
			const store = new InMemoryKeyValueStore();
			const nowSeconds = Math.floor(Date.now() / 1000);

			const first = await store.consumeFixedWindow("bucket", 2, 60);
			const second = await store.consumeFixedWindow("bucket", 2, 60);
			const third = await store.consumeFixedWindow("bucket", 2, 60);

			expect(first).toEqual({ allowed: true, count: 1, resetAt: nowSeconds + 60 });
			expect(second).toEqual({ allowed: true, count: 2, resetAt: nowSeconds + 60 });
			expect(third).toEqual({ allowed: false, count: 2, resetAt: nowSeconds + 60 });
			expect(JSON.parse((await store.get("bucket")) ?? "{}")).toEqual({
				count: 2,
				resetAt: nowSeconds + 60,
			});
		});

		test("starts a new window after windowSeconds elapses and recovers from corrupt data", async () => {
			const store = new InMemoryKeyValueStore();
			await store.set("corrupt", "not json", 60);

			const recovered = await store.consumeFixedWindow("corrupt", 2, 60);
			expect(recovered.allowed).toBe(true);
			expect(recovered.count).toBe(1);

			await store.consumeFixedWindow("corrupt", 2, 60);
			await expect(store.consumeFixedWindow("corrupt", 2, 60)).resolves.toMatchObject({
				allowed: false,
				count: 2,
			});

			vi.advanceTimersByTime(60_000);
			const nextWindow = await store.consumeFixedWindow("corrupt", 2, 60);
			expect(nextWindow.allowed).toBe(true);
			expect(nextWindow.count).toBe(1);
		});

		test("non-positive limits reject without mutating state and concurrent bursts obey limit", async () => {
			const store = new InMemoryKeyValueStore();

			await expect(store.consumeFixedWindow("zero", 0, 60)).resolves.toMatchObject({
				allowed: false,
				count: 0,
			});
			expect(await store.get("zero")).toBeNull();

			const results = await Promise.all(
				Array.from({ length: 10 }, () => store.consumeFixedWindow("burst", 3, 60)),
			);
			const allowedCounts = results
				.filter((result) => result.allowed)
				.map((result) => result.count)
				.sort((a, b) => a - b);
			expect(allowedCounts).toEqual([1, 2, 3]);
			expect(results.filter((result) => !result.allowed)).toHaveLength(7);
		});
	});
});
