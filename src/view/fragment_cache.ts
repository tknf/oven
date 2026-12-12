/**
 * Fragment cache helper that stores the rendered result (HTML string) of a JSX
 * fragment in a `Cache` and skips re-rendering on a hit (a minimal form of
 * nested fragment caching).
 *
 * **Safety assumption**: what gets stored in the cache is an HTML string that
 * was already escaped at the time `render()` produced it as JSX. Returning it
 * as-is via `raw()` on retrieval only means "the already-rendered HTML is not
 * re-escaped" — it does not introduce a new XSS surface. This safety relies on
 * the operational assumption that "no non-HTML string bypassing this helper is
 * ever written into the same key space (the same `prefix` of the `Cache`)"
 * (since `raw()` unconditionally treats the passed string as already escaped,
 * any unescaped externally-sourced string that slips in becomes XSS as-is).
 *
 * **Key design is the app's responsibility**: this helper has no active
 * invalidation API (like the existing `Cache` contract, only TTL expiry or
 * `Cache#forget`). Invalidation is expressed as a "key change" by including
 * the target data's update timestamp or version in the key (e.g.
 * `` `fragment:book-${book.id}-${book.updatedAt}` ``).
 *
 * **Fragments that must not be cached**: fragments containing `Suspense` or
 * depending on `useRequestContext` must not be cached. The former holds
 * mid-streaming state and cannot be stringified; the latter depends on
 * per-request context (e.g. the logged-in user), so caching it would leak HTML
 * across different users.
 *
 * Two guards back these assumptions. The cached value is stored in a tagged
 * envelope, and a value under the same key that is not such an envelope (for
 * example a plain string another part of the app cached) is treated as a miss
 * and re-rendered instead of being returned through `raw()`. A rendered
 * fragment that contains a CSRF token field (`CSRF_FORM_FIELD_NAME`) is
 * returned without being stored, with a one-time `console.warn`: the token is
 * derived from the session's CSRF secret, so serving it to other users would
 * disclose that secret.
 */
import { raw } from "hono/html";
import type { HtmlEscapedString } from "hono/utils/html";
import type { JSX } from "hono/jsx/jsx-runtime";
import type { Cache } from "../cache/cache.js";
import { CSRF_FORM_FIELD_NAME } from "../security/csrf.js";
import { reportSecurityWarning } from "../security/security_warning.js";

export type CacheFragmentOptions = {
	/** Fragment retention period, in seconds. */
	ttlSeconds: number;
};

/** The stored form of a cached fragment, tagged so foreign values under the key are never trusted. */
type FragmentEnvelope = { ovenFragment: 1; html: string };

const isFragmentEnvelope = (value: unknown): value is FragmentEnvelope =>
	typeof value === "object" &&
	value !== null &&
	"ovenFragment" in value &&
	value.ovenFragment === 1 &&
	"html" in value &&
	typeof value.html === "string";

const CSRF_FIELD_PATTERN = new RegExp(`name="${CSRF_FORM_FIELD_NAME}"`);

let csrfFragmentWarned = false;

/**
 * Returns the cached HTML for `key` via `raw()` if present; otherwise runs
 * `render()`, stringifies the resulting HTML, stores it, and returns it. A
 * fragment that contains a CSRF token field is returned but not stored.
 */
export const cacheFragment = async (
	cache: Cache,
	key: string,
	options: CacheFragmentOptions,
	render: () => JSX.Element | Promise<JSX.Element>,
): Promise<HtmlEscapedString> => {
	const cached = await cache.get<unknown>(key);
	if (isFragmentEnvelope(cached)) return raw(cached.html);

	const element = await render();
	/** An async component's `toString()` can return a Promise at runtime, despite its type. */
	const html = String(await Promise.resolve(element.toString()));
	if (CSRF_FIELD_PATTERN.test(html)) {
		if (
			reportSecurityWarning(
				"fragment-cache-csrf-field",
				`cacheFragment: the fragment for "${key}" contains a CSRF token field, so it was not cached (the token would disclose the session's CSRF secret to other users). Render the form outside cacheFragment.`,
				csrfFragmentWarned,
			)
		) {
			csrfFragmentWarned = true;
		}
		return raw(html);
	}
	await cache.put(key, { ovenFragment: 1, html } satisfies FragmentEnvelope, options.ttlSeconds);
	return raw(html);
};
