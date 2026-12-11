/**
 * `KeyValueStore` backed by `KeyValueDurableObject`: each key is routed to its
 * own Durable Object (`idFromName(key)`), so reads after writes are strongly
 * consistent and `consumeFixedWindow` checks and increments atomically. Use it
 * for `RateLimiter` on Cloudflare Workers, where `CloudflareKVStore` is
 * eventually consistent and rejects more than one write per second to the same
 * key.
 *
 * Every operation is one request to a Durable Object, so prefer
 * `CloudflareKVStore` or `CloudflareCacheStore` for read-heavy data that does
 * not need strong consistency.
 */
import { assertValidWindowSeconds } from "../kv/fixed_window_state.js";
import type { AtomicFixedWindowCounter, FixedWindowConsumeResult } from "../kv/key_value_store.js";
import { KeyValueStore } from "../kv/key_value_store.js";

const isConsumeResult = (value: unknown): value is FixedWindowConsumeResult =>
	typeof value === "object" &&
	value !== null &&
	"allowed" in value &&
	"count" in value &&
	"resetAt" in value &&
	typeof value.allowed === "boolean" &&
	typeof value.count === "number" &&
	typeof value.resetAt === "number";

const isGetResult = (value: unknown): value is { value: string | null } =>
	typeof value === "object" &&
	value !== null &&
	"value" in value &&
	(value.value === null || typeof value.value === "string");

export class DurableObjectKeyValueStore extends KeyValueStore implements AtomicFixedWindowCounter {
	constructor(private readonly namespace: DurableObjectNamespace) {
		super();
	}

	async get(key: string): Promise<string | null> {
		const body = await this.call(key, "get", {});
		if (!isGetResult(body)) throw new Error("DurableObjectKeyValueStore: invalid get response");
		return body.value;
	}

	async set(key: string, value: string, ttlSeconds?: number): Promise<void> {
		await this.call(key, "set", { value, ttlSeconds });
	}

	async delete(key: string): Promise<void> {
		await this.call(key, "delete", {});
	}

	async consumeFixedWindow(
		key: string,
		limit: number,
		windowSeconds: number,
	): Promise<FixedWindowConsumeResult> {
		/**
		 * Validate the window here so a bad value throws the same `RangeError` as the
		 * other stores, and send a non-finite `limit` (which JSON cannot carry) as 0:
		 * both deny the attempt.
		 */
		assertValidWindowSeconds(windowSeconds);
		const body = await this.call(key, "consume-fixed-window", {
			limit: Number.isFinite(limit) ? limit : 0,
			windowSeconds,
		});
		if (!isConsumeResult(body)) {
			throw new Error("DurableObjectKeyValueStore: invalid consumeFixedWindow response");
		}
		return body;
	}

	/** Sends one operation to the key's Durable Object and returns the parsed JSON body (`null` for 204). */
	private async call(key: string, operation: string, payload: object): Promise<unknown> {
		const stub = this.namespace.get(this.namespace.idFromName(key));
		const response = await stub.fetch(`https://key-value/${operation}`, {
			method: "POST",
			headers: { "Content-Type": "application/json" },
			body: JSON.stringify(payload),
		});
		if (!response.ok) {
			throw new Error(
				`DurableObjectKeyValueStore: ${operation} failed (${response.status}): ${await response.text()}`,
			);
		}
		if (response.status === 204) return null;
		const body: unknown = await response.json();
		return body;
	}
}
