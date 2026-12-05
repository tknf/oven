/**
 * Hono rate-limit middleware backed by `RateLimiter`, with SHA-256 composite
 * key normalization (`normalizeRateLimitKey`) so arbitrary client-supplied
 * identifiers never exceed KV, SQL, or filesystem store limits or collide across
 * field boundaries.
 */
import type { Context, Env, MiddlewareHandler } from "hono";
import { createMiddleware } from "hono/factory";
import { assertValidWindowSeconds } from "../kv/fixed_window_state.js";
import type { RateLimitKeyInput, RateLimiter, RateLimitResult } from "./rate_limiter.js";
import { assertValidRateLimitPrefix, normalizeRateLimitKey } from "./rate_limiter.js";

/** Configuration for the `rateLimit` middleware. */
export type RateLimitOptions<E extends Env = Env> = {
	/** `RateLimiter` instance tracking fixed-window counts. */
	limiter: RateLimiter;
	/**
	 * Derives the rate-limit key part(s) for the current request. Return an
	 * ordered tuple such as `[trustedIp, normalizedEmail]` for composite
	 * buckets, or `null`/`undefined` to skip rate limiting for the request.
	 */
	keys: (
		c: Context<E>,
	) => RateLimitKeyInput | null | undefined | Promise<RateLimitKeyInput | null | undefined>;
	/** Maximum allowed requests within `windowSeconds` (positive safe integer). */
	limit: number;
	/** Fixed window length in seconds (positive safe integer). */
	windowSeconds: number;
	/**
	 * Optional namespace prefix passed to `normalizeRateLimitKey` (defaults to
	 * `"ratelimit"`). Specify distinct prefixes when mounting `rateLimit` on
	 * multiple routes over the same backing store.
	 */
	prefix?: string;
	/**
	 * Optional response builder when the limit is exceeded. Defaults to returning
	 * `429 Too Many Requests` with a `Retry-After` header.
	 */
	onLimited?: (c: Context<E>, result: RateLimitResult) => Response | Promise<Response>;
};

/**
 * Returns a Hono middleware enforcing fixed-window rate limits with normalized
 * composite keys over an injected `RateLimiter`.
 */
export const rateLimit = <E extends Env = Env>(
	options: RateLimitOptions<E>,
): MiddlewareHandler<E> => {
	if (!Number.isSafeInteger(options.limit) || options.limit < 1) {
		throw new RangeError("rateLimit: limit must be a positive safe integer");
	}
	if (!Number.isSafeInteger(options.windowSeconds) || options.windowSeconds < 1) {
		throw new RangeError("rateLimit: windowSeconds must be a positive safe integer");
	}
	assertValidWindowSeconds(options.windowSeconds);
	const prefix = assertValidRateLimitPrefix(options.prefix ?? "ratelimit");

	return createMiddleware<E>(async (c, next) => {
		const resolved = await options.keys(c);
		if (resolved === null || resolved === undefined) {
			await next();
			return;
		}

		const normalizedKey = await normalizeRateLimitKey(resolved, { prefix });
		const result = await options.limiter.attempt(
			normalizedKey,
			options.limit,
			options.windowSeconds,
		);

		if (!result.allowed) {
			if (options.onLimited) {
				return await options.onLimited(c, result);
			}
			const retryAfter = Math.max(1, result.retryAfterSeconds);
			return c.text("Too Many Requests", 429, {
				"Retry-After": String(retryAfter),
			});
		}

		await next();
	});
};
