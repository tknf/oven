/**
 * HMAC-SHA256 webhook verification with timestamp freshness checks, secret
 * rotation, bounded raw-body reading, and optional replay protection backed by a
 * `KeyValueStore`.
 *
 * Uses pure Web Crypto / Web Fetch APIs (no Node-only `Buffer`) so the same
 * verifier runs across Node and Cloudflare Workers.
 */
import type { KeyValueStore } from "../kv/key_value_store.js";
import { decodeBase64Url, encodeBase64Url } from "../support/base64url.js";
import { constantTimeEqual } from "../support/constant_time.js";
import { HMAC_ALGORITHM, importHmacKey } from "../support/hmac.js";
import { warnWeakSecrets } from "../support/secret_strength_warning.js";

/** Supported output/wire encodings for HMAC webhook signatures. */
export type WebhookSignatureEncoding = "hex" | "base64" | "base64url";

/** Options for {@link WebhookVerifier}. */
export type WebhookVerifierOptions = {
	/**
	 * Signing keys. At least one non-empty secret is required. `sign()` uses
	 * `secrets[0]`; `verify()` accepts signatures matching any configured entry
	 * for zero-downtime secret rotation. Prefer high-entropy ~32-byte values.
	 */
	secrets: readonly string[];
	/** Signature header name. Defaults to `"X-Webhook-Signature"`. */
	header?: string;
	/**
	 * Optional separate header carrying the Unix timestamp in seconds. When
	 * omitted, `WebhookVerifier` parses `t=<timestamp>,<scheme>=<signature>`
	 * from `header`.
	 */
	timestampHeader?: string;
	/**
	 * Signature scheme/version prefix (`"v1"` by default). Required to be
	 * non-empty in combined header mode (`t=...,v1=...`); may be `""` in
	 * separate-header mode to accept/emit raw signatures without a prefix.
	 */
	scheme?: string;
	/** Signature byte encoding (`"hex"` by default). */
	encoding?: WebhookSignatureEncoding;
	/** Allowed clock skew / message age in seconds (`300` by default). */
	toleranceSeconds?: number;
	/** Optional store used to reject replayed webhook deliveries within `toleranceSeconds`. */
	replayStore?: KeyValueStore;
	/** Optional delivery-ID header used as the replay key when `replayStore` is enabled. */
	idHeader?: string;
	/** Key prefix inside `replayStore`. Defaults to `"webhook-replay:"`. */
	replayPrefix?: string;
	/** Maximum raw request body bytes to read (`1_048_576` / 1 MiB by default). */
	maxBodyBytes?: number;
};

/** Options for {@link WebhookVerifier.sign}. */
export type WebhookSignOptions = {
	/** Unix timestamp in seconds (defaults to current whole seconds). */
	timestamp?: number;
};

/** Output produced by {@link WebhookVerifier.sign}. */
export type WebhookSignedHeader = {
	header: string;
	value: string;
	signature: string;
	timestamp: number;
	timestampHeader?: string;
};

/** Machine-readable reason returned when {@link WebhookVerifier.verify} rejects a request. */
export type WebhookVerificationFailureReason =
	| "missing-header"
	| "malformed-header"
	| "timestamp-out-of-range"
	| "invalid-signature"
	| "replayed"
	| "body-too-large";

/** Failure result returned by {@link WebhookVerifier.verify}. */
export type WebhookVerificationFailure = {
	ok: false;
	reason: WebhookVerificationFailureReason;
	message: string;
};

/** Result returned by {@link WebhookVerifier.verify}. */
export type WebhookVerificationResult =
	| {
			ok: true;
			rawBody: string;
			timestamp: number;
			id?: string;
	  }
	| WebhookVerificationFailure;

type ParsedSignatureHeaders =
	| {
			ok: true;
			timestamp: number;
			timestampRaw: string;
			candidates: Uint8Array[];
			id?: string;
	  }
	| WebhookVerificationFailure;

