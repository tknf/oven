/**
 * Verifies the `rateLimit` Hono middleware (`@tknf/oven/security`), including
 * composite key hashing (`normalizeRateLimitKey`), empty/oversized/traversal
 * key safety across filesystem and SQL stores, eager option validation,
 * custom `onLimited` responses, and atomic concurrent request enforcement.
 */
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createClient } from "@libsql/client";
import { PGlite } from "@electric-sql/pglite";
import { drizzle as drizzleLibsql } from "drizzle-orm/libsql";
import { drizzle as drizzlePg } from "drizzle-orm/pglite";
import { bigint, pgTable, text as pgText } from "drizzle-orm/pg-core";
import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { MAX_WINDOW_SECONDS } from "../../src/kv/fixed_window_state.js";
import { InMemoryKeyValueStore } from "../../src/kv/in_memory_key_value_store.js";
import type { PgKeyValueRecordTable } from "../../src/kv/pg_database_key_value_store.js";
import { PgDatabaseKeyValueStore } from "../../src/kv/pg_database_key_value_store.js";
import type { SQLiteKeyValueRecordTable } from "../../src/kv/sqlite_database_key_value_store.js";
import { SQLiteDatabaseKeyValueStore } from "../../src/kv/sqlite_database_key_value_store.js";
import { FileKeyValueStore } from "../../src/node/file_key_value_store.js";
import { rateLimit } from "../../src/security/rate_limit.js";
import { normalizeRateLimitKey, RateLimiter } from "../../src/security/rate_limiter.js";

const sqliteEntriesTable = sqliteTable("kv_entries", {
	key: text("key").primaryKey(),
	value: text("value").notNull(),
	expiresAt: integer("expires_at"),
}) satisfies SQLiteKeyValueRecordTable;

const pgEntriesTable = pgTable("kv_entries", {
	key: pgText("key").primaryKey(),
	value: pgText("value").notNull(),
	expiresAt: bigint("expires_at", { mode: "number" }),
}) satisfies PgKeyValueRecordTable;

