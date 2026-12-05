/**
 * `Storage` implementation backed by an R2 bucket.
 *
 * Pass `File`/`Blob` directly rather than calling `file.stream()`. Known-size
 * `Blob`/`ArrayBuffer` bodies go straight to `bucket.put` up to
 * `MULTIPART_PART_SIZE_BYTES` (100 MiB, within R2's [5 MiB, 5 GiB] part bounds)
 * and slice into 100 MiB Multipart Upload parts above that threshold without
 * stream buffering.
 *
 * For a `ReadableStream`, `put` first passes the stream directly to
 * `bucket.put`, which streams known-length inputs (`Request`/`Response` bodies
 * with `Content-Length` or the readable half of a `FixedLengthStream`) with
 * zero JavaScript buffering up to R2's single-put limit (~5 GiB; use
 * `MultipartUploader` for larger known-length streams). Unknown-length streams
 * fall back to O(n) chunking in `STREAM_PART_SIZE_BYTES` (5 MiB, R2's minimum
 * multipart part size), keeping at most one full part in memory at a time and
 * switching to a Multipart Upload once data exceeds 5 MiB (up to ~48.8 GiB across
 * R2's 10,000-part limit)
 * (https://developers.cloudflare.com/r2/objects/upload-objects/#multipart-upload-details).
 */
import type {
	MultipartUpload,
	MultipartUploader,
	MultipartUploadResult,
	UploadedPart,
} from "../storage/multipart_uploader.js";
import { Storage, type StorageObject } from "../storage/storage.js";

/** Threshold for switching known-size `Blob`/`ArrayBuffer` puts to Multipart Upload; also each part's size. */
const MULTIPART_PART_SIZE_BYTES = 100 * 1024 * 1024;

/** Threshold and part size (R2's minimum 5 MiB) for chunking unknown-length `ReadableStream` puts. */
const STREAM_PART_SIZE_BYTES = 5 * 1024 * 1024;

/** Type of a part body accepted by `R2MultipartUpload.uploadPart`. */
type PartData = Blob | ArrayBuffer | Uint8Array;

/** Single chunked stream part along with whether additional bytes follow. */
type StreamPart = {
	data: Uint8Array;
	hasMore: boolean;
};

/** `Storage` implementation backed by an R2 bucket. */
export class R2Storage extends Storage implements MultipartUploader {
	constructor(private readonly bucket: R2Bucket) {
		super();
	}

	/**
	 * Stores `data` under `key`. Prefer passing `File`/`Blob` directly instead of
	 * `file.stream()` so R2 receives a known size without stream buffering; known-length
	 * `ReadableStream`s (`Request`/`Response` bodies with `Content-Length` or
	 * `FixedLengthStream`) pass through directly (up to ~5 GiB; use `MultipartUploader`
	 * above that), while unknown-length streams are chunked in 5 MiB parts (up to ~48.8 GiB).
	 */
	async put(
		key: string,
		data: Blob | ReadableStream | ArrayBuffer,
		contentType: string,
	): Promise<void> {
		const httpMetadata = { contentType };

		if (data instanceof ReadableStream) {
			await this.putStream(key, data, httpMetadata);
			return;
		}

		const size = data instanceof Blob ? data.size : data.byteLength;
		if (size <= MULTIPART_PART_SIZE_BYTES) {
			await this.bucket.put(key, data, { httpMetadata });
			return;
		}
		await this.putMultipart(key, httpMetadata, R2Storage.sliceParts(data, size));
	}

	async get(key: string): Promise<StorageObject | null> {
		const object = await this.bucket.get(key);
		if (!object) return null;
		return {
			body: object.body,
			contentType: object.httpMetadata?.contentType ?? null,
			size: object.size,
			etag: object.httpEtag,
			lastModifiedMs: object.uploaded.getTime(),
		};
	}

	async delete(key: string): Promise<void> {
		await this.bucket.delete(key);
	}

	createMultipartUpload = async (key: string, contentType: string): Promise<MultipartUpload> => {
		const upload = await this.bucket.createMultipartUpload(key, {
			httpMetadata: { contentType },
		});
		return { key: upload.key, uploadId: upload.uploadId };
	};

	uploadPart = async (
		upload: MultipartUpload,
		partNumber: number,
		body: Blob | ReadableStream | ArrayBuffer,
	): Promise<UploadedPart> => {
		const part = await this.bucket
			.resumeMultipartUpload(upload.key, upload.uploadId)
			.uploadPart(partNumber, body);
		return { partNumber: part.partNumber, etag: part.etag };
	};

	completeMultipartUpload = async (
		upload: MultipartUpload,
		parts: UploadedPart[],
	): Promise<MultipartUploadResult> => {
		const object = await this.bucket
			.resumeMultipartUpload(upload.key, upload.uploadId)
			.complete(parts);
		return { size: object.size };
	};

	abortMultipartUpload = async (upload: MultipartUpload): Promise<void> => {
		await this.bucket.resumeMultipartUpload(upload.key, upload.uploadId).abort();
	};

	/**
	 * Passes `stream` straight to `bucket.put` first so known-length streams
	 * (`Request`/`Response` bodies with `Content-Length` or `FixedLengthStream`)
	 * stream without buffering. When R2 rejects an unknown-length stream without
	 * locking it, falls back to chunked upload.
	 */
	private async putStream(
		key: string,
		stream: ReadableStream,
		httpMetadata: R2HTTPMetadata,
	): Promise<void> {
		try {
			await this.bucket.put(key, stream, { httpMetadata });
			return;
		} catch (error) {
			if (!R2Storage.isUnknownLengthStreamError(error) || stream.locked) {
				throw error;
			}
		}

		await this.putChunkedStream(key, stream, httpMetadata);
	}

