/**
 * Shared internal helpers for fixed-window rate-limit counter state stored in
 * `KeyValueStore` adapters.
 */

export type FixedWindowState = {
	count: number;
	/** UNIX epoch timestamp in seconds at which the current window resets. */
	resetAt: number;
};

/**
 * Parses and validates serialized `{ count, resetAt }` JSON. Returns `null` for
 * null/empty input, malformed JSON, non-finite numbers, negative counts, or
 * unexpected value types.
 */
export const parseFixedWindowState = (raw: string | null): FixedWindowState | null => {
	if (!raw) return null;
	try {
		const parsed: unknown = JSON.parse(raw);
		if (
			typeof parsed === "object" &&
			parsed !== null &&
			"count" in parsed &&
			"resetAt" in parsed &&
			typeof parsed.count === "number" &&
			typeof parsed.resetAt === "number" &&
			Number.isFinite(parsed.count) &&
			Number.isFinite(parsed.resetAt) &&
			parsed.count >= 0
		) {
			return { count: parsed.count, resetAt: parsed.resetAt };
		}
		return null;
	} catch {
		return null;
	}
};

/**
 * Validates `windowSeconds` and rounds up to an integer second count so SQL
 * and in-memory fixed-window stores agree on integer `resetAt` values.
 */
export const assertValidWindowSeconds = (windowSeconds: number): number => {
	if (!Number.isFinite(windowSeconds) || windowSeconds <= 0) {
		throw new RangeError("windowSeconds must be a positive finite number");
	}
	return Math.ceil(windowSeconds);
};