describe("rateLimit middleware", () => {
	let tempDirs: string[] = [];

	beforeEach(() => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-05T00:00:00.000Z"));
	});

	afterEach(async () => {
		vi.useRealTimers();
		for (const dir of tempDirs) {
			await rm(dir, { recursive: true, force: true });
		}
		tempDirs = [];
	});

	test("validates limit, windowSeconds, and prefix eagerly at creation time", () => {
		const limiter = new RateLimiter(new InMemoryKeyValueStore());
		const keys = () => "user:1";

		for (const badLimit of [0, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY]) {
			expect(() => rateLimit({ limiter, keys, limit: badLimit, windowSeconds: 60 })).toThrow(
				RangeError,
			);
		}

		for (const badWindow of [
			0,
			-10,
			0.5,
			Number.NaN,
			Number.POSITIVE_INFINITY,
			MAX_WINDOW_SECONDS + 1,
		]) {
			expect(() => rateLimit({ limiter, keys, limit: 5, windowSeconds: badWindow })).toThrow(
				RangeError,
			);
		}

		for (const badPrefix of ["", ".", "..", "a/b", "bad prefix", "a".repeat(65), ":".repeat(22)]) {
			expect(() =>
				rateLimit({ limiter, keys, limit: 5, windowSeconds: 60, prefix: badPrefix }),
			).toThrow(RangeError);
		}
	});

	test("allows requests up to limit, returns 429 with Retry-After, and resets after windowSeconds", async () => {
		const limiter = new RateLimiter(new InMemoryKeyValueStore());
		let handlerCalls = 0;
		const app = new Hono()
			.use(
				rateLimit({
					limiter,
					keys: (c) => c.req.header("CF-Connecting-IP") ?? "unknown",
					limit: 2,
					windowSeconds: 60,
				}),
			)
			.get("/resource", (c) => {
				handlerCalls += 1;
				return c.text("ok");
			});

		const makeReq = () =>
			app.request("http://localhost/resource", {
				headers: { "CF-Connecting-IP": "203.0.113.10" },
			});

		expect((await makeReq()).status).toBe(200);
		vi.advanceTimersByTime(15_000);
		expect((await makeReq()).status).toBe(200);

		const limited = await makeReq();
		expect(limited.status).toBe(429);
		expect(await limited.text()).toBe("Too Many Requests");
		expect(limited.headers.get("Retry-After")).toBe("45");
		expect(handlerCalls).toBe(2);

		vi.advanceTimersByTime(45_000);
		expect((await makeReq()).status).toBe(200);
		expect(handlerCalls).toBe(3);
	});

	test("supports composite keys, prevents delimiter collisions, and preserves async form bodies", async () => {
		const limiter = new RateLimiter(new InMemoryKeyValueStore());
		const app = new Hono().post(
			"/login",
			rateLimit({
				limiter,
				keys: async (c) => {
					const body = await c.req.parseBody();
					const email = typeof body.email === "string" ? body.email : "";
					return [c.req.header("CF-Connecting-IP") ?? "unknown", email.trim().toLowerCase()];
				},
				limit: 2,
				windowSeconds: 300,
			}),
			async (c) => {
				const body = await c.req.parseBody();
				return c.json({ email: body.email });
			},
		);

		const postLogin = (ip: string, email: string) =>
			app.request("http://localhost/login", {
				method: "POST",
				headers: { "CF-Connecting-IP": ip },
				body: new URLSearchParams({ email }),
			});

		expect((await postLogin("198.51.100.1", "alice@example.com")).status).toBe(200);
		const second = await postLogin("198.51.100.1", " ALICE@EXAMPLE.COM ");
		expect(second.status).toBe(200);
		expect(await second.json()).toEqual({ email: " ALICE@EXAMPLE.COM " });

		expect((await postLogin("198.51.100.1", "alice@example.com")).status).toBe(429);

		// Different email from same IP or same email from different IP stay unaffected.
		expect((await postLogin("198.51.100.1", "bob@example.com")).status).toBe(200);
		expect((await postLogin("198.51.100.2", "alice@example.com")).status).toBe(200);

		// Tuple boundaries cannot collide via embedded delimiters (`["a:b", "c"]` vs `["a", "b:c"]`).
		expect((await postLogin("a:b", "c")).status).toBe(200);
		expect((await postLogin("a:b", "c")).status).toBe(200);
		expect((await postLogin("a:b", "c")).status).toBe(429);
		expect((await postLogin("a", "b:c")).status).toBe(200);
	});

	test("supports numeric key parts, skips null/undefined keys, and allows manual reset with prefix", async () => {
		const store = new InMemoryKeyValueStore();
		const limiter = new RateLimiter(store);

		const app = new Hono()
			.use(
				"/api/*",
				rateLimit({
					limiter,
					prefix: "api:v1",
					keys: (c) => {
						const tenant = c.req.header("X-Tenant-Id");
						if (!tenant) return null;
						return [Number(tenant), c.req.path];
					},
					limit: 1,
					windowSeconds: 60,
				}),
			)
			.get("/api/ping", (c) => c.text("pong"));

		expect((await app.request("http://localhost/api/ping")).status).toBe(200);
		expect(
			(
				await app.request("http://localhost/api/ping", {
					headers: { "X-Tenant-Id": "42" },
				})
			).status,
		).toBe(200);
		expect(
			(
				await app.request("http://localhost/api/ping", {
					headers: { "X-Tenant-Id": "42" },
				})
			).status,
		).toBe(429);

		await limiter.reset(await normalizeRateLimitKey([42, "/api/ping"], { prefix: "api:v1" }));
		expect(
			(
				await app.request("http://localhost/api/ping", {
					headers: { "X-Tenant-Id": "42" },
				})
			).status,
		).toBe(200);
	});

	test("rejects when keys callback returns an empty array and invokes custom onLimited handler", async () => {
		const limiter = new RateLimiter(new InMemoryKeyValueStore());
		const emptyApp = new Hono()
			.onError((err, c) => c.text(err.message, 500))
			.use(rateLimit({ limiter, keys: () => [], limit: 5, windowSeconds: 60 }))
			.get("/", (c) => c.text("ok"));

		expect((await emptyApp.request("http://localhost/")).status).toBe(500);

		const onLimitedApp = new Hono()
			.use(
				rateLimit({
					limiter,
					keys: () => "user:1",
					limit: 1,
					windowSeconds: 60,
					onLimited: (c, result) =>
						c.json(result, 429, { "X-RateLimit-Limit": String(result.limit) }),
				}),
			)
			.get("/", (c) => c.text("ok"));

		expect((await onLimitedApp.request("http://localhost/")).status).toBe(200);
		vi.advanceTimersByTime(12_000);
		const limited = await onLimitedApp.request("http://localhost/");
		expect(limited.status).toBe(429);
		expect(limited.headers.get("X-RateLimit-Limit")).toBe("1");
		expect(await limited.json()).toEqual({
			allowed: false,
			limit: 1,
			remaining: 0,
			count: 1,
			resetAt: Math.floor(new Date("2026-07-05T00:00:00.000Z").getTime() / 1000) + 60,
			retryAfterSeconds: 48,
		});
	});

	test("handles oversized Unicode and traversal inputs safely across FileKeyValueStore, SQLite, and PGlite", async () => {
		const dir = await mkdtemp(join(tmpdir(), "oven-rate-limit-file-"));
		tempDirs.push(dir);

		const sqliteClient = createClient({ url: ":memory:" });
		await sqliteClient.execute(
			"CREATE TABLE kv_entries (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at INTEGER)",
		);
		const pgClient = new PGlite();
		await pgClient.exec(
			"CREATE TABLE kv_entries (key TEXT PRIMARY KEY, value TEXT NOT NULL, expires_at BIGINT)",
		);

		const nastyInput = `${"../etc/passwd/".repeat(20)}${"🚀あいうえお".repeat(400)}`;
		const stores = [
			new FileKeyValueStore({ directory: dir }),
			new SQLiteDatabaseKeyValueStore(drizzleLibsql(sqliteClient), sqliteEntriesTable),
			new PgDatabaseKeyValueStore(drizzlePg(pgClient), pgEntriesTable),
		];

		try {
			for (const store of stores) {
				const app = new Hono()
					.use(
						rateLimit({
							limiter: new RateLimiter(store),
							keys: async (c) => {
								const body = await c.req.parseBody();
								const user = typeof body.user === "string" ? body.user : "";
								return ["login", user];
							},
							limit: 2,
							windowSeconds: 60,
						}),
					)
					.post("/", (c) => c.text("ok"));

				const sendPost = () =>
					app.request("http://localhost/", {
						method: "POST",
						body: new URLSearchParams({ user: nastyInput }),
					});
				expect((await sendPost()).status).toBe(200);
				expect((await sendPost()).status).toBe(200);
				expect((await sendPost()).status).toBe(429);
			}

			// Concurrent requests against SQLite and PGlite strictly honor the configured limit.
			for (const dbStore of stores.slice(1)) {
				const burstApp = new Hono()
					.use(
						rateLimit({
							limiter: new RateLimiter(dbStore),
							prefix: "burst",
							keys: () => ["203.0.113.9", nastyInput],
							limit: 3,
							windowSeconds: 60,
						}),
					)
					.get("/burst", (c) => c.text("ok"));

				const responses = await Promise.all(
					Array.from({ length: 10 }, async () => await burstApp.request("http://localhost/burst")),
				);
				expect(responses.filter((r) => r.status === 200)).toHaveLength(3);
				expect(responses.filter((r) => r.status === 429)).toHaveLength(7);
			}
		} finally {
			sqliteClient.close();
			await pgClient.close();
		}
	});

	test("keeps quota consumed when downstream handler throws and normalizes empty string keys instead of skipping", async () => {
		const limiter = new RateLimiter(new InMemoryKeyValueStore());
		const app = new Hono()
			.onError((err, c) => c.text(err.message, 500))
			.use(
				rateLimit({
					limiter,
					keys: (c) => c.req.header("X-Client") ?? "",
					limit: 1,
					windowSeconds: 60,
				}),
			)
			.post("/action", (c) => {
				if (c.req.query("fail") === "1") throw new Error("handler failed");
				return c.text("ok");
			});

		const errRes = await app.request("http://localhost/action?fail=1", { method: "POST" });
		expect(errRes.status).toBe(500);

		const throttled = await app.request("http://localhost/action", { method: "POST" });
		expect(throttled.status).toBe(429);
	});
});