const DEFAULT_HEADER = "X-Webhook-Signature";
const DEFAULT_SCHEME = "v1";
const DEFAULT_ENCODING: WebhookSignatureEncoding = "hex";
const DEFAULT_TOLERANCE_SECONDS = 300;
const DEFAULT_REPLAY_PREFIX = "webhook-replay:";
const DEFAULT_MAX_BODY_BYTES = 1_048_576;
const MAX_SIGNATURES_PER_HEADER = 10;
const CANONICAL_TIMESTAMP_PATTERN = /^(?:0|[1-9]\d*)$/;

const textEncoder = new TextEncoder();
const textDecoder = new TextDecoder();

/** Encodes bytes as lowercase hexadecimal. */
const encodeHex = (bytes: Uint8Array): string =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

/** Decodes a hexadecimal string into bytes, returning `null` if invalid. */
const decodeHex = (value: string): Uint8Array | null => {
	if (value.length === 0 || value.length % 2 !== 0 || !/^[0-9a-fA-F]+$/.test(value)) {
		return null;
	}
	const out = new Uint8Array(value.length / 2);
	for (let i = 0; i < value.length; i += 2) {
		out[i / 2] = Number.parseInt(value.slice(i, i + 2), 16);
	}
	return out;
};

/** Encodes bytes as standard Base64. */
const encodeBase64 = (bytes: Uint8Array): string => {
	let binary = "";
	for (const byte of bytes) binary += String.fromCharCode(byte);
	return btoa(binary);
};

/** Decodes a standard Base64 string into bytes, returning `null` if invalid. */
const decodeBase64 = (value: string): Uint8Array | null => {
	if (value.length === 0 || value.length % 4 !== 0 || !/^[A-Za-z0-9+/]*={0,2}$/.test(value)) {
		return null;
	}
	try {
		const binary = atob(value);
		return Uint8Array.from(binary, (char) => char.charCodeAt(0));
	} catch {
		return null;
	}
};

/** Encodes signature bytes according to `encoding`. */
const encodeSignature = (bytes: Uint8Array, encoding: WebhookSignatureEncoding): string => {
	switch (encoding) {
		case "hex":
			return encodeHex(bytes);
		case "base64":
			return encodeBase64(bytes);
		case "base64url":
			return encodeBase64Url(bytes);
	}
};

/** Decodes a signature string according to `encoding`, returning `null` on syntax errors. */
const decodeSignature = (value: string, encoding: WebhookSignatureEncoding): Uint8Array | null => {
	switch (encoding) {
		case "hex":
			return decodeHex(value);
		case "base64":
			return decodeBase64(value);
		case "base64url":
			if (value.length === 0 || value.length % 4 === 1 || !/^[A-Za-z0-9_-]+={0,2}$/.test(value)) {
				return null;
			}
			try {
				return decodeBase64Url(value);
			} catch {
				return null;
			}
	}
};

/** Computes a SHA-256 hex digest of `input` for safe replay-store key construction. */
const sha256Hex = async (input: string): Promise<string> => {
	const digest = await crypto.subtle.digest("SHA-256", textEncoder.encode(input));
	return encodeHex(new Uint8Array(digest));
};

/** Validates that a chunk read from `ReadableStream` is an `ArrayBufferView` and returns a `Uint8Array`. */
const toUint8ArrayChunk = (value: unknown): Uint8Array => {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	throw new TypeError(
		"WebhookVerifier: ReadableStream chunks must be ArrayBufferView instances (e.g. Uint8Array)",
	);
};

/**
 * Verifies (and optionally signs) HMAC-SHA256 webhooks with timestamp tolerance
 * checking and optional `KeyValueStore` replay tracking.
 */
export class WebhookVerifier {
	private readonly secrets: readonly string[];
	private readonly header: string;
	private readonly timestampHeader?: string;
	private readonly scheme: string;
	private readonly encoding: WebhookSignatureEncoding;
	private readonly toleranceSeconds: number;
	private readonly replayStore?: KeyValueStore;
	private readonly idHeader?: string;
	private readonly replayPrefix: string;
	private readonly maxBodyBytes: number;

