/**
 * Verifies `InMemoryStorage` (a `Storage` implementation for development/testing):
 * put/get round-trip, overwrite, delete, and ReadableStream put.
 */
import { describe, expect, test, vi } from "vite-plus/test";
import { InMemoryStorage } from "../../src/storage/in_memory_storage.js";

describe("InMemoryStorage", () => {
	test("get can retrieve an ArrayBuffer that was put", async () => {
		const storage = new InMemoryStorage();

		await storage.put("key", new TextEncoder().encode("bytes").buffer, "application/octet-stream");

		const object = await storage.get("key");
		expect(object?.contentType).toBe("application/octet-stream");
		expect(await new Response(object?.body).text()).toBe("bytes");
	});

	test("get can retrieve a Blob that was put", async () => {
		const storage = new InMemoryStorage();

		await storage.put("key", new Blob(["blob-bytes"]), "text/plain");

		const object = await storage.get("key");
		expect(await new Response(object?.body).text()).toBe("blob-bytes");
	});

	test("get can retrieve a ReadableStream that was put", async () => {
		const storage = new InMemoryStorage();
		const stream = new Blob(["stream-bytes"]).stream();

		await storage.put("key", stream, "text/plain");

		const object = await storage.get("key");
		expect(await new Response(object?.body).text()).toBe("stream-bytes");
	});

	test("a nonexistent key returns null", async () => {
		const storage = new InMemoryStorage();

		await expect(storage.get("missing")).resolves.toBeNull();
	});

	test("put to the same key overwrites the value", async () => {
		const storage = new InMemoryStorage();

		await storage.put("key", new TextEncoder().encode("first").buffer, "text/plain");
		await storage.put("key", new TextEncoder().encode("second").buffer, "text/plain");

		const object = await storage.get("key");
		expect(await new Response(object?.body).text()).toBe("second");
	});

	test("a deleted key returns null from get", async () => {
		const storage = new InMemoryStorage();
		await storage.put("key", new TextEncoder().encode("bytes").buffer, "text/plain");

		await storage.delete("key");

		await expect(storage.get("key")).resolves.toBeNull();
	});

	test("get returns a new ReadableStream each call, allowing multiple reads", async () => {
		const storage = new InMemoryStorage();
		await storage.put("key", new TextEncoder().encode("bytes").buffer, "text/plain");

		const first = await storage.get("key");
		const second = await storage.get("key");

		expect(await new Response(first?.body).text()).toBe("bytes");
		expect(await new Response(second?.body).text()).toBe("bytes");
	});

	test("get includes size, quoted SHA-256 etag, and lastModifiedMs on put and multipart completion", async () => {
		vi.useFakeTimers();
		vi.setSystemTime(new Date("2026-07-01T00:00:00.000Z"));
		const storage = new InMemoryStorage();

		await storage.put("hello.txt", new Blob(["hello"]), "text/plain");
		const initial = await storage.get("hello.txt");
		expect(initial?.size).toBe(5);
		expect(initial?.etag).toBe(
			'"2cf24dba5fb0a30e26e83b2ac5b9e29e1b161e5c1fa7425e73043362938b9824"',
		);
		expect(initial?.lastModifiedMs).toBe(Date.parse("2026-07-01T00:00:00.000Z"));

		vi.setSystemTime(new Date("2026-07-02T00:00:00.000Z"));
		const upload = await storage.createMultipartUpload("mp.txt", "text/plain");
		const part = await storage.uploadPart(upload, 1, new Blob(["world!"]));
		await storage.completeMultipartUpload(upload, [part]);
		const completed = await storage.get("mp.txt");
		expect(completed?.size).toBe(6);
		expect(completed?.etag).toMatch(/^"[0-9a-f]{64}"$/);
		expect(completed?.lastModifiedMs).toBe(Date.parse("2026-07-02T00:00:00.000Z"));
		vi.useRealTimers();
	});

	test("populates 0-byte object metadata and fences concurrent completeMultipartUpload against abort", async () => {
		const storage = new InMemoryStorage();
		await storage.put("zero.bin", new ArrayBuffer(0), "application/octet-stream");
		const zero = await storage.get("zero.bin");
		expect(zero?.size).toBe(0);
		expect(zero?.etag).toMatch(/^"[0-9a-f]{64}"$/);

		const upload = await storage.createMultipartUpload("raced.bin", "application/octet-stream");
		const part = await storage.uploadPart(upload, 1, new TextEncoder().encode("abc").buffer);
		const completePromise = storage.completeMultipartUpload(upload, [part]);
		const abortPromise = storage.abortMultipartUpload(upload);

		const [completeOutcome] = await Promise.allSettled([completePromise, abortPromise]);
		expect(completeOutcome.status).toBe("rejected");
		expect(await storage.get("raced.bin")).toBeNull();
	});
});
