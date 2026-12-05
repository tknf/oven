/**
 * Safe HTTP file delivery helper (`storageResponse`) for streaming `Storage`
 * objects through Hono handlers with security headers, safe `Content-Disposition`
 * handling, MIME allowlisting, conditional requests (`ETag`/`Last-Modified`),
 * and byte `Range` / `If-Range` support.
 */
import type { Context } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Storage, StorageObject } from "./storage.js";

/** Supported `Content-Disposition` delivery modes. */
export type StorageResponseDisposition = "attachment" | "inline";

/** Options for {@link storageResponse}. */
export type StorageResponseOptions = {
	/**
	 * Delivery disposition (`"attachment"` by default). `"inline"` is downgraded
	 * to `"attachment"` unless the MIME type is allowed by `inlineTypes` and not
	 * an active-content type.
	 */
	disposition?: StorageResponseDisposition;
	/** Download filename included in `Content-Disposition` after path/control sanitization. */
	filename?: string;
	/** MIME allowlist used when `disposition` is `"inline"`. Defaults to {@link DEFAULT_SAFE_INLINE_TYPES}. */
	inlineTypes?: readonly string[];
	/** Overrides `StorageObject#contentType` when provided. */
	contentType?: string;
	/** Overrides `StorageObject#etag` for `ETag`, `If-None-Match`, and `If-Range`. */
	etag?: string;
	/** Overrides `StorageObject#lastModifiedMs` (epoch ms) for `Last-Modified` and `If-Modified-Since`. */
	lastModifiedMs?: number;
	/** Sets `Cache-Control` on delivered (`200`/`206`/`304`) responses when provided. */
	cacheControl?: string;
	/** Enables HTTP `Range` / `If-Range` partial delivery (defaults to `true`). */
	acceptRanges?: boolean;
};

/** Default MIME types permitted for `disposition: "inline"`. */
export const DEFAULT_SAFE_INLINE_TYPES: readonly string[] = [
	"image/png",
	"image/jpeg",
	"image/gif",
	"image/webp",
	"image/avif",
	"application/pdf",
	"text/plain",
	"audio/mpeg",
	"audio/ogg",
	"audio/wav",
	"audio/webm",
	"video/mp4",
	"video/webm",
	"video/ogg",
];

/** Active-content MIME types that must always be served as `attachment`. */
const DISALLOWED_INLINE_MIME_TYPES = new Set([
	"text/html",
	"application/xhtml+xml",
	"image/svg+xml",
	"text/xml",
	"application/xml",
	"text/javascript",
	"text/x-javascript",
	"text/javascript1.0",
	"text/javascript1.1",
	"text/javascript1.2",
	"text/javascript1.3",
	"text/javascript1.4",
	"text/javascript1.5",
	"text/jscript",
	"text/livescript",
	"text/x-ecmascript",
	"application/javascript",
	"application/x-javascript",
	"application/ecmascript",
	"application/x-ecmascript",
	"application/x-shockwave-flash",
	"text/ecmascript",
	"text/xsl",
	"multipart/x-mixed-replace",
	"multipart/related",
	"message/rfc822",
]);

/** BiDi isolate/override code points stripped from filenames. */
const BIDI_CODE_POINTS = new Set([
	0x200e, 0x200f, 0x202a, 0x202b, 0x202c, 0x202d, 0x202e, 0x2066, 0x2067, 0x2068, 0x2069,
]);

/** Valid RFC 9110 `type/subtype` token syntax. */
const MIME_ESSENCE_PATTERN = /^[a-z0-9!#$&^_.+-]+\/[a-z0-9!#$&^_.+-]+$/;

type ParsedEtag = {
	tag: string;
	weak: boolean;
	headerValue: string;
};

type ParsedRangeResult =
	| { kind: "satisfiable"; start: number; end: number }
	| { kind: "unsatisfiable" };

/** Returns `true` if `value` contains ASCII control chars or non-ASCII characters (`< 0x20` or `> 0x7e`). */
const hasInvalidHeaderChars = (value: string): boolean => {
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code > 0x7e) return true;
	}
	return false;
};

