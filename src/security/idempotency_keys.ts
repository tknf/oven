/**
 * Idempotency-Key middleware for mutating HTTP endpoints, backed by a `KeyValueStore`.
 *
 * Scopes keys by `(scope, method, path, headerKey)` (SHA-256 hashed before storage),
 * binds each key to `(queryString, bodyHash)` to reject key reuse with different
 * query parameters or payloads (`422`), rejects concurrent in-flight duplicates with
 * `409 Conflict` (including synchronous same-isolate races via an in-memory map),
 * fences lock cleanup/writes by per-request `lockId`, and replays stored cacheable
 * responses (`2xx`/`3xx`/`4xx` excluding transient `401`, `403`, `404`, `408`, `429`)
 * with `Idempotency-Replayed: true`.
 *
 * **Eventual-consistency / non-atomicity caveat:** `KeyValueStore` exposes only
 * `get`/`set`/`delete` without atomic check-and-set. While same-isolate concurrent
 * races are blocked in memory, on eventually consistent stores (such as Cloudflare KV)
 * or across separate workers/isolates hitting before the in-flight marker becomes
 * visible, concurrent requests can still race past the check. When strict exactly-once
 * execution is required across concurrent workers, enforce idempotency with a
 * relational database `UNIQUE` constraint (for example inside a transaction) instead of
 * or alongside this middleware.
 */
import type { Context, Env, MiddlewareHandler, Next } from "hono";
import type { KeyValueStore } from "../kv/key_value_store.js";

/** Options for {@link IdempotencyKeys}. */
export type IdempotencyKeysOptions<E extends Env = Env> = {
	/** Stored completed-response lifetime in seconds. Defaults to `86_400` (24 hours). */
	ttlSeconds?: number;
	/** In-flight lock lifetime in seconds to recover from crashed requests. Defaults to `60`. */
	inFlightTtlSeconds?: number;
	/** Request header name carrying the client key. Defaults to `"Idempotency-Key"`. */
	header?: string;
	/** Key prefix inside `store`. Defaults to `"idempotency:"`. */
	prefix?: string;
	/** HTTP methods handled by the middleware (case-insensitive). Defaults to `["POST", "PUT", "PATCH", "DELETE"]`. */
	methods?: readonly string[];
	/** When `true`, handled methods missing the idempotency header receive `400`. Defaults to `false`. */
	required?: boolean;
	/**
	 * Optional callback returning a caller/tenant discriminator mixed into the
	 * storage key so one tenant's key cannot inspect or replay another's response.
	 */
	scope?: (c: Context<E>) => string | Promise<string>;
	/** Maximum request body bytes read for payload hashing (`1_048_576` / 1 MiB default). Exceeding returns `413`. */
	maxRequestBodyBytes?: number;
	/** Maximum response body bytes cached (`1_048_576` / 1 MiB default). Larger responses bypass caching and release the lock. */
	maxResponseBodyBytes?: number;
	/** Maximum accepted length for the idempotency header value (`255` default). */
	maxKeyLength?: number;
};

type InFlightRecord = {
	status: "in_flight";
	lockId: string;
	bodyHash: string;
	expiresAt: number;
};

type CompletedRecord = {
	status: "completed";
	bodyHash: string;
	expiresAt: number;
	responseStatus: number;
	headers: Array<[string, string]>;
	bodyBase64: string;
};

type StoredIdempotencyRecord = InFlightRecord | CompletedRecord;

type ActiveKeyEntry = {
	lockId: string;
	bodyHash: string;
	expiresAt: number;
};

const DEFAULT_TTL_SECONDS = 86_400;
const DEFAULT_IN_FLIGHT_TTL_SECONDS = 60;
const DEFAULT_HEADER = "Idempotency-Key";
const DEFAULT_PREFIX = "idempotency:";
const DEFAULT_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_KEY_LENGTH = 255;
const MAX_PREFIX_LENGTH = 128;
const BASE64_CHUNK_SIZE = 0x2000;

const NULL_BODY_STATUSES = new Set([204, 205, 304]);
const NON_CACHEABLE_STATUSES = new Set([401, 403, 404, 408, 429]);

const SKIPPED_RESPONSE_HEADERS = new Set([
	"set-cookie",
	"set-cookie2",
	"clear-site-data",
	"www-authenticate",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"content-length",
	"idempotency-replayed",
]);

const textEncoder = new TextEncoder();