	constructor(options: WebhookVerifierOptions) {
		if (
			options.secrets.length === 0 ||
			options.secrets.some((secret) => typeof secret !== "string" || secret.length === 0)
		) {
			throw new Error("WebhookVerifier requires at least one non-empty secret in secrets");
		}
		this.secrets = [...options.secrets];
		warnWeakSecrets([...this.secrets], "WebhookVerifier");

		const header = (options.header ?? DEFAULT_HEADER).trim();
		if (header.length === 0) {
			throw new Error("WebhookVerifier: header must be a non-empty string");
		}
		this.header = header;

		if (options.timestampHeader !== undefined) {
			const trimmed = options.timestampHeader.trim();
			if (trimmed.length === 0) {
				throw new Error("WebhookVerifier: timestampHeader must be a non-empty string");
			}
			this.timestampHeader = trimmed;
		}

		const scheme = (options.scheme ?? DEFAULT_SCHEME).trim();
		if (this.timestampHeader === undefined && scheme.length === 0) {
			throw new Error("WebhookVerifier: scheme must be non-empty when timestampHeader is not set");
		}
		this.scheme = scheme;

		this.encoding = options.encoding ?? DEFAULT_ENCODING;

		const toleranceSeconds = options.toleranceSeconds ?? DEFAULT_TOLERANCE_SECONDS;
		if (!Number.isFinite(toleranceSeconds) || toleranceSeconds <= 0) {
			throw new RangeError("WebhookVerifier: toleranceSeconds must be a positive finite number");
		}
		this.toleranceSeconds = toleranceSeconds;

		if (options.idHeader !== undefined) {
			const trimmed = options.idHeader.trim();
			if (trimmed.length === 0) {
				throw new Error("WebhookVerifier: idHeader must be a non-empty string");
			}
			this.idHeader = trimmed;
		}

		this.replayStore = options.replayStore;
		this.replayPrefix = options.replayPrefix ?? DEFAULT_REPLAY_PREFIX;

		const maxBodyBytes = options.maxBodyBytes ?? DEFAULT_MAX_BODY_BYTES;
		if (!Number.isSafeInteger(maxBodyBytes) || maxBodyBytes <= 0) {
			throw new RangeError("WebhookVerifier: maxBodyBytes must be a positive safe integer");
		}
		this.maxBodyBytes = maxBodyBytes;
	}

	/** Computes HMAC-SHA256 signature bytes over `canonical` (`<timestamp>.<rawBody>`) with `secret`. */
	private computeSignature = async (canonical: string, secret: string): Promise<Uint8Array> => {
		const key = await importHmacKey(secret);
		const mac = await crypto.subtle.sign(HMAC_ALGORITHM.name, key, textEncoder.encode(canonical));
		return new Uint8Array(mac);
	};

	/**
	 * Signs `rawBody` with `secrets[0]` and returns the signature header name,
	 * formatted header value, raw encoded signature, timestamp, and optional
	 * separate timestamp header name.
	 */
	readonly sign = async (
		rawBody: string,
		options?: WebhookSignOptions,
	): Promise<WebhookSignedHeader> => {
		const timestamp = options?.timestamp ?? Math.floor(Date.now() / 1000);
		if (!Number.isSafeInteger(timestamp) || timestamp < 0) {
			throw new RangeError("WebhookVerifier#sign: timestamp must be a non-negative integer");
		}

		const canonical = `${timestamp}.${rawBody}`;
		const signature = encodeSignature(
			await this.computeSignature(canonical, this.secrets[0] ?? ""),
			this.encoding,
		);

		if (this.timestampHeader !== undefined) {
			const value = this.scheme.length > 0 ? `${this.scheme}=${signature}` : signature;
			return {
				header: this.header,
				value,
				signature,
				timestamp,
				timestampHeader: this.timestampHeader,
			};
		}

		return {
			header: this.header,
			value: `t=${timestamp},${this.scheme}=${signature}`,
			signature,
			timestamp,
		};
	};

