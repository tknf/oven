/**
 * `clientIp`: reads the client's IP address from the source the deployment
 * actually trusts, for use as a rate-limit or audit key.
 *
 * A header such as `CF-Connecting-IP` or `X-Forwarded-For` is only
 * trustworthy when a proxy in front of the app overwrites it. Reading it on a
 * server that clients reach directly lets any client pick its own key and
 * bypass a per-IP rate limit. The caller therefore names the source
 * explicitly; there is no default:
 *
 * - `"cloudflare"`: `CF-Connecting-IP`, which Cloudflare sets on every request
 *   it proxies. Use it only when the origin accepts traffic from Cloudflare
 *   alone (Workers, or an origin locked to Cloudflare's IP ranges).
 * - `"x-forwarded-for"` with `trustedProxies`: the address the outermost
 *   trusted proxy saw. Each proxy appends the address it received the request
 *   from, so with `n` trusted proxies the client is the `n`-th entry from the
 *   right; entries to its left are client-supplied and ignored.
 * - `"connection"` with `getConnInfo`: the socket's remote address, from the
 *   runtime adapter's `getConnInfo` (for example `@hono/node-server/conninfo`).
 *   Use it when clients connect to the app directly.
 *
 * Returns `undefined` when the source carries no usable address, so the
 * caller decides what to do (reject the request, or fall back to another
 * key). Do not substitute a shared constant such as `"unknown"`: every client
 * without an address would then share one rate-limit bucket, and one client
 * could exhaust it for everyone.
 */
import type { Context } from "hono";
import type { GetConnInfo } from "hono/conninfo";

/** Where `clientIp` reads the client address from. */
export type ClientIpSource =
	| { source: "cloudflare" }
	| {
			source: "x-forwarded-for";
			/** Number of proxies in front of the app that append to `X-Forwarded-For`. At least 1. */
			trustedProxies: number;
	  }
	| { source: "connection"; getConnInfo: GetConnInfo };

/** Returns the client IP address from the configured source, or `undefined` when it is unavailable. */
export const clientIp = (c: Context, options: ClientIpSource): string | undefined => {
	switch (options.source) {
		case "cloudflare":
			return nonEmpty(c.req.header("CF-Connecting-IP"));
		case "x-forwarded-for": {
			if (!Number.isInteger(options.trustedProxies) || options.trustedProxies < 1) {
				throw new Error("clientIp: trustedProxies must be a positive integer");
			}
			const header = c.req.header("X-Forwarded-For");
			if (header === undefined) return undefined;
			const entries = header.split(",").map((entry) => entry.trim());
			return nonEmpty(entries[entries.length - options.trustedProxies]);
		}
		case "connection":
			return nonEmpty(options.getConnInfo(c).remote.address);
	}
};

const nonEmpty = (value: string | undefined): string | undefined => {
	const trimmed = value?.trim();
	return trimmed ? trimmed : undefined;
};