/** Cancels an unused `ReadableStream`, ignoring errors from already-closed streams. */
const cancelStream = async (stream: ReadableStream): Promise<void> => {
	try {
		await stream.cancel();
	} catch {
		// Ignore cancellation failures when discarding unused streams.
	}
};

/** Parses strong or weak entity tags (`"..."` or `W/"..."`) into canonical header form. */
const parseEtag = (raw: string | undefined): ParsedEtag | undefined => {
	if (raw === undefined) return undefined;
	const trimmed = raw.trim();
	if (trimmed.length === 0 || hasInvalidHeaderChars(trimmed)) {
		throw new Error("storageResponse: etag must not be empty or contain invalid characters");
	}

	let weak = false;
	let tagBody = trimmed;
	if (tagBody.startsWith("W/") || tagBody.startsWith("w/")) {
		weak = true;
		tagBody = tagBody.slice(2);
	}
	if (tagBody.startsWith('"') && tagBody.endsWith('"') && tagBody.length >= 2) {
		tagBody = tagBody.slice(1, -1);
	}
	if (tagBody.length === 0 || tagBody.includes('"') || hasInvalidHeaderChars(tagBody)) {
		throw new Error("storageResponse: etag contains invalid characters");
	}

	return {
		tag: tagBody,
		weak,
		headerValue: weak ? `W/"${tagBody}"` : `"${tagBody}"`,
	};
};

/** Safely parses backend-supplied `object.etag`, ignoring malformed values rather than failing delivery. */
const tryParseEtag = (raw: string | undefined): ParsedEtag | undefined => {
	try {
		return parseEtag(raw);
	} catch {
		return undefined;
	}
};

/** Resolves a safe `Content-Type` header and normalized MIME essence. */
const resolveContentType = (
	rawContentType: string | null | undefined,
): { headerValue: string; essence: string } => {
	const candidate = rawContentType?.trim() ?? "";
	if (candidate.length === 0 || candidate.includes(",") || hasInvalidHeaderChars(candidate)) {
		return { headerValue: "application/octet-stream", essence: "application/octet-stream" };
	}

	const essence = candidate.split(";")[0]?.trim().toLowerCase() ?? "";
	if (!MIME_ESSENCE_PATTERN.test(essence)) {
		return { headerValue: "application/octet-stream", essence: "application/octet-stream" };
	}

	return { headerValue: candidate, essence };
};

/** Returns `true` for active-content MIME types that must never be served inline. */
const isUnsafeInlineMimeType = (essence: string): boolean =>
	DISALLOWED_INLINE_MIME_TYPES.has(essence) ||
	essence.endsWith("+xml") ||
	essence.endsWith("+html");

/** Matches an exact MIME essence or a concrete `type` wildcard pattern (rejecting catch-all wildcards). */
const matchesInlinePattern = (essence: string, pattern: string): boolean => {
	const normalized = pattern.trim().toLowerCase();
	if (normalized.length === 0 || normalized === "*/*") return false;
	if (normalized.endsWith("/*")) {
		const prefix = normalized.slice(0, -1);
		return prefix.length > 1 && essence.startsWith(prefix);
	}
	return essence === normalized;
};

/** Strips control characters, BiDi overrides, and unpaired UTF-16 surrogates from a filename segment. */
const stripUnsafeFilenameChars = (value: string): string => {
	let result = "";
	for (let i = 0; i < value.length; i += 1) {
		const code = value.charCodeAt(i);
		if (code < 0x20 || code === 0x7f || BIDI_CODE_POINTS.has(code)) continue;
		if (code >= 0xd800 && code <= 0xdbff) {
			const next = i + 1 < value.length ? value.charCodeAt(i + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				result += value[i] + value[i + 1];
				i += 1;
			}
			continue;
		}
		if (code >= 0xdc00 && code <= 0xdfff) continue;
		result += value[i];
	}
	return result;
};