	/** Parses combined or separate signature and timestamp headers without consuming the body. */
	private parseHeaders = (request: Request): ParsedSignatureHeaders => {
		const idRaw = this.idHeader ? request.headers.get(this.idHeader)?.trim() : undefined;
		const id = idRaw && idRaw.length > 0 ? idRaw : undefined;

		if (this.timestampHeader !== undefined) {
			const timestampHeaderValue = request.headers.get(this.timestampHeader)?.trim() ?? "";
			const sigHeaderValue = request.headers.get(this.header)?.trim() ?? "";
			if (timestampHeaderValue.length === 0 || sigHeaderValue.length === 0) {
				return {
					ok: false,
					reason: "missing-header",
					message: "Missing webhook signature or timestamp header",
				};
			}

			if (!CANONICAL_TIMESTAMP_PATTERN.test(timestampHeaderValue)) {
				return {
					ok: false,
					reason: "malformed-header",
					message: "Malformed webhook timestamp header",
				};
			}
			const timestamp = Number(timestampHeaderValue);
			if (!Number.isSafeInteger(timestamp)) {
				return {
					ok: false,
					reason: "malformed-header",
					message: "Malformed webhook timestamp header",
				};
			}

			const entries = sigHeaderValue.split(",").map((entry) => entry.trim());
			if (
				entries.length > MAX_SIGNATURES_PER_HEADER ||
				entries.some((entry) => entry.length === 0)
			) {
				return {
					ok: false,
					reason: "malformed-header",
					message: "Malformed webhook signature header",
				};
			}

			const candidates: Uint8Array[] = [];
			const schemePrefix = this.scheme.length > 0 ? `${this.scheme}=` : "";
			for (const entry of entries) {
				let rawSig = entry;
				if (schemePrefix.length > 0) {
					if (!entry.startsWith(schemePrefix)) {
						return {
							ok: false,
							reason: "malformed-header",
							message: "Malformed webhook signature scheme prefix",
						};
					}
					rawSig = entry.slice(schemePrefix.length).trim();
				}
				const decoded = decodeSignature(rawSig, this.encoding);
				if (!decoded) {
					return {
						ok: false,
						reason: "malformed-header",
						message: "Malformed webhook signature encoding",
					};
				}
				candidates.push(decoded);
			}

			return {
				ok: true,
				timestamp,
				timestampRaw: timestampHeaderValue,
				candidates,
				...(id !== undefined ? { id } : {}),
			};
		}

		const headerValue = request.headers.get(this.header);
		if (headerValue === null || headerValue.trim().length === 0) {
			return {
				ok: false,
				reason: "missing-header",
				message: "Missing webhook signature header",
			};
		}

		let timestampRaw: string | undefined;
		let timestamp: number | undefined;
		const rawSignatures: string[] = [];

		for (const rawPart of headerValue.split(",")) {
			const part = rawPart.trim();
			if (part.length === 0) {
				return {
					ok: false,
					reason: "malformed-header",
					message: "Malformed webhook signature header",
				};
			}
			const eqIndex = part.indexOf("=");
			if (eqIndex <= 0) {
				return {
					ok: false,
					reason: "malformed-header",
					message: "Malformed webhook signature header",
				};
			}
			const key = part.slice(0, eqIndex).trim();
			const val = part.slice(eqIndex + 1).trim();
			if (val.length === 0) {
				return {
					ok: false,
					reason: "malformed-header",
					message: "Malformed webhook signature header",
				};
			}

			if (key === "t") {
				if (timestampRaw !== undefined || !CANONICAL_TIMESTAMP_PATTERN.test(val)) {
					return {
						ok: false,
						reason: "malformed-header",
						message: "Malformed or duplicate webhook timestamp",
					};
				}
				const parsed = Number(val);
				if (!Number.isSafeInteger(parsed)) {
					return {
						ok: false,
						reason: "malformed-header",
						message: "Malformed webhook timestamp",
					};
				}
				timestampRaw = val;
				timestamp = parsed;
			} else if (key === this.scheme) {
				rawSignatures.push(val);
			}
		}

		if (
			timestampRaw === undefined ||
			timestamp === undefined ||
			rawSignatures.length === 0 ||
			rawSignatures.length > MAX_SIGNATURES_PER_HEADER
		) {
			return {
				ok: false,
				reason: "malformed-header",
				message: "Missing timestamp or signatures in webhook header",
			};
		}

		const candidates: Uint8Array[] = [];
		for (const rawSig of rawSignatures) {
			const decoded = decodeSignature(rawSig, this.encoding);
			if (!decoded) {
				return {
					ok: false,
					reason: "malformed-header",
					message: "Malformed webhook signature encoding",
				};
			}
			candidates.push(decoded);
		}

		return {
			ok: true,
			timestamp,
			timestampRaw,
			candidates,
			...(id !== undefined ? { id } : {}),
		};
	};