/** Returns `true` if `value` contains ASCII control characters or NUL (`0x00..0x1f`, `0x7f`). */
const hasControlChars = (value: string): boolean => {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f) return true;
	}
	return false;
};

/** Encodes bytes as lowercase hexadecimal. */
const encodeHex = (bytes: Uint8Array): string =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Computes SHA-256 hex digest over `bytes`. */
const sha256HexBytes = async (bytes: Uint8Array<ArrayBuffer>): Promise<string> => {
	const digest = await crypto.subtle.digest("SHA-256", bytes);
	return encodeHex(new Uint8Array(digest));
};

/** Computes SHA-256 hex digest over UTF-8 `text`. */
const sha256HexString = async (text: string): Promise<string> => {
	const encoded = textEncoder.encode(text);
	const copy = new Uint8Array(encoded.byteLength);
	copy.set(encoded);
	return sha256HexBytes(copy);
};

/** Encodes potentially large binary payloads to Base64 in fixed chunks to avoid stack limits. */
const encodeBase64 = (bytes: Uint8Array): string => {
	if (bytes.byteLength === 0) return "";
	let binary = "";
	for (let i = 0; i < bytes.byteLength; i += BASE64_CHUNK_SIZE) {
		const slice = bytes.subarray(i, i + BASE64_CHUNK_SIZE);
		binary += String.fromCharCode(...slice);
	}
	return btoa(binary);
};

/** Decodes a Base64 string into a `Uint8Array<ArrayBuffer>`, returning `null` when malformed. */
const decodeBase64 = (value: string): Uint8Array<ArrayBuffer> | null => {
	if (value.length === 0) return new Uint8Array(0);
	if (value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
		return null;
	}
	try {
		const binary = atob(value);
		return Uint8Array.from(binary, (char) => char.charCodeAt(0));
	} catch {
		return null;
	}
};

/** Validates and narrows an `ArrayBufferView` stream chunk into a `Uint8Array`. */
const toUint8ArrayChunk = (value: unknown): Uint8Array => {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	throw new TypeError("IdempotencyKeys: ReadableStream chunks must be ArrayBufferView instances");
};

/** Reads a stream up to `maxBytes`, returning `"too-large"` without awaiting cloned cancellation. */
const readStreamBounded = async (
	stream: ReadableStream | null,
	contentLengthHeader: string | null,
	maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false }> => {
	const trimmedLen = contentLengthHeader?.trim();
	if (trimmedLen !== undefined && /^\d+$/.test(trimmedLen) && Number(trimmedLen) > maxBytes) {
		return { ok: false };
	}

	if (stream === null) {
		return { ok: true, bytes: new Uint8Array(0) };
	}

	const reader = stream.getReader();
	const chunks: Uint8Array[] = [];
	let totalBytes = 0;

	try {
		while (true) {
			const { done, value } = await reader.read();
			if (done) break;
			if (value === undefined) continue;

			const chunk = toUint8ArrayChunk(value);
			if (chunk.byteLength === 0) continue;

			totalBytes += chunk.byteLength;
			if (totalBytes > maxBytes) {
				/** Avoid awaiting cancellation on cloned streams whose sibling remains unread. */
				void reader.cancel().catch(() => {});
				return { ok: false };
			}
			chunks.push(chunk);
		}
	} finally {
		reader.releaseLock();
	}

	const merged = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, bytes: merged };
};

/** Encodes an unsigned 32-bit integer in big-endian byte order for canonical framing. */
const writeUint32BE = (value: number): Uint8Array => {
	const buf = new Uint8Array(4);
	new DataView(buf.buffer).setUint32(0, value >>> 0, false);
	return buf;
};

/**
 * Deterministically serializes `FormData` entries (`string` and `Blob`/`File`) so
 * repeated `multipart/form-data` requests hash identically across random boundaries
 * while bounding read bytes by `maxBytes`.
 */
