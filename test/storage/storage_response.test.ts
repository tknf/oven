/**
 * Verifies `storageResponse` (safe HTTP file delivery helper under `@tknf/oven/storage`):
 * `X-Content-Type-Options`, safe `Content-Disposition` / `filename` sanitization,
 * `inlineTypes` allowlisting + active-content blocking, conditional GET (`freshWhen`),
 * and `Range` / `If-Range` streaming delivery.
 */
import { Hono } from "hono";
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { InMemoryStorage } from "../../src/storage/in_memory_storage.js";
import { Storage, type StorageObject } from "../../src/storage/storage.js";
import {
	DEFAULT_SAFE_INLINE_TYPES,
	storageResponse,
	type StorageResponseOptions,
} from "../../src/storage/storage_response.js";

/** Custom `Storage` stub for testing missing size, custom headers, and stream cancellation. */
class StubStorage extends Storage {
	constructor(private readonly factory: (key: string) => StorageObject | null) {
		super();
	}

	async put(): Promise<void> {}

	async get(key: string): Promise<StorageObject | null> {
		return this.factory(key);
	}

	async delete(): Promise<void> {}
}

/** Creates a Hono route calling `storageResponse` for every GET/HEAD request under `/files/:key`. */
const createApp = (storage: Storage, resolveOptions?: () => StorageResponseOptions) => {
	const app = new Hono();
	const handler = (key: string, c: Parameters<typeof storageResponse>[0]) =>
		storageResponse(c, storage, key, resolveOptions?.());
	app.get("/files/:key", (c) => handler(c.req.param("key"), c));
	app.on("HEAD", "/files/:key", (c) => handler(c.req.param("key"), c));
	return app;
};

afterEach(() => {
	vi.useRealTimers();
});

