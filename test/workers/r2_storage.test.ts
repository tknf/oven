/**
 * Verifies `R2Storage` from `src/cloudflare/r2_storage.ts` against R2's local simulation
 * (miniflare) (`docs/testing.md`). `env.TEST_BUCKET` is materialized by
 * `@cloudflare/vitest-pool-workers` from the binding definition in `wrangler.jsonc`.
 * Unknown-length stream multipart switching (above 5 MiB) is exercised here against local R2;
 * `Blob`/`ArrayBuffer` multipart switching (above 100 MiB) is omitted for test cost reasons.
 */
import { env } from "cloudflare:workers";
import { describe, expect, test, vi } from "vite-plus/test";
import { R2Storage } from "../../src/cloudflare/r2_storage.js";
import type { MultipartUploader } from "../../src/storage/index.js";

const STREAM_PART_SIZE_BYTES = 5 * 1024 * 1024;

type R2PutValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | null | Blob;
type R2PartValue = ReadableStream | ArrayBuffer | ArrayBufferView | string | Blob;

type BucketSpyOverrides = {
	onPut?: (key: string, value: R2PutValue, options?: R2PutOptions) => Promise<void> | void;
	onUploadPart?: (partNumber: number, value: R2PartValue) => Promise<void> | void;
	onAbort?: () => Promise<void> | void;
};

const multipartStorage = (): R2Storage & MultipartUploader => new R2Storage(env.TEST_BUCKET);

const valueByteLength = async (value: R2PartValue): Promise<number> => {
	if (value instanceof Blob) return value.size;
	if (value instanceof ArrayBuffer || ArrayBuffer.isView(value)) return value.byteLength;
	if (typeof value === "string") return new TextEncoder().encode(value).byteLength;
	return (await new Response(value).arrayBuffer()).byteLength;
};

const createBucketSpy = (bucket: R2Bucket, overrides: BucketSpyOverrides = {}) => {
	const putInputs: R2PutValue[] = [];
	const uploadedPartSizes: number[] = [];
	let multipartCount = 0;
	let abortCount = 0;

	const wrapUpload = (upload: R2MultipartUpload): R2MultipartUpload =>
		new Proxy(upload, {
			get: (target, prop) => {
				if (prop === "uploadPart") {
					return async (
						partNumber: number,
						value: R2PartValue,
						options?: R2UploadPartOptions,
					): Promise<R2UploadedPart> => {
						await overrides.onUploadPart?.(partNumber, value);
						uploadedPartSizes.push(await valueByteLength(value));
						return target.uploadPart(partNumber, value, options);
					};
				}
				if (prop === "abort") {
					return async (): Promise<void> => {
						abortCount += 1;
						await overrides.onAbort?.();
						return target.abort();
					};
				}
				const member = Reflect.get(target, prop, target);
				return typeof member === "function" ? member.bind(target) : member;
			},
		});

	const spy = new Proxy(bucket, {
		get: (target, prop) => {
			if (prop === "put") {
				return async (
					key: string,
					value: R2PutValue,
					options?: R2PutOptions,
				): Promise<R2Object | null> => {
					putInputs.push(value);
					await overrides.onPut?.(key, value, options);
					return target.put(key, value, options);
				};
			}
			if (prop === "createMultipartUpload") {
				return async (key: string, options?: R2MultipartOptions): Promise<R2MultipartUpload> => {
					multipartCount += 1;
					const upload = await target.createMultipartUpload(key, options);
					return wrapUpload(upload);
				};
			}
			const member = Reflect.get(target, prop, target);
			return typeof member === "function" ? member.bind(target) : member;
		},
	});

	return {
		bucket: spy,
		putInputs,
		uploadedPartSizes,
		get multipartCount() {
			return multipartCount;
		},
		get abortCount() {
			return abortCount;
		},
	};
};