const serializeFormDataBounded = async (
	formData: FormData,
	maxBytes: number,
): Promise<{ ok: true; bytes: Uint8Array<ArrayBuffer> } | { ok: false }> => {
	const chunks: Uint8Array[] = [];
	let payloadBytes = 0;

	for (const [key, value] of formData.entries()) {
		const keyBytes = textEncoder.encode(key);
		payloadBytes += keyBytes.byteLength;
		if (payloadBytes > maxBytes) return { ok: false };

		if (typeof value === "string") {
			const valBytes = textEncoder.encode(value);
			payloadBytes += valBytes.byteLength;
			if (payloadBytes > maxBytes) return { ok: false };

			chunks.push(
				new Uint8Array([0]),
				writeUint32BE(keyBytes.byteLength),
				keyBytes,
				writeUint32BE(valBytes.byteLength),
				valBytes,
			);
		} else {
			const fileName = "name" in value && typeof value.name === "string" ? value.name : "";
			const nameBytes = textEncoder.encode(fileName);
			const typeBytes = textEncoder.encode(value.type);
			payloadBytes += nameBytes.byteLength + typeBytes.byteLength;
			if (payloadBytes > maxBytes || payloadBytes + value.size > maxBytes) return { ok: false };
			const fileBytes = new Uint8Array(await value.arrayBuffer());
			payloadBytes += fileBytes.byteLength;
			if (payloadBytes > maxBytes) return { ok: false };

			chunks.push(
				new Uint8Array([1]),
				writeUint32BE(keyBytes.byteLength),
				keyBytes,
				writeUint32BE(nameBytes.byteLength),
				nameBytes,
				writeUint32BE(typeBytes.byteLength),
				typeBytes,
				writeUint32BE(fileBytes.byteLength),
				fileBytes,
			);
		}
	}

	const totalBytes = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
	const merged = new Uint8Array(totalBytes);
	let offset = 0;
	for (const chunk of chunks) {
		merged.set(chunk, offset);
		offset += chunk.byteLength;
	}
	return { ok: true, bytes: merged };
};

/** Returns whether responses with `status` are eligible for idempotency caching. */
const shouldCacheResponse = (status: number): boolean =>
	status >= 200 && status < 500 && !NON_CACHEABLE_STATUSES.has(status);

/** Validates parsed header pairs from JSON storage. */
const isHeaderTupleArray = (value: unknown): value is Array<[string, string]> => {
	if (!Array.isArray(value)) return false;
	return value.every(
		(entry) =>
			Array.isArray(entry) &&
			entry.length === 2 &&
			typeof entry[0] === "string" &&
			typeof entry[1] === "string",
	);
};

/** Parses and validates a stored idempotency JSON entry. Returns `null` for missing/corrupt entries. */
const parseStoredRecord = (raw: string | null): StoredIdempotencyRecord | null => {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (typeof parsed !== "object" || parsed === null) return null;

		const record = parsed as Record<string, unknown>;
		if (typeof record.bodyHash !== "string" || typeof record.expiresAt !== "number") {
			return null;
		}
		if (!Number.isFinite(record.expiresAt)) return null;

		if (
			record.status === "in_flight" &&
			typeof record.lockId === "string" &&
			record.lockId.length > 0
		) {
			return {
				status: "in_flight",
				lockId: record.lockId,
				bodyHash: record.bodyHash,
				expiresAt: record.expiresAt,
			};
		}

		if (
			record.status === "completed" &&
			typeof record.responseStatus === "number" &&
			Number.isInteger(record.responseStatus) &&
			record.responseStatus >= 200 &&
			record.responseStatus <= 599 &&
			isHeaderTupleArray(record.headers) &&
			typeof record.bodyBase64 === "string"
		) {
			return {
				status: "completed",
				bodyHash: record.bodyHash,
				expiresAt: record.expiresAt,
				responseStatus: record.responseStatus,
				headers: record.headers,
				bodyBase64: record.bodyBase64,
			};
		}

		return null;
	} catch {
		return null;
	}
};

/**
 * Hono middleware that deduplicates mutating requests using an `Idempotency-Key`
 * header and a `KeyValueStore`. See the module doc for eventual-consistency caveats.
 */
export class IdempotencyKeys<E extends Env = Env> {
	private readonly store: KeyValueStore;
	private readonly ttlSeconds: number;
	private readonly inFlightTtlSeconds: number;
	private readonly header: string;
	private readonly prefix: string;
	private readonly methods: ReadonlySet<string>;
	private readonly required: boolean;
	private readonly scope?: (c: Context<E>) => string | Promise<string>;
	private readonly maxRequestBodyBytes: number;
	private readonly maxResponseBodyBytes: number;
	private readonly maxKeyLength: number;
	private readonly activeKeys = new Map<string, ActiveKeyEntry>();