	/**
	 * Reads at most one `STREAM_PART_SIZE_BYTES` part plus one extra chunk to decide
	 * between a single `bucket.put` (<= 5 MiB) and Multipart Upload (> 5 MiB).
	 */
	private async putChunkedStream(
		key: string,
		stream: ReadableStream,
		httpMetadata: R2HTTPMetadata,
	): Promise<void> {
		const parts = R2Storage.chunk(stream.getReader(), STREAM_PART_SIZE_BYTES);
		try {
			const first = await parts.next();
			if (first.done) {
				await this.bucket.put(key, new Uint8Array(0), { httpMetadata });
				return;
			}

			if (!first.value.hasMore) {
				await parts.return(undefined);
				await this.bucket.put(key, first.value.data, { httpMetadata });
				return;
			}

			await this.putMultipart(
				key,
				httpMetadata,
				(async function* () {
					yield first.value.data;
					for await (const part of parts) {
						yield part.data;
					}
				})(),
			);
		} finally {
			await parts.return(undefined);
		}
	}

	/** Creates a Multipart Upload, uploads `parts` in order, and completes it. Best-effort aborts on failure. */
	private async putMultipart(
		key: string,
		httpMetadata: R2HTTPMetadata,
		parts: AsyncIterable<PartData>,
	): Promise<void> {
		const upload = await this.bucket.createMultipartUpload(key, { httpMetadata });
		try {
			const uploaded: R2UploadedPart[] = [];
			let partNumber = 1;
			for await (const part of parts) {
				uploaded.push(await upload.uploadPart(partNumber, part));
				partNumber += 1;
			}
			await upload.complete(uploaded);
		} catch (error) {
			try {
				await upload.abort();
			} catch {
				console.warn("R2 multipart cleanup failed; an incomplete upload may remain");
			}
			throw error;
		}
	}

	/** Splits a `Blob`/`ArrayBuffer` of known size into fixed-size parts without copying `ArrayBuffer` bytes. */
	private static async *sliceParts(
		data: Blob | ArrayBuffer,
		size: number,
	): AsyncGenerator<PartData> {
		for (let offset = 0; offset < size; offset += MULTIPART_PART_SIZE_BYTES) {
			const end = Math.min(offset + MULTIPART_PART_SIZE_BYTES, size);
			yield data instanceof Blob
				? data.slice(offset, end)
				: new Uint8Array(data, offset, end - offset);
		}
	}

	/**
	 * Reads fixed-size byte parts from a stream in O(n) total work.
	 * A non-final part is yielded once `pendingBytes > size`, confirming more bytes
	 * follow without buffering a second full part. Cancels the reader on early/error exit.
	 */
	private static async *chunk(
		reader: ReadableStreamDefaultReader<Uint8Array>,
		size: number,
	): AsyncGenerator<StreamPart> {
		let pending: Uint8Array[] = [];
		let pendingBytes = 0;
		let completed = false;

		try {
			while (true) {
				const { done, value } = await reader.read();
				if (value !== undefined) {
					const bytes = R2Storage.toUint8ArrayChunk(value);
					if (bytes.byteLength > 0) {
						pending.push(bytes);
						pendingBytes += bytes.byteLength;
					}
				}

				while (pendingBytes > size) {
					const part = new Uint8Array(size);
					let offset = 0;
					let consumed = 0;

					while (offset < size && consumed < pending.length) {
						const piece = pending[consumed];
						const needed = size - offset;
						if (piece.byteLength <= needed) {
							part.set(piece, offset);
							offset += piece.byteLength;
							consumed += 1;
						} else {
							part.set(piece.subarray(0, needed), offset);
							pending[consumed] = piece.subarray(needed);
							offset += needed;
						}
					}

					pending = pending.slice(consumed);
					pendingBytes -= size;
					yield { data: part, hasMore: true };
				}

				if (done) {
					completed = true;
					if (pendingBytes > 0) {
						const data = R2Storage.mergeChunks(pending, pendingBytes);
						pending = [];
						pendingBytes = 0;
						yield { data, hasMore: false };
					}
					return;
				}
			}
		} finally {
			if (!completed) {
				await reader.cancel().catch(() => {});
			}
			reader.releaseLock();
		}
	}

	/** Validates that a stream chunk is an `ArrayBufferView` and normalizes it to a `Uint8Array`. */
	private static toUint8ArrayChunk(value: unknown): Uint8Array {
		if (value instanceof Uint8Array) return value;
		if (ArrayBuffer.isView(value)) {
			return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
		}
		throw new TypeError(
			"R2Storage: ReadableStream chunks must be ArrayBufferView instances (e.g. Uint8Array)",
		);
	}

	/** Combines buffered chunks into a single `Uint8Array` in one allocation. */
	private static mergeChunks(chunks: Uint8Array[], totalBytes: number): Uint8Array {
		if (
			chunks.length === 1 &&
			chunks[0].byteOffset === 0 &&
			chunks[0].byteLength === chunks[0].buffer.byteLength
		) {
			return chunks[0];
		}

		const merged = new Uint8Array(totalBytes);
		let offset = 0;
		for (const chunk of chunks) {
			merged.set(chunk, offset);
			offset += chunk.byteLength;
		}
		return merged;
	}

	/**
	 * Matches `workerd`'s `TypeError` when `R2Bucket.put` rejects a stream without a known
	 * length; guarded against runtime message changes by `test/workers/r2_storage.test.ts`.
	 */
	private static isUnknownLengthStreamError(error: unknown): boolean {
		return (
			error instanceof Error &&
			error.name === "TypeError" &&
			error.message.includes("Provided readable stream must have a known length")
		);
	}
}
