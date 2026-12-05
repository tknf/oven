/**
 * Idempotency-Key middleware for mutating HTTP endpoints, backed by a `KeyValueStore`.
 *
 * Scopes keys by `(scope, method, path, headerKey)` (SHA-256 hashed before storage),
 * compares request body SHA-256 digests to reject key reuse with different payloads (`422`),
 * rejects concurrent in-flight duplicates with `409 Conflict`, and replays stored non-5xx
 * responses with `Idempotency-Replayed: true`.
 *
 * **Eventual-consistency / non-atomicity caveat:** `KeyValueStore` exposes only
 * `get`/`set`/`delete` without atomic check-and-set. On eventually consistent stores
 * (such as Cloudflare KV) or under simultaneous retries hitting before the in-flight marker
 * becomes visible, concurrent requests can still race past the check. When strict
 * exactly-once execution is required across concurrent workers, enforce idempotency with a
 * relational database `UNIQUE` constraint (for example inside a transaction) instead of or
 * alongside this middleware.
 */
import type { Context, Env, MiddlewareHandler, Next } from "hono";
import { cloneRawRequest } from "hono/request";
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

const DEFAULT_TTL_SECONDS = 86_400;
const DEFAULT_IN_FLIGHT_TTL_SECONDS = 60;
const DEFAULT_HEADER = "Idempotency-Key";
const DEFAULT_PREFIX = "idempotency:";
const DEFAULT_METHODS = ["POST", "PUT", "PATCH", "DELETE"] as const;
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const DEFAULT_MAX_KEY_LENGTH = 255;
const BASE64_CHUNK_SIZE = 0x2000;

const NULL_BODY_STATUSES = new Set([204, 205, 304]);

const SKIPPED_RESPONSE_HEADERS = new Set([
	"set-cookie",
	"connection",
	"keep-alive",
	"proxy-authenticate",
	"proxy-authorization",
	"te",
	"trailer",
	"transfer-encoding",
	"upgrade",
	"content-length",
	"content-encoding",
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

		if (record.status === "in_flight") {
			return {
				status: "in_flight",
				bodyHash: record.bodyHash,
				expiresAt: record.expiresAt,
			};
		}

		if (
			record.status === "completed" &&
			typeof record.responseStatus === "number" &&
			Number.isInteger(record.responseStatus) &&
			record.responseStatus >= 100 &&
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

		this.prefix = options?.prefix ?? DEFAULT_PREFIX;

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

		const cloned = await cloneRawRequest(c.req);
		const read = await readStreamBounded(
			cloned.body,
			cloned.headers.get("Content-Length"),
			this.maxRequestBodyBytes,
		);
		if (!read.ok) return { ok: false };

		return { ok: true, hash: await sha256HexBytes(read.bytes) };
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
		const bodyHash = bodyDigest.hash;

		const scopeValue = this.scope ? await this.scope(c) : "";
		const storageKey = `${this.prefix}${await sha256HexString(
			JSON.stringify([scopeValue, method, c.req.path, key]),
		)}`;

		const existing = parseStoredRecord(await this.store.get(storageKey));
		const now = Date.now();
		if (existing !== null && existing.expiresAt > now) {
			if (existing.bodyHash !== bodyHash) {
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
				return new Response(decodedBody, { status: existing.responseStatus, headers });
			}
		}

		const inFlightRecord: InFlightRecord = {
			status: "in_flight",
			bodyHash,
			expiresAt: now + this.inFlightTtlSeconds * 1000,
		};
		await this.store.set(
			storageKey,
			JSON.stringify(inFlightRecord),
			Math.max(1, Math.ceil(this.inFlightTtlSeconds)),
		);

		try {
			await next();
		} catch (error) {
			await this.store.delete(storageKey).catch(() => {});
			throw error;
		}

		if (c.res.status >= 500) {
			await this.store.delete(storageKey).catch(() => {});
			return;
		}

		const responseBytes = NULL_BODY_STATUSES.has(c.res.status)
			? ({ ok: true, bytes: new Uint8Array(0) } as const)
			: await readStreamBounded(
					c.res.clone().body,
					c.res.headers.get("Content-Length"),
					this.maxResponseBodyBytes,
				);

		if (!responseBytes.ok) {
			await this.store.delete(storageKey).catch(() => {});
			return;
		}

		const headers: Array<[string, string]> = [];
		c.res.headers.forEach((value, name) => {
			if (!SKIPPED_RESPONSE_HEADERS.has(name.toLowerCase())) {
				headers.push([name, value]);
			}
		});

		const completedRecord: CompletedRecord = {
			status: "completed",
			bodyHash,
			expiresAt: Date.now() + this.ttlSeconds * 1000,
			responseStatus: c.res.status,
			headers,
			bodyBase64: encodeBase64(responseBytes.bytes),
		};
		await this.store.set(
			storageKey,
			JSON.stringify(completedRecord),
			Math.max(1, Math.ceil(this.ttlSeconds)),
		);
	};
}