	constructor(store: KeyValueStore, options?: IdempotencyKeysOptions<E>) {
		this.store = store;

		const ttlSeconds = options?.ttlSeconds ?? DEFAULT_TTL_SECONDS;
		if (!Number.isFinite(ttlSeconds) || ttlSeconds <= 0) {
			throw new RangeError("IdempotencyKeys: ttlSeconds must be a positive finite number");
		}
		this.ttlSeconds = ttlSeconds;

		const inFlightTtlSeconds = options?.inFlightTtlSeconds ?? DEFAULT_IN_FLIGHT_TTL_SECONDS;
		if (!Number.isFinite(inFlightTtlSeconds) || inFlightTtlSeconds <= 0) {
			throw new RangeError("IdempotencyKeys: inFlightTtlSeconds must be a positive finite number");
		}
		this.inFlightTtlSeconds = inFlightTtlSeconds;

		const header = (options?.header ?? DEFAULT_HEADER).trim();
		if (header.length === 0) {
			throw new Error("IdempotencyKeys: header must be a non-empty string");
		}
		this.header = header;

		const prefix = options?.prefix ?? DEFAULT_PREFIX;
		if (
			typeof prefix !== "string" ||
			prefix.trim().length === 0 ||
			prefix.length > MAX_PREFIX_LENGTH ||
			hasControlChars(prefix)
		) {
			throw new RangeError(
				"IdempotencyKeys: prefix must be a non-empty string (at most 128 characters) without control characters",
			);
		}
		this.prefix = prefix;

		const methodList = options?.methods ?? DEFAULT_METHODS;
		if (methodList.length === 0) {
			throw new Error("IdempotencyKeys: methods must contain at least one HTTP method");
		}
		const normalizedMethods = new Set<string>();
		for (const method of methodList) {
			const trimmed = method.trim().toUpperCase();
			if (trimmed.length === 0) {
				throw new Error("IdempotencyKeys: methods entries must be non-empty strings");
			}
			normalizedMethods.add(trimmed);
		}
		this.methods = normalizedMethods;

		this.required = options?.required ?? false;
		this.scope = options?.scope;

		const maxRequestBodyBytes = options?.maxRequestBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
		if (!Number.isSafeInteger(maxRequestBodyBytes) || maxRequestBodyBytes <= 0) {
			throw new RangeError("IdempotencyKeys: maxRequestBodyBytes must be a positive safe integer");
		}
		this.maxRequestBodyBytes = maxRequestBodyBytes;

		const maxResponseBodyBytes = options?.maxResponseBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
		if (!Number.isSafeInteger(maxResponseBodyBytes) || maxResponseBodyBytes <= 0) {
			throw new RangeError("IdempotencyKeys: maxResponseBodyBytes must be a positive safe integer");
		}
		this.maxResponseBodyBytes = maxResponseBodyBytes;

		const maxKeyLength = options?.maxKeyLength ?? DEFAULT_MAX_KEY_LENGTH;
		if (!Number.isSafeInteger(maxKeyLength) || maxKeyLength <= 0) {
			throw new RangeError("IdempotencyKeys: maxKeyLength must be a positive safe integer");
		}
		this.maxKeyLength = maxKeyLength;
	}