describe("storageResponse", () => {
	test("returns 404 with X-Content-Type-Options: nosniff when key is missing", async () => {
		const storage = new InMemoryStorage();
		const app = createApp(storage);

		const res = await app.request("/files/missing.txt");

		expect(res.status).toBe(404);
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(res.headers.get("ETag")).toBeNull();
		expect(res.headers.get("Last-Modified")).toBeNull();
	});

	test("applies X-Content-Type-Options: nosniff even when app overrides app.notFound", async () => {
		const storage = new InMemoryStorage();
		const app = new Hono();
		app.notFound(() => new Response("nope", { status: 404 }));
		app.get("/files/:key", (c) => storageResponse(c, storage, c.req.param("key")));

		const res = await app.request("/files/missing.txt");

		expect(res.status).toBe(404);
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(await res.text()).toBe("nope");
	});

	test("delivers 200 with nosniff, default attachment disposition, metadata headers, and full body", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-01T12:00:00.000Z"));
		const storage = new InMemoryStorage();
		await storage.put("doc.pdf", new Blob(["hello-pdf"]), "application/pdf");
		const app = createApp(storage);

		const res = await app.request("/files/doc.pdf");

		expect(res.status).toBe(200);
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(res.headers.get("Content-Disposition")).toBe("attachment");
		expect(res.headers.get("Content-Type")).toBe("application/pdf");
		expect(res.headers.get("Content-Length")).toBe("9");
		expect(res.headers.get("Accept-Ranges")).toBe("bytes");
		expect(res.headers.get("ETag")).toMatch(/^"[0-9a-f]{64}"$/);
		expect(res.headers.get("Last-Modified")).toBe("Wed, 01 Jul 2026 12:00:00 GMT");
		expect(await res.text()).toBe("hello-pdf");
	});

	test("handles HEAD with metadata headers, empty body, and upstream stream cancellation", async () => {
		const cancelSpy = vi.fn(async () => {});
		const storage = new StubStorage(() => ({
			body: new ReadableStream({
				pull() {},
				cancel: cancelSpy,
			}),
			contentType: "text/plain",
			size: 123,
			etag: '"head-etag"',
			lastModifiedMs: Date.parse("2026-07-01T00:00:00.000Z"),
		}));
		const app = createApp(storage, () => ({ filename: "notes.txt" }));

		const res = await app.request("/files/notes.txt", { method: "HEAD" });

		expect(res.status).toBe(200);
		expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
		expect(res.headers.get("Content-Disposition")).toBe('attachment; filename="notes.txt"');
		expect(res.headers.get("Content-Length")).toBe("123");
		expect(res.headers.get("ETag")).toBe('"head-etag"');
		expect((await res.arrayBuffer()).byteLength).toBe(0);
		expect(cancelSpy).toHaveBeenCalledOnce();
	});

	describe("filename sanitization", () => {
		test.each([
			["report.pdf", 'attachment; filename="report.pdf"'],
			["../../etc/passwd", 'attachment; filename="passwd"'],
			["C:\\Users\\alice\\secret.txt", 'attachment; filename="secret.txt"'],
			["bad\r\nX-Injected: 1\0\u202e.txt", 'attachment; filename="badX-Injected: 1.txt"'],
			[
				"請求書.pdf",
				`attachment; filename="download.pdf"; filename*=UTF-8''${encodeURIComponent("請求書.pdf")}`,
			],
			[
				"report (最終).pdf",
				`attachment; filename="report (__).pdf"; filename*=UTF-8''report%20%28%E6%9C%80%E7%B5%82%29.pdf`,
			],
			[
				"日本語",
				`attachment; filename="download"; filename*=UTF-8''${encodeURIComponent("日本語")}`,
			],
			["...", "attachment"],
			["/", "attachment"],
			["", "attachment"],
		])("sanitizes filename %p", async (filename, expectedHeader) => {
			const storage = new InMemoryStorage();
			await storage.put("item", new Blob(["x"]), "application/octet-stream");
			const app = createApp(storage, () => ({ filename }));

			const res = await app.request("/files/item");

			expect(res.status).toBe(200);
			expect(res.headers.get("Content-Disposition")).toBe(expectedHeader);
		});
	});

	describe("inline disposition and MIME safety", () => {
		test("permits safe default inline types when disposition is inline", async () => {
			expect(DEFAULT_SAFE_INLINE_TYPES).toContain("image/png");
			const storage = new InMemoryStorage();
			await storage.put("photo", new Blob(["png"]), "image/png");
			await storage.put("note", new Blob(["hi"]), "text/plain; charset=utf-8");
			await storage.put("doc", new Blob(["pdf"]), "application/pdf");
			const app = createApp(storage, () => ({ disposition: "inline", filename: "item" }));

			for (const key of ["photo", "note", "doc"]) {
				const res = await app.request(`/files/${key}`);
				expect(res.headers.get("Content-Disposition")).toBe('inline; filename="item"');
			}
		});

		test.each([
			"image/svg+xml",
			"image/svg+xml; charset=utf-8",
			"text/html",
			"text/html; charset=utf-8",
			"application/xhtml+xml",
			"text/xml",
			"application/xml",
			"text/javascript",
			"application/javascript",
			"application/rss+xml",
		])(
			"always downgrades active content MIME %s to attachment even with permissive inlineTypes",
			async (mimeType) => {
				const storage = new InMemoryStorage();
				await storage.put("active", new Blob(["<svg/>"]), mimeType);
				const app = createApp(storage, () => ({
					disposition: "inline",
					inlineTypes: ["image/*", "text/*", "*/*", "image/svg+xml", "text/html", mimeType],
				}));

				const res = await app.request("/files/active");

				expect(res.status).toBe(200);
				expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
				expect(res.headers.get("Content-Disposition")).toBe("attachment");
			},
		);

		test("enforces explicit inlineTypes allowlist and wildcard behavior", async () => {
			const storage = new InMemoryStorage();
			await storage.put("png", new Blob(["png"]), "image/png");
			await storage.put("jpeg", new Blob(["jpg"]), "image/jpeg");
			await storage.put("pdf", new Blob(["pdf"]), "application/pdf");

			const exactApp = createApp(storage, () => ({
				disposition: "inline",
				inlineTypes: ["image/png"],
			}));
			expect((await exactApp.request("/files/png")).headers.get("Content-Disposition")).toBe(
				"inline",
			);
			expect((await exactApp.request("/files/pdf")).headers.get("Content-Disposition")).toBe(
				"attachment",
			);

			const wildcardApp = createApp(storage, () => ({
				disposition: "inline",
				inlineTypes: ["image/*"],
			}));
			expect((await wildcardApp.request("/files/jpeg")).headers.get("Content-Disposition")).toBe(
				"inline",
			);

			const starStarApp = createApp(storage, () => ({
				disposition: "inline",
				inlineTypes: ["*/*"],
			}));
			expect((await starStarApp.request("/files/png")).headers.get("Content-Disposition")).toBe(
				"attachment",
			);
		});

		test("falls back to application/octet-stream and attachment for missing or invalid contentType", async () => {
			for (const contentType of [null, "not-a-mime", "text/plain\r\nX-Bad: 1"]) {
				const storage = new StubStorage(() => ({
					body: new Blob(["data"]).stream(),
					contentType,
					size: 4,
				}));
				const app = createApp(storage, () => ({ disposition: "inline" }));

				const res = await app.request("/files/item");

				expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
				expect(res.headers.get("Content-Disposition")).toBe("attachment");
			}
		});
	});

	describe("conditional requests", () => {
		test("returns 304 on matching If-None-Match (quoted, weak, *) and cancels stream", async () => {
			const cancelSpies: Array<ReturnType<typeof vi.fn>> = [];
			const lastModifiedMs = Date.parse("2026-07-01T12:00:00.000Z");
			const storage = new StubStorage(() => {
				const spy = vi.fn(async () => {});
				cancelSpies.push(spy);
				return {
					body: new ReadableStream({ pull() {}, cancel: spy }),
					contentType: "image/png",
					size: 10,
					etag: '"abc123"',
					lastModifiedMs,
				};
			});
			const app = createApp(storage, () => ({ cacheControl: "private, max-age=60" }));

			for (const header of ['"abc123"', 'W/"abc123"', "*"]) {
				const res = await app.request("/files/img.png", {
					headers: { "If-None-Match": header },
				});
				expect(res.status).toBe(304);
				expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
				expect(res.headers.get("ETag")).toBe('"abc123"');
				expect(res.headers.get("Last-Modified")).toBe("Wed, 01 Jul 2026 12:00:00 GMT");
				expect(res.headers.get("Cache-Control")).toBe("private, max-age=60");
				expect((await res.arrayBuffer()).byteLength).toBe(0);
			}
			expect(cancelSpies).toHaveLength(3);
			for (const spy of cancelSpies) {
				expect(spy).toHaveBeenCalledOnce();
			}
		});

		test("If-None-Match mismatch returns 200 even when If-Modified-Since matches", async () => {
			vi.useFakeTimers();
			vi.setSystemTime(new Date("2026-07-01T12:00:00.000Z"));
			const storage = new InMemoryStorage();
			await storage.put("doc.txt", new Blob(["hello"]), "text/plain");
			const app = createApp(storage);

			const res = await app.request("/files/doc.txt", {
				headers: {
					"If-None-Match": '"wrong-etag"',
					"If-Modified-Since": "Wed, 01 Jul 2026 12:00:00 GMT",
				},
			});

			expect(res.status).toBe(200);
			expect(await res.text()).toBe("hello");
		});

		test("evaluates If-Modified-Since at second precision and supports etag/lastModifiedMs overrides", async () => {
			const storage = new InMemoryStorage();
			await storage.put("doc.txt", new Blob(["hello"]), "text/plain");
			const overrideMs = Date.parse("2026-07-02T00:00:00.500Z");
			const app = createApp(storage, () => ({
				etag: 'W/"custom-weak"',
				lastModifiedMs: overrideMs,
			}));

			const fresh = await app.request("/files/doc.txt", {
				headers: { "If-Modified-Since": "Thu, 02 Jul 2026 00:00:00 GMT" },
			});
			expect(fresh.status).toBe(304);
			expect(fresh.headers.get("ETag")).toBe('W/"custom-weak"');

			const stale = await app.request("/files/doc.txt", {
				headers: { "If-Modified-Since": "Wed, 01 Jul 2026 23:59:59 GMT" },
			});
			expect(stale.status).toBe(200);
			expect(stale.headers.get("ETag")).toBe('W/"custom-weak"');
		});

		test("rejects control characters in cacheControl or etag options", async () => {
			const storage = new InMemoryStorage();
			await storage.put("doc.txt", new Blob(["hello"]), "text/plain");

			const badCacheApp = new Hono();
			badCacheApp.onError((err, c) => c.text(err.message, 500));
			badCacheApp.get("/files/:key", (c) =>
				storageResponse(c, storage, c.req.param("key"), {
					cacheControl: "public\r\nEvil: true",
				}),
			);
			const res1 = await badCacheApp.request("/files/doc.txt");
			expect(res1.status).toBe(500);

			const badEtagApp = new Hono();
			badEtagApp.onError((err, c) => c.text(err.message, 500));
			badEtagApp.get("/files/:key", (c) =>
				storageResponse(c, storage, c.req.param("key"), {
					etag: '"bad\r\netag"',
				}),
			);
			const res2 = await badEtagApp.request("/files/doc.txt");
			expect(res2.status).toBe(500);
		});
	});

	describe("Range and If-Range handling", () => {
		test.each([
			["bytes=0-3", "0123", "bytes 0-3/10", "4"],
			["bytes=6-", "6789", "bytes 6-9/10", "4"],
			["bytes=-3", "789", "bytes 7-9/10", "3"],
			["bytes=7-999", "789", "bytes 7-9/10", "3"],
			["bytes=-999", "0123456789", "bytes 0-9/10", "10"],
		])("serves single byte range %s -> 206", async (rangeHeader, body, contentRange, length) => {
			const storage = new InMemoryStorage();
			await storage.put("digits.txt", new Blob(["0123456789"]), "text/plain");
			const app = createApp(storage);

			const res = await app.request("/files/digits.txt", {
				headers: { Range: rangeHeader },
			});

			expect(res.status).toBe(206);
			expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(res.headers.get("Content-Range")).toBe(contentRange);
			expect(res.headers.get("Content-Length")).toBe(length);
			expect(res.headers.get("Accept-Ranges")).toBe("bytes");
			expect(await res.text()).toBe(body);
		});

		test("streams partial ranges and cancels upstream reader immediately past end byte", async () => {
			const encoder = new TextEncoder();
			const chunks = ["012", "345", "6789"];
			const pulled: string[] = [];
			const cancelSpy = vi.fn(async () => {});
			const storage = new StubStorage(() => ({
				body: new ReadableStream<Uint8Array>(
					{
						pull(controller) {
							const next = chunks.shift();
							if (next === undefined) {
								controller.close();
								return;
							}
							pulled.push(next);
							controller.enqueue(encoder.encode(next));
						},
						cancel: cancelSpy,
					},
					{ highWaterMark: 0 },
				),
				contentType: "text/plain",
				size: 10,
			}));
			const app = createApp(storage);

			const res = await app.request("/files/stream.txt", {
				headers: { Range: "bytes=2-4" },
			});

			expect(res.status).toBe(206);
			expect(res.headers.get("Content-Range")).toBe("bytes 2-4/10");
			expect(res.headers.get("Content-Length")).toBe("3");
			expect(await res.text()).toBe("234");
			expect(pulled).toEqual(["012", "345"]);
			expect(cancelSpy).toHaveBeenCalledOnce();
		});

		test("supports HEAD with Range without reading stream body", async () => {
			const cancelSpy = vi.fn(async () => {});
			const storage = new StubStorage(() => ({
				body: new ReadableStream({ pull() {}, cancel: cancelSpy }),
				contentType: "text/plain",
				size: 10,
			}));
			const app = createApp(storage);

			const res = await app.request("/files/digits.txt", {
				method: "HEAD",
				headers: { Range: "bytes=2-5" },
			});

			expect(res.status).toBe(206);
			expect(res.headers.get("Content-Range")).toBe("bytes 2-5/10");
			expect(res.headers.get("Content-Length")).toBe("4");
			expect((await res.arrayBuffer()).byteLength).toBe(0);
			expect(cancelSpy).toHaveBeenCalledOnce();
		});

		test("falls back cleanly when a custom Storage omits size", async () => {
			const storage = new StubStorage(() => ({
				body: new Blob(["0123456789"]).stream(),
				contentType: "text/plain",
			}));
			const app = createApp(storage);

			const partial = await app.request("/files/item", {
				headers: { Range: "bytes=1-3" },
			});
			expect(partial.status).toBe(206);
			expect(partial.headers.get("Content-Range")).toBe("bytes 1-3/10");
			expect(await partial.text()).toBe("123");

			const invalid = await app.request("/files/item", {
				headers: { Range: "bytes=20-30" },
			});
			expect(invalid.status).toBe(416);
			expect(invalid.headers.get("Content-Range")).toBe("bytes */10");
		});

		test.each([
			["bytes=100-200", 10],
			["bytes=5-2", 10],
			["bytes=-0", 10],
			["bytes=abc", 10],
			["bytes=0-0", 0],
		])("returns 416 for unsatisfiable range %s on %i-byte object", async (rangeHeader, size) => {
			const cancelSpy = vi.fn(async () => {});
			const storage = new StubStorage(() => ({
				body: new ReadableStream({ pull() {}, cancel: cancelSpy }),
				contentType: "text/plain",
				size,
			}));
			const app = createApp(storage);

			const res = await app.request("/files/item", {
				headers: { Range: rangeHeader },
			});

			expect(res.status).toBe(416);
			expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(res.headers.get("Content-Range")).toBe(`bytes */${size}`);
			expect((await res.arrayBuffer()).byteLength).toBe(0);
			expect(cancelSpy).toHaveBeenCalledOnce();
		});

		test("serves full 200 on multi-range, unknown range unit, or acceptRanges: false", async () => {
			const storage = new InMemoryStorage();
			await storage.put("digits.txt", new Blob(["0123456789"]), "text/plain");
			const app = createApp(storage);

			const multi = await app.request("/files/digits.txt", {
				headers: { Range: "bytes=0-1, 3-4" },
			});
			expect(multi.status).toBe(200);
			expect(await multi.text()).toBe("0123456789");

			const otherUnit = await app.request("/files/digits.txt", {
				headers: { Range: "items=0-2" },
			});
			expect(otherUnit.status).toBe(200);
			expect(await otherUnit.text()).toBe("0123456789");

			const disabledApp = createApp(storage, () => ({ acceptRanges: false }));
			const disabled = await disabledApp.request("/files/digits.txt", {
				headers: { Range: "bytes=0-3" },
			});
			expect(disabled.status).toBe(200);
			expect(disabled.headers.get("Accept-Ranges")).toBe("none");
			expect(await disabled.text()).toBe("0123456789");
		});

		test("evaluates If-Range strictly (strong ETag or exact Last-Modified)", async () => {
			const lastModifiedMs = Date.parse("2026-07-01T12:00:00.000Z");
			const storage = new InMemoryStorage();
			await storage.put("digits.txt", new Blob(["0123456789"]), "text/plain");
			const strongApp = createApp(storage, () => ({
				etag: '"strong-1"',
				lastModifiedMs,
			}));

			const etagMatch = await strongApp.request("/files/digits.txt", {
				headers: { Range: "bytes=0-2", "If-Range": '"strong-1"' },
			});
			expect(etagMatch.status).toBe(206);
			expect(await etagMatch.text()).toBe("012");

			const dateMatch = await strongApp.request("/files/digits.txt", {
				headers: { Range: "bytes=0-2", "If-Range": "Wed, 01 Jul 2026 12:00:00 GMT" },
			});
			expect(dateMatch.status).toBe(206);
			expect(await dateMatch.text()).toBe("012");

			const etagMismatch = await strongApp.request("/files/digits.txt", {
				headers: { Range: "bytes=0-2", "If-Range": '"other"' },
			});
			expect(etagMismatch.status).toBe(200);

			const weakIfRange = await strongApp.request("/files/digits.txt", {
				headers: { Range: "bytes=0-2", "If-Range": 'W/"strong-1"' },
			});
			expect(weakIfRange.status).toBe(200);

			const dateMismatch = await strongApp.request("/files/digits.txt", {
				headers: { Range: "bytes=0-2", "If-Range": "Wed, 01 Jul 2026 12:00:05 GMT" },
			});
			expect(dateMismatch.status).toBe(200);

			const weakServerApp = createApp(storage, () => ({ etag: 'W/"weak-1"' }));
			const weakServerRes = await weakServerApp.request("/files/digits.txt", {
				headers: { Range: "bytes=0-2", "If-Range": '"weak-1"' },
			});
			expect(weakServerRes.status).toBe(200);
		});

		test("If-None-Match takes precedence over Range", async () => {
			const storage = new InMemoryStorage();
			await storage.put("digits.txt", new Blob(["0123456789"]), "text/plain");
			const app = createApp(storage, () => ({ etag: '"v1"' }));

			const res = await app.request("/files/digits.txt", {
				headers: { "If-None-Match": '"v1"', Range: "bytes=0-3" },
			});

			expect(res.status).toBe(304);
			expect((await res.arrayBuffer()).byteLength).toBe(0);
		});

		test("blocks comma-separated Content-Type parser differentials, non-ASCII params, and extended legacy active MIME types", async () => {
			for (const badMime of [
				"image/png; x=1, text/html",
				"text/plain; charset=utf-8, image/svg+xml",
				'text/plain; name="日本語"',
			]) {
				const storage = new StubStorage(() => ({
					body: new Blob(["<script>alert(1)</script>"]).stream(),
					contentType: badMime,
					size: 25,
				}));
				const app = createApp(storage, () => ({ disposition: "inline" }));
				const res = await app.request("/files/item");
				expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
				expect(res.headers.get("Content-Type")).toBe("application/octet-stream");
				expect(res.headers.get("Content-Disposition")).toBe("attachment");
			}

			for (const activeMime of [
				"text/x-javascript",
				"text/javascript1.5",
				"text/jscript",
				"text/livescript",
				"text/x-ecmascript",
				"application/x-ecmascript",
				"text/xsl",
				"multipart/related",
				"message/rfc822",
			]) {
				const storage = new InMemoryStorage();
				await storage.put("active", new Blob(["alert(1)"]), activeMime);
				const app = createApp(storage, () => ({
					disposition: "inline",
					inlineTypes: ["text/*", "application/*", "multipart/*", "message/*", activeMime],
				}));
				const res = await app.request("/files/active");
				expect(res.headers.get("Content-Disposition")).toBe("attachment");
			}
		});

		test("validates cacheControl/etag before reading, safely ignores malformed backend etag, and cancels stream on errors", async () => {
			const getSpy = vi.fn();
			const uncalledStorage = new StubStorage((key) => {
				getSpy(key);
				return { body: new Blob(["x"]).stream(), contentType: "text/plain", size: 1 };
			});

			const badApp = new Hono();
			badApp.onError((err, c) => c.text(err.message, 500));
			badApp.get("/bad-cache/:key", (c) =>
				storageResponse(c, uncalledStorage, c.req.param("key"), {
					cacheControl: "public, 日本語",
				}),
			);
			badApp.get("/bad-etag/:key", (c) =>
				storageResponse(c, uncalledStorage, c.req.param("key"), { etag: '""' }),
			);
			expect((await badApp.request("/bad-cache/a")).status).toBe(500);
			expect((await badApp.request("/bad-etag/a")).status).toBe(500);
			expect(getSpy).not.toHaveBeenCalled();

			const malformedBackendStorage = new StubStorage(() => ({
				body: new Blob(["ok"]).stream(),
				contentType: "text/plain",
				size: 2,
				etag: '"bad\r\netag"',
				lastModifiedMs: 1e16,
			}));
			const okApp = createApp(malformedBackendStorage, () => ({
				filename: 'report "final";1.pdf',
			}));
			const okRes = await okApp.request("/files/a");
			expect(okRes.status).toBe(200);
			expect(okRes.headers.get("ETag")).toBeNull();
			expect(okRes.headers.get("Last-Modified")).toBeNull();
			expect(okRes.headers.get("Content-Disposition")).toBe(
				"attachment; filename=\"report _final__1.pdf\"; filename*=UTF-8''report%20%22final%22%3B1.pdf",
			);

			const cancelSpy = vi.fn(async () => {});
			const badChunkStorage = new StubStorage(() => ({
				body: new ReadableStream({
					pull(controller) {
						controller.enqueue("not-bytes" as unknown as Uint8Array);
					},
					cancel: cancelSpy,
				}),
				contentType: "text/plain",
				size: 9,
			}));
			const sliceApp = new Hono();
			sliceApp.onError((err, c) => c.text(err.message, 500));
			sliceApp.get("/files/:key", (c) => storageResponse(c, badChunkStorage, c.req.param("key")));
			const badChunkRes = await sliceApp.request("/files/chunk", {
				headers: { Range: "bytes=0-3" },
			});
			await badChunkRes.text().catch(() => {});
			expect(cancelSpy).toHaveBeenCalledOnce();
		});

		test("sanitizes leading space-dot filenames and lone UTF-16 surrogates cleanly", async () => {
			const storage = new InMemoryStorage();
			await storage.put("item", new Blob(["x"]), "text/plain");
			const app = new Hono();
			app.get("/env", (c) => storageResponse(c, storage, "item", { filename: ". .env" }));
			app.get("/nonascii-dot", (c) =>
				storageResponse(c, storage, "item", { filename: " .日本語.pdf" }),
			);
			app.get("/surrogate", (c) =>
				storageResponse(c, storage, "item", { filename: "bad\uD800file.txt" }),
			);

			const envRes = await app.request("/env");
			expect(envRes.headers.get("Content-Disposition")).toBe('attachment; filename="env"');

			const nonAsciiRes = await app.request("/nonascii-dot");
			expect(nonAsciiRes.headers.get("Content-Disposition")).toBe(
				`attachment; filename="download.pdf"; filename*=UTF-8''${encodeURIComponent("日本語.pdf")}`,
			);

			const surRes = await app.request("/surrogate");
			expect(surRes.headers.get("Content-Disposition")).toBe('attachment; filename="badfile.txt"');
		});

		test("416 responses do not leak Cache-Control, Content-Type, Content-Disposition, ETag, or Last-Modified", async () => {
			const storage = new InMemoryStorage();
			await storage.put("secret.pdf", new Blob(["0123456789"]), "application/pdf");
			const app = createApp(storage, () => ({
				filename: "secret-report.pdf",
				cacheControl: "public, max-age=31536000, immutable",
				etag: '"s1"',
				lastModifiedMs: Date.parse("2026-07-01T12:00:00.000Z"),
			}));

			const res = await app.request("/files/secret.pdf", {
				headers: { Range: "bytes=999-1000" },
			});
			expect(res.status).toBe(416);
			expect(res.headers.get("X-Content-Type-Options")).toBe("nosniff");
			expect(res.headers.get("Content-Range")).toBe("bytes */10");
			expect(res.headers.get("Cache-Control")).toBeNull();
			expect(res.headers.get("Content-Disposition")).toBeNull();
			expect(res.headers.get("Content-Type")).toBeNull();
			expect(res.headers.get("ETag")).toBeNull();
			expect(res.headers.get("Last-Modified")).toBeNull();
		});

		test("supports comma-separated If-None-Match, If-None-Match: * without ETag, HEAD 304, and non-GET/HEAD methods", async () => {
			const storage = new StubStorage(() => ({
				body: new Blob(["ok"]).stream(),
				contentType: "text/plain",
				size: 2,
			}));
			const app = new Hono();
			app.get("/etag", (c) =>
				storageResponse(c, storage, "x", { etag: '"abc123"', cacheControl: "no-cache" }),
			);
			app.on("HEAD", "/etag", (c) => storageResponse(c, storage, "x", { etag: '"abc123"' }));
			app.get("/no-etag", (c) => storageResponse(c, storage, "x"));
			app.post("/post", (c) =>
				storageResponse(c, storage, "x", { etag: '"p1"', lastModifiedMs: 1000 }),
			);

			expect(
				(await app.request("/etag", { headers: { "If-None-Match": '"v0", W/"abc123"' } })).status,
			).toBe(304);
			expect(
				(await app.request("/etag", { method: "HEAD", headers: { "If-None-Match": '"abc123"' } }))
					.status,
			).toBe(304);
			expect((await app.request("/no-etag", { headers: { "If-None-Match": "*" } })).status).toBe(
				304,
			);

			const postRes = await app.request("/post", { method: "POST" });
			expect(postRes.status).toBe(200);
			expect(postRes.headers.get("ETag")).toBeNull();
			expect(postRes.headers.get("Last-Modified")).toBeNull();
			expect(await postRes.text()).toBe("ok");
		});

		test("handles 0-byte objects, UINT64_MAX ranges, and unknown-size HEAD/invalid ranges without buffering", async () => {
			const storage = new InMemoryStorage();
			await storage.put("empty.txt", new Blob([""]), "text/plain");
			await storage.put("ten.txt", new Blob(["0123456789"]), "text/plain");
			const app = createApp(storage);

			const emptyGet = await app.request("/files/empty.txt");
			expect(emptyGet.status).toBe(200);
			expect(emptyGet.headers.get("Content-Length")).toBe("0");
			expect((await emptyGet.arrayBuffer()).byteLength).toBe(0);

			const emptyHead = await app.request("/files/empty.txt", { method: "HEAD" });
			expect(emptyHead.status).toBe(200);
			expect(emptyHead.headers.get("Content-Length")).toBe("0");

			expect(
				(await app.request("/files/empty.txt", { headers: { Range: "bytes=-1" } })).status,
			).toBe(416);
			expect(
				(await app.request("/files/empty.txt", { headers: { Range: "bytes=0-" } })).status,
			).toBe(416);

			const u64End = await app.request("/files/ten.txt", {
				headers: { Range: "bytes=0-18446744073709551615" },
			});
			expect(u64End.status).toBe(206);
			expect(u64End.headers.get("Content-Range")).toBe("bytes 0-9/10");

			const u64Suffix = await app.request("/files/ten.txt", {
				headers: { Range: "bytes=-18446744073709551615" },
			});
			expect(u64Suffix.status).toBe(206);
			expect(u64Suffix.headers.get("Content-Range")).toBe("bytes 0-9/10");

			const reads: number[] = [];
			const cancelSpies: Array<ReturnType<typeof vi.fn>> = [];
			const unknownSizeStorage = new StubStorage(() => {
				const cancel = vi.fn(async () => {});
				cancelSpies.push(cancel);
				return {
					body: new ReadableStream(
						{
							pull() {
								reads.push(1);
							},
							cancel,
						},
						{ highWaterMark: 0 },
					),
					contentType: "text/plain",
				};
			});
			const unknownApp = createApp(unknownSizeStorage);

			const unknownHead = await unknownApp.request("/files/x", {
				method: "HEAD",
				headers: { Range: "bytes=0-0" },
			});
			expect(unknownHead.status).toBe(200);

			for (const badSyntax of ["bytes=abc", "bytes=5-2", "bytes=-0"]) {
				const badRes = await unknownApp.request("/files/x", {
					headers: { Range: badSyntax },
				});
				expect(badRes.status).toBe(416);
				expect(badRes.headers.get("Content-Range")).toBe("bytes */*");
			}
			expect(reads).toEqual([]);
			expect(cancelSpies).toHaveLength(4);
			for (const spy of cancelSpies) {
				expect(spy).toHaveBeenCalledOnce();
			}
		});
	});
});