	/** Reads the raw request body once while enforcing `maxBodyBytes`. */
	private readRawBody = async (
		request: Request,
	): Promise<{ ok: true; rawBody: string } | WebhookVerificationFailure> => {
		const contentLengthHeader = request.headers.get("Content-Length")?.trim();
		if (
			contentLengthHeader !== undefined &&
			/^\d+$/.test(contentLengthHeader) &&
			Number(contentLengthHeader) > this.maxBodyBytes
		) {
			return {
				ok: false,
				reason: "body-too-large",
				message: `Webhook body exceeds maxBodyBytes (${this.maxBodyBytes})`,
			};
		}

		if (request.body === null) {
			return { ok: true, rawBody: "" };
		}

		const reader = request.body.getReader();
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
				if (totalBytes > this.maxBodyBytes) {
					await reader.cancel().catch(() => {});
					return {
						ok: false,
						reason: "body-too-large",
						message: `Webhook body exceeds maxBodyBytes (${this.maxBodyBytes})`,
					};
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
		return { ok: true, rawBody: textDecoder.decode(merged) };
	};

	/**
	 * Verifies an incoming webhook `Request` or Hono `Context` once: validates
	 * signature/timestamp headers, checks `toleranceSeconds`, reads the raw body
	 * within `maxBodyBytes`, compares HMAC signatures in constant time across
	 * `secrets`, and optionally enforces single delivery within `replayStore`.
	 */
	readonly verify = async (
		input: Request | { req: { raw: Request } },
	): Promise<WebhookVerificationResult> => {
		const request = input instanceof Request ? input : input.req.raw;
		const parsed = this.parseHeaders(request);
		if (!parsed.ok) return parsed;

		const nowSeconds = Math.floor(Date.now() / 1000);
		if (Math.abs(nowSeconds - parsed.timestamp) > this.toleranceSeconds) {
			return {
				ok: false,
				reason: "timestamp-out-of-range",
				message: "Webhook timestamp is outside toleranceSeconds",
			};
		}

		const bodyResult = await this.readRawBody(request);
		if (!bodyResult.ok) return bodyResult;

		const canonical = `${parsed.timestampRaw}.${bodyResult.rawBody}`;
		let matched = false;
		for (const secret of this.secrets) {
			const expected = await this.computeSignature(canonical, secret);
			if (parsed.candidates.some((candidate) => constantTimeEqual(candidate, expected))) {
				matched = true;
				break;
			}
		}
		if (!matched) {
			return {
				ok: false,
				reason: "invalid-signature",
				message: "Webhook signature verification failed",
			};
		}

		if (this.replayStore) {
			const replayInput = parsed.id !== undefined ? `id:${parsed.id}` : `msg:${canonical}`;
			const replayKey = `${this.replayPrefix}${await sha256Hex(replayInput)}`;
			if ((await this.replayStore.get(replayKey)) !== null) {
				return {
					ok: false,
					reason: "replayed",
					message: "Webhook has already been processed",
				};
			}
			const replayTtl = Math.max(1, Math.ceil(this.toleranceSeconds * 2));
			await this.replayStore.set(replayKey, "1", replayTtl);
		}

		return {
			ok: true,
			rawBody: bodyResult.rawBody,
			timestamp: parsed.timestamp,
			...(parsed.id !== undefined ? { id: parsed.id } : {}),
		};
	};
}
