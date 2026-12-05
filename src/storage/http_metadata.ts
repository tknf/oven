/**
 * Internal helper for extracting normalized HTTP object metadata (`size`, `etag`,
 * `lastModifiedMs`) from response headers returned by HTTP storage backends.
 */
import type { StorageObject } from "./storage.js";

/** Extracts optional `size`, `etag`, and `lastModifiedMs` fields from HTTP response headers. */
export const extractHttpStorageMetadata = (
	headers: Headers,
): Pick<StorageObject, "size" | "etag" | "lastModifiedMs"> => {
	const metadata: Pick<StorageObject, "size" | "etag" | "lastModifiedMs"> = {};

	const contentEncoding = headers.get("content-encoding")?.trim().toLowerCase();
	const rawSize = headers.get("content-length")?.trim();
	if (
		(!contentEncoding || contentEncoding === "identity") &&
		rawSize !== undefined &&
		/^\d+$/.test(rawSize)
	) {
		const parsedSize = Number(rawSize);
		if (Number.isSafeInteger(parsedSize) && parsedSize >= 0) {
			metadata.size = parsedSize;
		}
	}

	const rawEtag = headers.get("etag")?.trim();
	if (rawEtag !== undefined && rawEtag.length > 0) {
		metadata.etag = rawEtag;
	}

	const rawLastModified = headers.get("last-modified");
	if (rawLastModified !== null) {
		const parsedMs = Date.parse(rawLastModified);
		if (!Number.isNaN(parsedMs)) {
			metadata.lastModifiedMs = parsedMs;
		}
	}

	return metadata;
};
