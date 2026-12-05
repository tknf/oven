/**
 * Shared internal helpers for fixed-window rate-limit counter state stored in
 * `KeyValueStore` adapters.
 */

export type FixedWindowState = {
	count: number;
	/** UNIX epoch timestamp in seconds at which the current window resets. */
	resetAt: number;
};

/** Upper bound for `windowSeconds` (~100 years) so `resetAt * 1000` stays safely within JS & 64-bit SQL integers. */
export const MAX_WINDOW_SECONDS = 3_153_600_000;

/** Clamps positive finite `limit` ceilings to `Number.MAX_SAFE_INTEGER`. */
export const clampRateLimitCeiling = (limit: number): number =>
	Math.min(Math.ceil(limit), Number.MAX_SAFE_INTEGER);

/**
 * Parses and validates serialized `{ count, resetAt }` JSON. Returns `null` for
 * null/empty input, malformed JSON, non-integer/non-finite numbers, negative values,
 * or unexpected value types.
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
			Number.isInteger(parsed.count) &&
			Number.isInteger(parsed.resetAt) &&
			parsed.count >= 0 &&
			parsed.resetAt >= 0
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
	if (!Number.isFinite(windowSeconds) || windowSeconds <= 0 || windowSeconds > MAX_WINDOW_SECONDS) {
		throw new RangeError(
			`windowSeconds must be a positive finite number at most ${MAX_WINDOW_SECONDS}`,
		);
	}
	return Math.ceil(windowSeconds);
};