	/** Reads and SHA-256 hashes the request body without consuming `c.req` for downstream handlers. */
	private hashRequestBody = async (
		c: Context<E>,
	): Promise<{ ok: true; hash: string } | { ok: false }> => {
		const contentLengthHeader = c.req.raw.headers.get("Content-Length");
		const trimmedLen = contentLengthHeader?.trim();
		if (
			trimmedLen !== undefined &&
			/^\d+$/.test(trimmedLen) &&
			Number(trimmedLen) > this.maxRequestBodyBytes
		) {
			return { ok: false };
		}

		if (c.req.raw.body === null) {
			return { ok: true, hash: await sha256HexBytes(new Uint8Array(0)) };
		}

		if (!c.req.raw.bodyUsed) {
			const cloned = c.req.raw.clone();
			const read = await readStreamBounded(
				cloned.body,
				cloned.headers.get("Content-Length"),
				this.maxRequestBodyBytes,
			);
			if (!read.ok) return { ok: false };
			return { ok: true, hash: await sha256HexBytes(read.bytes) };
		}

		const bodyCache = c.req.bodyCache;
		/**
		 * Parsed form data comes first so the hash stays independent of the multipart
		 * boundary. Hono 5 also caches the raw bytes as `arrayBuffer` after a form parse,
		 * while Hono 4 caches only the first representation that was read.
		 */
		if (bodyCache.formData !== undefined) {
			const formData = await Promise.resolve(bodyCache.formData);
			const serialized = await serializeFormDataBounded(formData, this.maxRequestBodyBytes);
			if (!serialized.ok) return { ok: false };
			return { ok: true, hash: await sha256HexBytes(serialized.bytes) };
		}
		if (bodyCache.arrayBuffer !== undefined) {
			const bytes = new Uint8Array(await Promise.resolve(bodyCache.arrayBuffer));
			if (bytes.byteLength > this.maxRequestBodyBytes) return { ok: false };
			return { ok: true, hash: await sha256HexBytes(bytes) };
		}
		if (bodyCache.blob !== undefined) {
			const blob = await Promise.resolve(bodyCache.blob);
			if (blob.size > this.maxRequestBodyBytes) return { ok: false };
			const bytes = new Uint8Array(await blob.arrayBuffer());
			if (bytes.byteLength > this.maxRequestBodyBytes) return { ok: false };
			return { ok: true, hash: await sha256HexBytes(bytes) };
		}
		if (bodyCache.text !== undefined) {
			const text = await Promise.resolve(bodyCache.text);
			const encoded = textEncoder.encode(text);
			if (encoded.byteLength > this.maxRequestBodyBytes) return { ok: false };
			const copy = new Uint8Array(encoded.byteLength);
			copy.set(encoded);
			return { ok: true, hash: await sha256HexBytes(copy) };
		}
		/** Hono 4 caches a `c.req.json()` read as `json`; Hono 5 caches its text instead. */
		if ("json" in bodyCache && bodyCache.json !== undefined) {
			const encoded = textEncoder.encode(JSON.stringify(await Promise.resolve(bodyCache.json)));
			if (encoded.byteLength > this.maxRequestBodyBytes) return { ok: false };
			const copy = new Uint8Array(encoded.byteLength);
			copy.set(encoded);
			return { ok: true, hash: await sha256HexBytes(copy) };
		}

		throw new TypeError(
			"IdempotencyKeys: request body has already been consumed without Hono bodyCache",
		);
	};

	/** Deletes the in-flight marker only if this request's `lockId` still owns it. */
	private releaseOwnedLock = async (storageKey: string, lockId: string): Promise<void> => {
		const current = parseStoredRecord(await this.store.get(storageKey));
		if (current?.status === "in_flight" && current.lockId === lockId) {
			await this.store.delete(storageKey);
		}
	};

	/** Commits a completed response only if no newer request has claimed the lock. */
	private commitOwnedRecord = async (
		storageKey: string,
		lockId: string,
		completedRecord: CompletedRecord,
	): Promise<void> => {
		const current = parseStoredRecord(await this.store.get(storageKey));
		if (current === null || (current.status === "in_flight" && current.lockId === lockId)) {
			await this.store.set(
				storageKey,
				JSON.stringify(completedRecord),
				Math.max(1, Math.ceil(this.ttlSeconds)),
			);
		}
	};