/** Builds an ASCII quoted-string fallback filename without non-ASCII or separator characters. */
const buildAsciiFallback = (sanitized: string): string => {
	let fallback = "";
	for (let i = 0; i < sanitized.length; i += 1) {
		const ch = sanitized[i] ?? "";
		const code = sanitized.charCodeAt(i);
		if (code < 0x20 || code > 0x7e || ch === '"' || ch === "\\" || ch === ";") {
			fallback += "_";
		} else {
			fallback += ch;
		}
	}
	fallback = fallback.trim();

	const extMatch = /(\.[A-Za-z0-9]{1,16})$/.exec(fallback);
	const stem = extMatch ? fallback.slice(0, -extMatch[0].length) : fallback;
	if (/^[._\s]*$/.test(stem)) {
		return extMatch ? `download${extMatch[0]}` : "download";
	}
	return fallback;
};

/** Encodes a filename parameter value per RFC 5987 (`attr-char`). */
const encodeRfc5987 = (value: string): string =>
	encodeURIComponent(value).replace(
		/['()*]/g,
		(ch) => `%${ch.charCodeAt(0).toString(16).toUpperCase()}`,
	);

/** Formats `Content-Disposition`, sanitizing optional filename against path traversal and header injection. */
const formatContentDisposition = (
	disposition: StorageResponseDisposition,
	filename?: string,
): string => {
	if (filename === undefined) return disposition;

	const basename = filename.split(/[\\/]/).pop() ?? "";
	const sanitized = stripUnsafeFilenameChars(basename)
		.replace(/^[\s.]+/, "")
		.trim();
	if (sanitized.length === 0) return disposition;

	const asciiFallback = buildAsciiFallback(sanitized);
	if (sanitized === asciiFallback) {
		return `${disposition}; filename="${asciiFallback}"`;
	}

	return `${disposition}; filename="${asciiFallback}"; filename*=UTF-8''${encodeRfc5987(sanitized)}`;
};

/** Evaluates `If-None-Match` (including `*`) and `If-Modified-Since` without mutating response headers. */
const isNotModified = (
	c: Context,
	resolvedEtag: ParsedEtag | undefined,
	lastModifiedMs: number | undefined,
): boolean => {
	const ifNoneMatch = c.req.header("If-None-Match");
	if (ifNoneMatch !== undefined) {
		if (ifNoneMatch.trim() === "*") return true;
		if (resolvedEtag === undefined) return false;
		return ifNoneMatch
			.split(",")
			.map((candidate) =>
				candidate
					.trim()
					.replace(/^[Ww]\//, "")
					.replace(/^"(.*)"$/, "$1"),
			)
			.some((candidate) => candidate === resolvedEtag.tag);
	}

	const ifModifiedSince = c.req.header("If-Modified-Since");
	if (ifModifiedSince !== undefined && lastModifiedMs !== undefined) {
		const since = Date.parse(ifModifiedSince);
		if (Number.isNaN(since)) return false;
		return Math.floor(lastModifiedMs / 1000) <= Math.floor(since / 1000);
	}

	return false;
};

/** Evaluates HTTP `If-Range` against strong ETags and `Last-Modified` timestamps (RFC 9110 §13.1.5). */
const matchesIfRange = (
	ifRange: string,
	resolvedEtag: ParsedEtag | undefined,
	lastModifiedMs: number | undefined,
): boolean => {
	const trimmed = ifRange.trim();
	if (trimmed.length === 0) return false;
	if (trimmed.startsWith("W/") || trimmed.startsWith("w/")) return false;

	if (trimmed.startsWith('"')) {
		return resolvedEtag !== undefined && !resolvedEtag.weak && resolvedEtag.headerValue === trimmed;
	}

	if (lastModifiedMs === undefined) return false;
	const parsedSince = Date.parse(trimmed);
	if (Number.isNaN(parsedSince)) return false;
	return Math.floor(lastModifiedMs / 1000) === Math.floor(parsedSince / 1000);
};

/** Checks syntactic validity of a single `bytes=...` range header before buffering unknown sizes. */
const hasSyntacticallyValidSingleRange = (rangeHeader: string): boolean => {
	const match = /^bytes=(.+)$/i.exec(rangeHeader.trim());
	if (!match) return false;
	const spec = match[1]?.trim() ?? "";
	const bounds = /^(\d*)-(\d*)$/.exec(spec);
	if (!bounds) return false;

	const startRaw = bounds[1] ?? "";
	const endRaw = bounds[2] ?? "";
	if (startRaw === "" && endRaw === "") return false;
	if (startRaw === "") return BigInt(endRaw) > 0n;
	if (endRaw === "") return true;
	return BigInt(endRaw) >= BigInt(startRaw);
};

/** Parses a single `bytes=...` byte-range specifier against `totalSize` using `BigInt` bounds. */
const parseRangeHeader = (rangeHeader: string, totalSize: number): ParsedRangeResult => {
	const match = /^bytes=(.+)$/i.exec(rangeHeader.trim());
	if (!match) return { kind: "unsatisfiable" };
	const spec = match[1]?.trim() ?? "";
	const bounds = /^(\d*)-(\d*)$/.exec(spec);
	if (!bounds) return { kind: "unsatisfiable" };

	const startRaw = bounds[1] ?? "";
	const endRaw = bounds[2] ?? "";
	if ((startRaw === "" && endRaw === "") || totalSize <= 0) {
		return { kind: "unsatisfiable" };
	}

	const totalBig = BigInt(totalSize);

	if (startRaw === "") {
		const suffix = BigInt(endRaw);
		if (suffix <= 0n) {
			return { kind: "unsatisfiable" };
		}
		const clampedSuffix = suffix > totalBig ? totalSize : Number(suffix);
		return {
			kind: "satisfiable",
			start: Math.max(0, totalSize - clampedSuffix),
			end: totalSize - 1,
		};
	}

	const startBig = BigInt(startRaw);
	if (startBig >= totalBig) {
		return { kind: "unsatisfiable" };
	}
	const start = Number(startBig);

	if (endRaw === "") {
		return { kind: "satisfiable", start, end: totalSize - 1 };
	}

	const requestedEndBig = BigInt(endRaw);
	if (requestedEndBig < startBig) {
		return { kind: "unsatisfiable" };
	}

	const end = requestedEndBig >= totalBig ? totalSize - 1 : Number(requestedEndBig);
	return { kind: "satisfiable", start, end };
};

/** Converts any `ArrayBufferView` stream chunk into a plain `Uint8Array`. */
const toUint8ArrayChunk = (value: unknown): Uint8Array => {
	if (value instanceof Uint8Array) return value;
	if (ArrayBuffer.isView(value)) {
		return new Uint8Array(value.buffer, value.byteOffset, value.byteLength);
	}
	throw new TypeError(
		"storageResponse: ReadableStream chunks must be ArrayBufferView instances (e.g. Uint8Array)",
	);
};

/** Streams an inclusive `[start, end]` byte slice and cancels upstream as soon as `end` is satisfied. */
const sliceReadableStream = (
	stream: ReadableStream,
	start: number,
	end: number,
): ReadableStream<Uint8Array> => {
	const reader = stream.getReader();
	let offset = 0;
	let doneStreaming = false;

	return new ReadableStream<Uint8Array>({
		async pull(controller) {
			try {
				while (!doneStreaming) {
					const { done, value } = await reader.read();
					if (done) {
						doneStreaming = true;
						controller.close();
						return;
					}

					const chunk = toUint8ArrayChunk(value);
					if (chunk.byteLength === 0) continue;

					const chunkStart = offset;
					const chunkEnd = offset + chunk.byteLength - 1;
					offset += chunk.byteLength;

					if (chunkEnd < start) continue;

					const sliceFrom = Math.max(0, start - chunkStart);
					const sliceTo = Math.min(chunk.byteLength, end - chunkStart + 1);
					if (sliceTo > sliceFrom) {
						controller.enqueue(chunk.slice(sliceFrom, sliceTo));
					}

					if (offset > end) {
						doneStreaming = true;
						await reader.cancel().catch(() => {});
						controller.close();
						return;
					}

					if (sliceTo > sliceFrom) return;
				}
			} catch (error) {
				doneStreaming = true;
				await reader.cancel().catch(() => {});
				throw error;
			}
		},
		async cancel(reason) {
			doneStreaming = true;
			await reader.cancel(reason).catch(() => {});
		},
	});
};

/** Checks whether `rangeHeader` is a single `bytes=` range specifier (multi-range falls back to `200`). */
const isSingleBytesRangeHeader = (rangeHeader: string): boolean => {
	const match = /^bytes=(.+)$/i.exec(rangeHeader.trim());
	return match !== null && !(match[1] ?? "").includes(",");
};

/** Resolves valid `object.size` if known and non-negative. */
const knownSize = (object: StorageObject): number | undefined =>
	object.size !== undefined && Number.isSafeInteger(object.size) && object.size >= 0
		? object.size
		: undefined;

/**
 * Serves a `Storage` object safely over HTTP through a Hono `Context`:
 * - Always attaches `X-Content-Type-Options: nosniff`.
 * - Defaults `Content-Disposition` to `"attachment"` with sanitized `filename`.
 * - Allows `disposition: "inline"` only for safe MIME types allowed by `inlineTypes`
 *   (excluding active content such as `image/svg+xml`, `text/html`, and `*+xml`).
 * - Supports `ETag`/`Last-Modified` conditional GET (`304 Not Modified`).
 * - Supports single byte `Range` / `If-Range` responses (`206` / `416`).
 */
export const storageResponse = async (
	c: Context,
	storage: Storage,
	key: string,
	options?: StorageResponseOptions,
): Promise<Response> => {
	if (options?.cacheControl !== undefined && hasInvalidHeaderChars(options.cacheControl)) {
		throw new Error("storageResponse: cacheControl must not contain invalid characters");
	}
	const optionEtag = options?.etag !== undefined ? parseEtag(options.etag) : undefined;

	c.header("X-Content-Type-Options", "nosniff");

	const object = await storage.get(key);
	if (!object) {
		const notFound = await c.notFound();
		if (!notFound.headers.has("X-Content-Type-Options")) {
			notFound.headers.set("X-Content-Type-Options", "nosniff");
		}
		return notFound;
	}

	try {
		const resolvedEtag = optionEtag ?? tryParseEtag(object.etag);
		const rawLastModifiedMs = options?.lastModifiedMs ?? object.lastModifiedMs;
		const lastModifiedMs =
			rawLastModifiedMs !== undefined &&
			Number.isFinite(rawLastModifiedMs) &&
			!Number.isNaN(new Date(rawLastModifiedMs).getTime())
				? rawLastModifiedMs
				: undefined;

		const method = c.req.method;
		const isHead = method === "HEAD";
		const isSafeMethod = method === "GET" || isHead;

		if (isSafeMethod && isNotModified(c, resolvedEtag, lastModifiedMs)) {
			await cancelStream(object.body);
			if (options?.cacheControl !== undefined) {
				c.header("Cache-Control", options.cacheControl);
			}
			if (resolvedEtag !== undefined) {
				c.header("ETag", resolvedEtag.headerValue);
			}
			if (lastModifiedMs !== undefined) {
				c.header("Last-Modified", new Date(lastModifiedMs).toUTCString());
			}
			return c.body(null, 304);
		}

		const { headerValue: contentTypeHeader, essence } = resolveContentType(
			options?.contentType ?? object.contentType,
		);
		const allowedInlineTypes = options?.inlineTypes ?? DEFAULT_SAFE_INLINE_TYPES;
		const effectiveDisposition: StorageResponseDisposition =
			options?.disposition === "inline" &&
			!isUnsafeInlineMimeType(essence) &&
			allowedInlineTypes.some((pattern) => matchesInlinePattern(essence, pattern))
				? "inline"
				: "attachment";

		const acceptRanges = options?.acceptRanges ?? true;
		const rangeHeader = c.req.header("Range");
		const ifRangeHeader = c.req.header("If-Range");
		const sizeFromObject = knownSize(object);

		const wantsSingleRange =
			acceptRanges &&
			isSafeMethod &&
			rangeHeader !== undefined &&
			isSingleBytesRangeHeader(rangeHeader) &&
			(ifRangeHeader === undefined || matchesIfRange(ifRangeHeader, resolvedEtag, lastModifiedMs));

		let partialDelivery:
			| {
					start: number;
					end: number;
					totalSize: number;
					buffered?: Uint8Array<ArrayBuffer>;
			  }
			| undefined;

		if (wantsSingleRange) {
			if (sizeFromObject === undefined && !isHead) {
				if (!hasSyntacticallyValidSingleRange(rangeHeader)) {
					await cancelStream(object.body);
					c.header("Content-Range", "bytes */*");
					return c.body(null, 416);
				}
				const buffered = new Uint8Array(await new Response(object.body).arrayBuffer());
				const totalSize = buffered.byteLength;
				const parsedRange = parseRangeHeader(rangeHeader, totalSize);
				if (parsedRange.kind === "unsatisfiable") {
					c.header("Content-Range", `bytes */${totalSize}`);
					return c.body(null, 416);
				}
				partialDelivery = {
					start: parsedRange.start,
					end: parsedRange.end,
					totalSize,
					buffered,
				};
			} else if (sizeFromObject !== undefined) {
				const parsedRange = parseRangeHeader(rangeHeader, sizeFromObject);
				if (parsedRange.kind === "unsatisfiable") {
					await cancelStream(object.body);
					c.header("Content-Range", `bytes */${sizeFromObject}`);
					return c.body(null, 416);
				}
				partialDelivery = {
					start: parsedRange.start,
					end: parsedRange.end,
					totalSize: sizeFromObject,
				};
			}
		}

		if (options?.cacheControl !== undefined) {
			c.header("Cache-Control", options.cacheControl);
		}
		if (isSafeMethod) {
			if (resolvedEtag !== undefined) {
				c.header("ETag", resolvedEtag.headerValue);
			}
			if (lastModifiedMs !== undefined) {
				c.header("Last-Modified", new Date(lastModifiedMs).toUTCString());
			}
		}

		c.header("Content-Type", contentTypeHeader);
		c.header(
			"Content-Disposition",
			formatContentDisposition(effectiveDisposition, options?.filename),
		);
		c.header("Accept-Ranges", acceptRanges ? "bytes" : "none");

		if (partialDelivery) {
			const { start, end, totalSize, buffered } = partialDelivery;
			c.header("Content-Range", `bytes ${start}-${end}/${totalSize}`);
			c.header("Content-Length", String(end - start + 1));

			const partialStatus: ContentfulStatusCode = 206;
			if (isHead) {
				if (!buffered) await cancelStream(object.body);
				return c.body(null, partialStatus);
			}

			if (buffered) {
				return c.body(buffered.slice(start, end + 1), partialStatus);
			}
			return c.body(sliceReadableStream(object.body, start, end), partialStatus);
		}

		if (sizeFromObject !== undefined) {
			c.header("Content-Length", String(sizeFromObject));
		}

		if (isHead) {
			await cancelStream(object.body);
			return c.body(null, 200);
		}

		return c.body(object.body, 200);
	} catch (error) {
		await cancelStream(object.body);
		throw error;
	}
};
