/**
 * Durable Object backing `DurableObjectKeyValueStore`. Each instance holds the
 * value of one key (the store routes a key to `idFromName(key)`), so every
 * operation on a key runs in one place and in order.
 *
 * The entry is persisted in the object's storage, so it survives eviction.
 * Workers runtime input gates keep other requests to the same object from
 * running between the `get` and the `put` of one request, which makes
 * `consume-fixed-window` an atomic check-and-increment. An alarm at the
 * entry's expiry deletes it.
 *
 * Like `BroadcasterDurableObject`, it implements the `DurableObject` interface
 * rather than extending the `cloudflare:workers` base class, so the module
 * stays importable from Node. Export it from the Worker's main module and bind
 * it in the Wrangler configuration (see `docs/cloudflare.md`).
 */
import {
	assertValidWindowSeconds,
	clampRateLimitCeiling,
	parseFixedWindowState,
} from "../kv/fixed_window_state.js";
import type { FixedWindowConsumeResult } from "../kv/key_value_store.js";

type StoredEntry = { value: string; expiresAt: number | null };

const ENTRY_KEY = "entry";

const isStoredEntry = (value: unknown): value is StoredEntry =>
	typeof value === "object" &&
	value !== null &&
	"value" in value &&
	"expiresAt" in value &&
	typeof value.value === "string" &&
	(value.expiresAt === null || typeof value.expiresAt === "number");

/** Reads a numeric field of an untrusted JSON body, or `undefined`. */
const numberField = (body: unknown, key: string): number | undefined => {
	if (typeof body !== "object" || body === null) return undefined;
	const field: unknown = Reflect.get(body, key);
	return typeof field === "number" ? field : undefined;
};

const json = (body: unknown): Response =>
	new Response(JSON.stringify(body), { headers: { "Content-Type": "application/json" } });

export class KeyValueDurableObject implements DurableObject {
	constructor(private readonly state: DurableObjectState) {}

	async fetch(request: Request): Promise<Response> {
		if (request.method !== "POST") return new Response("Method Not Allowed", { status: 405 });
		const body: unknown = await request.json().catch(() => null);
		switch (new URL(request.url).pathname) {
			case "/get":
				return json({ value: (await this.read())?.value ?? null });
			case "/set":
				return this.handleSet(body);
			case "/delete":
				await this.state.storage.deleteAll();
				return new Response(null, { status: 204 });
			case "/consume-fixed-window":
				return this.handleConsume(body);
			default:
				return new Response("Not Found", { status: 404 });
		}
	}

	/** Deletes the entry once it has expired (an alarm can fire early or be left from an older entry). */
	async alarm(): Promise<void> {
		const entry = await this.state.storage.get(ENTRY_KEY);
		if (!isStoredEntry(entry) || (entry.expiresAt !== null && entry.expiresAt <= Date.now())) {
			await this.state.storage.deleteAll();
		}
	}

	/** Returns the unexpired entry, or `null`. */
	private async read(): Promise<StoredEntry | null> {
		const entry = await this.state.storage.get(ENTRY_KEY);
		if (!isStoredEntry(entry)) return null;
		if (entry.expiresAt !== null && entry.expiresAt <= Date.now()) return null;
		return entry;
	}

	private async write(entry: StoredEntry): Promise<void> {
		await this.state.storage.put(ENTRY_KEY, entry);
		if (entry.expiresAt === null) {
			await this.state.storage.deleteAlarm();
		} else {
			await this.state.storage.setAlarm(entry.expiresAt);
		}
	}

	private async handleSet(body: unknown): Promise<Response> {
		if (
			typeof body !== "object" ||
			body === null ||
			!("value" in body) ||
			typeof body.value !== "string"
		) {
			return new Response("Invalid set request", { status: 400 });
		}
		const ttlSeconds = numberField(body, "ttlSeconds");
		const expiresAt = ttlSeconds === undefined ? null : Date.now() + ttlSeconds * 1000;
		await this.write({ value: body.value, expiresAt });
		return new Response(null, { status: 204 });
	}

	private async handleConsume(body: unknown): Promise<Response> {
		const limit = numberField(body, "limit");
		const windowSeconds = numberField(body, "windowSeconds");
		if (limit === undefined || windowSeconds === undefined) {
			return new Response("Invalid consume request", { status: 400 });
		}
		let windowSec: number;
		try {
			windowSec = assertValidWindowSeconds(windowSeconds);
		} catch (error) {
			return new Response(error instanceof Error ? error.message : "Invalid window", {
				status: 400,
			});
		}
		const nowSeconds = Math.floor(Date.now() / 1000);
		const entry = await this.read();
		const state = entry === null ? null : parseFixedWindowState(entry.value);
		const active = state !== null && state.resetAt > nowSeconds ? state : null;

		if (!Number.isFinite(limit) || limit <= 0) {
			return json({
				allowed: false,
				count: active?.count ?? 0,
				resetAt: active?.resetAt ?? nowSeconds,
			} satisfies FixedWindowConsumeResult);
		}
		if (active !== null && active.count >= clampRateLimitCeiling(limit)) {
			return json({
				allowed: false,
				count: active.count,
				resetAt: active.resetAt,
			} satisfies FixedWindowConsumeResult);
		}

		const count = (active?.count ?? 0) + 1;
		const resetAt = active?.resetAt ?? nowSeconds + windowSec;
		await this.write({
			value: JSON.stringify({ count, resetAt }),
			expiresAt: active === null ? resetAt * 1000 : (entry?.expiresAt ?? resetAt * 1000),
		});
		return json({ allowed: true, count, resetAt } satisfies FixedWindowConsumeResult);
	}
}