const streamFromChunks = (chunks: Uint8Array[]): ReadableStream<Uint8Array> =>
	new ReadableStream<Uint8Array>({
		start: (controller) => {
			for (const chunk of chunks) {
				controller.enqueue(chunk);
			}
			controller.close();
		},
	});

const filledPattern = (length: number, seed = 17): Uint8Array => {
	const bytes = new Uint8Array(length);
	for (let i = 0; i < length; i += 1) {
		bytes[i] = (i + seed) & 0xff;
	}
	return bytes;
};

describe("R2Storage", () => {
	test("put an ArrayBuffer and get it back in normalized form (body/contentType)", async () => {
		const storage = new R2Storage(env.TEST_BUCKET);
		const data = new TextEncoder().encode("array-buffer-bytes").buffer;

		await storage.put("test/array-buffer", data, "application/octet-stream");

		const object = await storage.get("test/array-buffer");
		expect(object).not.toBeNull();
		expect(object?.contentType).toBe("application/octet-stream");
		expect(object?.size).toBe("array-buffer-bytes".length);
		expect(typeof object?.etag).toBe("string");
		expect(object?.etag?.length).toBeGreaterThan(0);
		expect(typeof object?.lastModifiedMs).toBe("number");
		expect(await new Response(object?.body).text()).toBe("array-buffer-bytes");
	});

	test("put a Blob and recover its Content-Type", async () => {
		const storage = new R2Storage(env.TEST_BUCKET);
		const data = new Blob(["blob-bytes"], { type: "text/plain" });

		await storage.put("test/blob", data, "image/jpeg");

		const object = await storage.get("test/blob");
		expect(object?.contentType).toBe("image/jpeg");
		expect(await new Response(object?.body).text()).toBe("blob-bytes");
	});

	test("put a ReadableStream and retrieve it (below the threshold uses the normal put path)", async () => {
		const storage = new R2Storage(env.TEST_BUCKET);
		const stream = new Blob(["stream-bytes"]).stream();

		await storage.put("test/stream", stream, "text/plain");

		const object = await storage.get("test/stream");
		expect(await new Response(object?.body).text()).toBe("stream-bytes");
	});

	test("passes a FixedLengthStream straight to bucket.put without buffering or fallback", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET);
		const storage = new R2Storage(spy.bucket);
		const payload = new TextEncoder().encode("fixed-length-stream-bytes");
		const fixed = new FixedLengthStream(payload.byteLength);

		const writePromise = (async () => {
			const writer = fixed.writable.getWriter();
			await writer.write(payload);
			await writer.close();
		})();

		await storage.put("test/fixed-length", fixed.readable, "text/plain");
		await writePromise;

		expect(spy.putInputs).toHaveLength(1);
		expect(spy.putInputs[0]).toBe(fixed.readable);
		expect(spy.multipartCount).toBe(0);

		const object = await storage.get("test/fixed-length");
		expect(object?.contentType).toBe("text/plain");
		expect(new Uint8Array(await new Response(object?.body).arrayBuffer())).toEqual(payload);

		const fixedZero = new FixedLengthStream(0);
		await fixedZero.writable.close();
		await storage.put("test/fixed-length-zero", fixedZero.readable, "application/octet-stream");

		expect(spy.putInputs).toHaveLength(2);
		expect(spy.putInputs[1]).toBe(fixedZero.readable);
		expect(spy.multipartCount).toBe(0);
		const zeroObject = await storage.get("test/fixed-length-zero");
		expect(new Uint8Array(await new Response(zeroObject?.body).arrayBuffer())).toEqual(
			new Uint8Array(0),
		);
	});

	test("passes a Request.body stream with Content-Length straight to bucket.put without buffering", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET);
		const storage = new R2Storage(spy.bucket);
		const payload = new TextEncoder().encode("request-body-with-length");
		const request = new Request("https://example.com/upload", {
			method: "POST",
			headers: { "content-length": String(payload.byteLength) },
			body: payload,
		});
		const body = request.body;
		expect(body).not.toBeNull();
		if (!body) throw new Error("expected request.body to be non-null");

		await storage.put("test/request-body", body, "application/octet-stream");

		expect(spy.putInputs).toHaveLength(1);
		expect(spy.putInputs[0]).toBe(body);
		expect(spy.multipartCount).toBe(0);

		const object = await storage.get("test/request-body");
		expect(new Uint8Array(await new Response(object?.body).arrayBuffer())).toEqual(payload);
	});

	test("falls back to single bucket.put for an unknown-length multi-chunk stream below 5 MiB", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET);
		const storage = new R2Storage(spy.bucket);
		const encoder = new TextEncoder();
		const stream = streamFromChunks([
			encoder.encode("hello-"),
			new Uint8Array(0),
			encoder.encode("world"),
		]);

		await storage.put("test/stream-small-fallback", stream, "text/plain");

		expect(spy.putInputs).toHaveLength(2);
		expect(spy.putInputs[0]).toBe(stream);
		expect(spy.putInputs[1]).toBeInstanceOf(Uint8Array);
		expect(spy.multipartCount).toBe(0);

		const object = await storage.get("test/stream-small-fallback");
		expect(await new Response(object?.body).text()).toBe("hello-world");
	});

	test("stores a 0-byte object on single bucket.put for an empty unknown-length stream", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET);
		const storage = new R2Storage(spy.bucket);
		const stream = streamFromChunks([new Uint8Array(0)]);

		await storage.put("test/stream-empty-fallback", stream, "application/octet-stream");

		expect(spy.putInputs).toHaveLength(2);
		expect(spy.putInputs[1]).toEqual(new Uint8Array(0));
		expect(spy.multipartCount).toBe(0);

		const object = await storage.get("test/stream-empty-fallback");
		expect(new Uint8Array(await new Response(object?.body).arrayBuffer())).toEqual(
			new Uint8Array(0),
		);
	});

	test("keeps an exact 5 MiB unknown-length stream (with trailing empty chunk) on single bucket.put", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET);
		const storage = new R2Storage(spy.bucket);
		const chunkSize = 1024 * 1024;
		const chunks: Uint8Array[] = [];
		for (let i = 0; i < 5; i += 1) {
			chunks.push(filledPattern(chunkSize, i * 13));
		}
		chunks.push(new Uint8Array(0));
		const stream = streamFromChunks(chunks);

		await storage.put("test/stream-exact-5mib", stream, "application/octet-stream");

		expect(spy.putInputs).toHaveLength(2);
		expect(spy.putInputs[1]).toBeInstanceOf(Uint8Array);
		expect(spy.multipartCount).toBe(0);

		const object = await storage.get("test/stream-exact-5mib");
		const stored = new Uint8Array(await new Response(object?.body).arrayBuffer());
		expect(stored.byteLength).toBe(STREAM_PART_SIZE_BYTES);
		expect(stored.subarray(0, 16)).toEqual(filledPattern(16, 0));
		expect(stored.subarray(4 * chunkSize, 4 * chunkSize + 16)).toEqual(filledPattern(16, 4 * 13));
	});

	test("chunks a >5 MiB unknown-length stream of many 4 KiB chunks into 5 MiB multipart parts", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET);
		const storage = new R2Storage(spy.bucket);
		const smallChunkSize = 4 * 1024;
		const chunkCount = STREAM_PART_SIZE_BYTES / smallChunkSize; // 1280 chunks = 5 MiB
		const tailSize = 123;
		const chunks: Uint8Array[] = [];
		for (let i = 0; i < chunkCount; i += 1) {
			chunks.push(filledPattern(smallChunkSize, i & 0xff));
		}
		const tail = filledPattern(tailSize, 99);
		chunks.push(tail);
		const stream = streamFromChunks(chunks);

		await storage.put("test/stream-many-small-chunks", stream, "application/octet-stream");

		expect(spy.putInputs).toHaveLength(1);
		expect(spy.multipartCount).toBe(1);
		expect(spy.uploadedPartSizes).toEqual([STREAM_PART_SIZE_BYTES, tailSize]);

		const object = await storage.get("test/stream-many-small-chunks");
		const stored = new Uint8Array(await new Response(object?.body).arrayBuffer());
		expect(stored.byteLength).toBe(STREAM_PART_SIZE_BYTES + tailSize);
		expect(stored.subarray(0, smallChunkSize)).toEqual(filledPattern(smallChunkSize, 0));
		expect(
			stored.subarray(STREAM_PART_SIZE_BYTES - smallChunkSize, STREAM_PART_SIZE_BYTES),
		).toEqual(filledPattern(smallChunkSize, (chunkCount - 1) & 0xff));
		expect(stored.subarray(STREAM_PART_SIZE_BYTES)).toEqual(tail);
	});

	test("splits a single oversized 11 MiB unknown-length chunk into 5 MiB multipart parts", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET);
		const storage = new R2Storage(spy.bucket);
		const totalSize = 11 * 1024 * 1024;
		const payload = filledPattern(totalSize, 41);
		const stream = streamFromChunks([payload]);

		await storage.put("test/stream-oversized-chunk", stream, "application/octet-stream");

		expect(spy.putInputs).toHaveLength(1);
		expect(spy.multipartCount).toBe(1);
		expect(spy.uploadedPartSizes).toEqual([
			STREAM_PART_SIZE_BYTES,
			STREAM_PART_SIZE_BYTES,
			1 * 1024 * 1024,
		]);

		const object = await storage.get("test/stream-oversized-chunk");
		const stored = new Uint8Array(await new Response(object?.body).arrayBuffer());
		expect(stored.byteLength).toBe(totalSize);
		expect(stored.subarray(0, 64)).toEqual(payload.subarray(0, 64));
		expect(stored.subarray(STREAM_PART_SIZE_BYTES - 32, STREAM_PART_SIZE_BYTES + 32)).toEqual(
			payload.subarray(STREAM_PART_SIZE_BYTES - 32, STREAM_PART_SIZE_BYTES + 32),
		);
		expect(stored.subarray(totalSize - 64)).toEqual(payload.subarray(totalSize - 64));
	});

	test("propagates non-known-length bucket.put errors without falling back", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET, {
			onPut: () => {
				throw new Error("R2 unavailable");
			},
		});
		const storage = new R2Storage(spy.bucket);
		const stream = streamFromChunks([new TextEncoder().encode("payload")]);

		await expect(
			storage.put("test/stream-put-error", stream, "application/octet-stream"),
		).rejects.toThrow("R2 unavailable");
		expect(spy.putInputs).toHaveLength(1);
		expect(spy.multipartCount).toBe(0);
		expect(stream.locked).toBe(false);
	});

	test("aborts multipart upload and releases reader lock when uploadPart throws", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET, {
			onUploadPart: (partNumber) => {
				if (partNumber === 2) {
					throw new Error("part 2 failed");
				}
			},
		});
		const storage = new R2Storage(spy.bucket);
		const stream = streamFromChunks([filledPattern(STREAM_PART_SIZE_BYTES + 64, 7)]);

		await expect(
			storage.put("test/stream-part-error", stream, "application/octet-stream"),
		).rejects.toThrow("part 2 failed");
		expect(spy.multipartCount).toBe(1);
		expect(spy.abortCount).toBe(1);
		expect(stream.locked).toBe(false);
	});

	test("uploads an exact 10 MiB unknown-length stream as two 5 MiB parts without a trailing empty part", async () => {
		const spy = createBucketSpy(env.TEST_BUCKET);
		const storage = new R2Storage(spy.bucket);
		const part1 = filledPattern(STREAM_PART_SIZE_BYTES, 11);
		const part2 = filledPattern(STREAM_PART_SIZE_BYTES, 29);
		const stream = streamFromChunks([part1, part2]);

		await storage.put("test/stream-exact-10mib", stream, "application/octet-stream");

		expect(spy.putInputs).toHaveLength(1);
		expect(spy.multipartCount).toBe(1);
		expect(spy.uploadedPartSizes).toEqual([STREAM_PART_SIZE_BYTES, STREAM_PART_SIZE_BYTES]);

		const object = await storage.get("test/stream-exact-10mib");
		const stored = new Uint8Array(await new Response(object?.body).arrayBuffer());
		expect(stored.byteLength).toBe(2 * STREAM_PART_SIZE_BYTES);
		expect(stored.subarray(0, 32)).toEqual(part1.subarray(0, 32));
		expect(stored.subarray(STREAM_PART_SIZE_BYTES, STREAM_PART_SIZE_BYTES + 32)).toEqual(
			part2.subarray(0, 32),
		);
	});

	test("rejects non-ArrayBufferView stream chunks with a TypeError", async () => {
		const storage = new R2Storage(env.TEST_BUCKET);
		const stream = new ReadableStream({
			start: (controller) => {
				controller.enqueue("not-bytes");
				controller.close();
			},
		});

		await expect(storage.put("test/stream-invalid-chunk", stream, "text/plain")).rejects.toThrow(
			TypeError,
		);
		expect(stream.locked).toBe(false);
	});

	test("warns and preserves the original upload error when upload.abort() throws", async () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => {});
		try {
			const spy = createBucketSpy(env.TEST_BUCKET, {
				onUploadPart: (partNumber) => {
					if (partNumber === 2) {
						throw new Error("upload part failed");
					}
				},
				onAbort: () => {
					throw new Error("abort failed");
				},
			});
			const storage = new R2Storage(spy.bucket);
			const stream = streamFromChunks([filledPattern(STREAM_PART_SIZE_BYTES + 64, 3)]);

			await expect(
				storage.put("test/stream-abort-error", stream, "application/octet-stream"),
			).rejects.toThrow("upload part failed");
			expect(spy.abortCount).toBe(1);
			expect(warnSpy).toHaveBeenCalledTimes(1);
			expect(warnSpy.mock.calls[0]?.[0]).toContain("R2 multipart cleanup failed");
		} finally {
			warnSpy.mockRestore();
		}
	});

	test("cancels the producer ReadableStream when uploadPart fails mid-stream", async () => {
		let cancelled = false;
		let pulls = 0;
		const stream = new ReadableStream<Uint8Array>({
			pull: (controller) => {
				pulls += 1;
				if (pulls <= 4) {
					controller.enqueue(filledPattern(STREAM_PART_SIZE_BYTES, pulls));
					return;
				}
				controller.close();
			},
			cancel: () => {
				cancelled = true;
			},
		});

		const spy = createBucketSpy(env.TEST_BUCKET, {
			onUploadPart: (partNumber) => {
				if (partNumber === 2) {
					throw new Error("part 2 aborted");
				}
			},
		});
		const storage = new R2Storage(spy.bucket);

		await expect(
			storage.put("test/stream-cancel-on-error", stream, "application/octet-stream"),
		).rejects.toThrow("part 2 aborted");
		expect(cancelled).toBe(true);
		expect(stream.locked).toBe(false);
	});

	test("get returns null for a key that was never stored", async () => {
		const storage = new R2Storage(env.TEST_BUCKET);
		expect(await storage.get("test/none")).toBeNull();
	});

	test("get returns null after delete removes the entry", async () => {
		const storage = new R2Storage(env.TEST_BUCKET);
		await storage.put("test/delete-me", new ArrayBuffer(0), "text/plain");

		await storage.delete("test/delete-me");

		expect(await storage.get("test/delete-me")).toBeNull();
	});

	test("completes a multipart upload across adapter instances with serializable metadata", async () => {
		const upload = await multipartStorage().createMultipartUpload("test/multipart", "text/plain");
		expect(Object.keys(upload).sort()).toEqual(["key", "uploadId"]);
		const firstBytes = new Uint8Array(5 * 1024 * 1024).fill(65);
		const second = await multipartStorage().uploadPart(
			{ ...upload },
			2,
			new Blob(["tail"]).stream(),
		);
		const first = await multipartStorage().uploadPart({ ...upload }, 1, firstBytes.buffer);
		expect(Object.keys(first).sort()).toEqual(["etag", "partNumber"]);
		expect(await multipartStorage().get(upload.key)).toBeNull();
		await expect(
			multipartStorage().completeMultipartUpload({ ...upload }, [{ ...first }, { ...second }]),
		).resolves.toEqual({ size: firstBytes.byteLength + 4 });
		const object = await multipartStorage().get(upload.key);
		expect(object?.contentType).toBe("text/plain");
		const bytes = new Uint8Array(await new Response(object?.body).arrayBuffer());
		expect(bytes.byteLength).toBe(firstBytes.byteLength + 4);
		expect(bytes.subarray(0, firstBytes.length).every((byte) => byte === 65)).toBe(true);
		expect(new TextDecoder().decode(bytes.subarray(firstBytes.length))).toBe("tail");
		await expect(multipartStorage().uploadPart(upload, 3, new Blob(["late"]))).rejects.toThrow();
	});

	test("failed completion retains the upload for retry with replacement part metadata", async () => {
		const storage = multipartStorage();
		const upload = await storage.createMultipartUpload("test/multipart-retry", "text/plain");
		await storage.put(upload.key, new Blob(["existing"]), "text/plain");
		const old = await storage.uploadPart(upload, 1, new Blob(["old"]));
		const replacement = await multipartStorage().uploadPart(upload, 1, new Blob(["replacement"]));
		await expect(multipartStorage().completeMultipartUpload(upload, [old])).rejects.toThrow();
		expect(await new Response((await storage.get(upload.key))?.body).text()).toBe("existing");
		await expect(
			multipartStorage().completeMultipartUpload(upload, [replacement]),
		).resolves.toEqual({ size: 11 });
		expect(await new Response((await storage.get(upload.key))?.body).text()).toBe("replacement");
	});

	test("aborts pending parts without deleting the existing object or another upload", async () => {
		const storage = multipartStorage();
		const upload = await storage.createMultipartUpload("test/multipart-abort", "text/plain");
		await storage.put(upload.key, new Blob(["existing"]), "text/plain");
		const part = await storage.uploadPart(upload, 1, new Blob(["pending"]));
		const other = await storage.createMultipartUpload(upload.key, "text/plain");
		const otherPart = await storage.uploadPart(other, 1, new Blob(["other"]));
		await multipartStorage().abortMultipartUpload({ ...upload });
		await expect(storage.completeMultipartUpload(upload, [part])).rejects.toThrow();
		await expect(storage.uploadPart(upload, 2, new Blob(["late"]))).rejects.toThrow();
		expect(await new Response((await storage.get(upload.key))?.body).text()).toBe("existing");
		await storage.completeMultipartUpload(other, [otherPart]);
		expect(await new Response((await storage.get(upload.key))?.body).text()).toBe("other");
	});

	test("invalid references and part numbers propagate backend errors without aborting", async () => {
		const storage = multipartStorage();
		const upload = await storage.createMultipartUpload("test/multipart-invalid", "text/plain");
		for (const invalid of [
			{ ...upload, key: "wrong" },
			{ ...upload, uploadId: "missing" },
		]) {
			await expect(storage.uploadPart(invalid, 1, new Blob(["part"]))).rejects.toThrow();
			await expect(storage.completeMultipartUpload(invalid, [])).rejects.toThrow();
		}
		await expect(storage.uploadPart(upload, 0, new Blob(["part"]))).rejects.toThrow();
		const part = await storage.uploadPart(upload, 1, new Blob(["valid"]));
		await storage.completeMultipartUpload(upload, [part]);
	});
});