	/** Arrow-function middleware field so `app.use(idempotency.use)` can be passed by reference. */
	readonly use: MiddlewareHandler<E> = async (c: Context<E>, next: Next) => {
		const method = c.req.method.toUpperCase();
		if (!this.methods.has(method)) {
			await next();
			return;
		}

		const rawHeader = c.req.header(this.header);
		if (rawHeader === undefined) {
			if (this.required) {
				return c.text(`Missing ${this.header} header`, 400);
			}
			await next();
			return;
		}

		const key = rawHeader.trim();
		if (key.length === 0 || key.length > this.maxKeyLength || hasControlChars(key)) {
			return c.text(`Invalid ${this.header} header`, 400);
		}

		const bodyDigest = await this.hashRequestBody(c);
		if (!bodyDigest.ok) {
			return c.text("Payload Too Large", 413);
		}
		const requestFingerprint = await sha256HexString(
			JSON.stringify([new URL(c.req.url).search, bodyDigest.hash]),
		);

		const scopeValue = this.scope ? await this.scope(c) : "";
		const storageKey = `${this.prefix}${await sha256HexString(
			JSON.stringify([scopeValue, method, c.req.path, key]),
		)}`;

		const now = Date.now();
		const localActive = this.activeKeys.get(storageKey);
		if (localActive !== undefined && localActive.expiresAt > now) {
			if (localActive.bodyHash !== requestFingerprint) {
				return c.text(
					"Idempotency key has already been used with a different request payload",
					422,
				);
			}
			return c.text("A request with this Idempotency-Key is currently in progress", 409);
		}

		const lockId = crypto.randomUUID();
		this.activeKeys.set(storageKey, {
			lockId,
			bodyHash: requestFingerprint,
			expiresAt: now + this.inFlightTtlSeconds * 1000,
		});

		try {
			const existing = parseStoredRecord(await this.store.get(storageKey));
			const checkNow = Date.now();
			if (existing !== null && existing.expiresAt > checkNow) {
				if (existing.bodyHash !== requestFingerprint) {
					return c.text(
						"Idempotency key has already been used with a different request payload",
						422,
					);
				}

				if (existing.status === "in_flight") {
					return c.text("A request with this Idempotency-Key is currently in progress", 409);
				}

				const decodedBody = NULL_BODY_STATUSES.has(existing.responseStatus)
					? null
					: decodeBase64(existing.bodyBase64);
				if (decodedBody !== null || NULL_BODY_STATUSES.has(existing.responseStatus)) {
					const headers = new Headers();
					for (const [name, value] of existing.headers) {
						headers.append(name, value);
					}
					headers.set("Idempotency-Replayed", "true");
					return c.newResponse(
						decodedBody,
						new Response(null, { status: existing.responseStatus, headers }),
					);
				}
			}

			const inFlightRecord: InFlightRecord = {
				status: "in_flight",
				lockId,
				bodyHash: requestFingerprint,
				expiresAt: checkNow + this.inFlightTtlSeconds * 1000,
			};
			await this.store.set(
				storageKey,
				JSON.stringify(inFlightRecord),
				Math.max(1, Math.ceil(this.inFlightTtlSeconds)),
			);

			try {
				await next();
			} catch (error) {
				await this.releaseOwnedLock(storageKey, lockId).catch(() => {});
				throw error;
			}

			if (!shouldCacheResponse(c.res.status)) {
				await this.releaseOwnedLock(storageKey, lockId).catch(() => {});
				return;
			}

			const contentType = c.res.headers.get("Content-Type")?.toLowerCase() ?? "";
			const isEventStream = contentType.split(";", 1)[0]?.trim() === "text/event-stream";
			const resContentLength = c.res.headers.get("Content-Length")?.trim();
			const isOversizedHeader =
				resContentLength !== undefined &&
				/^\d+$/.test(resContentLength) &&
				Number(resContentLength) > this.maxResponseBodyBytes;
			if (isEventStream || isOversizedHeader) {
				await this.releaseOwnedLock(storageKey, lockId).catch(() => {});
				return;
			}

			try {
				const responseBytes = NULL_BODY_STATUSES.has(c.res.status)
					? ({ ok: true, bytes: new Uint8Array(0) } as const)
					: await readStreamBounded(
							c.res.clone().body,
							c.res.headers.get("Content-Length"),
							this.maxResponseBodyBytes,
						);

				if (!responseBytes.ok) {
					await this.releaseOwnedLock(storageKey, lockId).catch(() => {});
					return;
				}

				const connectionNominated = new Set<string>();
				const connectionHeader = c.res.headers.get("Connection");
				if (connectionHeader) {
					for (const token of connectionHeader.split(",")) {
						const trimmed = token.trim().toLowerCase();
						if (trimmed.length > 0) connectionNominated.add(trimmed);
					}
				}

				const headers: Array<[string, string]> = [];
				c.res.headers.forEach((value, name) => {
					const lower = name.toLowerCase();
					if (!SKIPPED_RESPONSE_HEADERS.has(lower) && !connectionNominated.has(lower)) {
						headers.push([name, value]);
					}
				});

				const completedRecord: CompletedRecord = {
					status: "completed",
					bodyHash: requestFingerprint,
					expiresAt: Date.now() + this.ttlSeconds * 1000,
					responseStatus: c.res.status,
					headers,
					bodyBase64: encodeBase64(responseBytes.bytes),
				};
				await this.commitOwnedRecord(storageKey, lockId, completedRecord);
			} catch {
				await this.releaseOwnedLock(storageKey, lockId).catch(() => {});
			}
		} finally {
			const currentActive = this.activeKeys.get(storageKey);
			if (currentActive?.lockId === lockId) {
				this.activeKeys.delete(storageKey);
			}
		}
	};
}
