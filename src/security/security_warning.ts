/**
 * One reporting path for the runtime warnings oven issues when a security
 * option is missing or unsafe, with an opt-in mode that turns them into errors.
 *
 * By default each warning is a one-time `console.warn` and the request or call
 * proceeds. `setSecurityWarningMode("throw")` makes every occurrence throw a
 * `SecurityWarningError` instead, so an application's test suite fails on any
 * insecure configuration that its tests exercise. It only covers code paths
 * that run; configuration that is never constructed or requested is not seen.
 */

/** Identifies the condition behind a security warning. */
export type SecurityWarningCode =
	/** A cookie-backed class was constructed without `secure` (always in `"throw"` mode; only under `NODE_ENV=production` in `"warn"` mode). */
	| "cookie-secure-unset"
	/** A cookie without the `Secure` attribute was set on an `https:` request. */
	| "cookie-insecure-over-https"
	/** A secret shorter than 32 characters was passed to `Encrypter`, `UrlSigner`, `DataToken`, or `CookieSessionStorage`. */
	| "weak-secret"
	/** `Encrypter#encrypt` was called without `purpose`. */
	| "encrypter-purpose-missing"
	/** `RateLimiter` was given a non-atomic store without `allowNonAtomic: true`. */
	| "rate-limiter-non-atomic"
	/** `AdminPanel` received an unsafe-method request without the `csrf` option. */
	| "admin-csrf-missing"
	/** `AdminPanel` has a login route but no `rateLimiter`. */
	| "admin-rate-limiter-missing"
	/** `MailPreviewHandler` served a request without the `authorize` option. */
	| "mail-preview-authorize-missing"
	/** `WebSocketHandler#middleware` was called without `allowedOrigins`. */
	| "websocket-origins-missing"
	/** `cacheFragment` rendered a fragment containing a CSRF token field. */
	| "fragment-cache-csrf-field"
	/** A `Logger` was constructed without the `redact` option. */
	| "logger-redact-unset";

/** `"warn"` logs each warning once with `console.warn` (the default); `"throw"` throws on every occurrence. */
export type SecurityWarningMode = "warn" | "throw";

/** Thrown in place of a security warning when the mode is `"throw"`. */
export class SecurityWarningError extends Error {
	readonly code: SecurityWarningCode;

	constructor(code: SecurityWarningCode, message: string) {
		super(message);
		this.name = "SecurityWarningError";
		this.code = code;
	}
}

let currentMode: SecurityWarningMode = "warn";

/**
 * Sets how oven reports missing or unsafe security options for the whole
 * process (or Worker isolate). Call it with `"throw"` in a test setup file to
 * make insecure configuration fail tests; leave the default `"warn"` in
 * production, where a thrown error would turn a warning into an outage.
 *
 * @example
 * ```ts
 * // vitest.setup.ts
 * import { setSecurityWarningMode } from "@tknf/oven/security";
 *
 * setSecurityWarningMode("throw");
 * ```
 */
export const setSecurityWarningMode = (mode: SecurityWarningMode): void => {
	currentMode = mode;
};

/** Returns the current mode set by `setSecurityWarningMode`. */
export const getSecurityWarningMode = (): SecurityWarningMode => currentMode;

/**
 * Reports one security warning. In `"throw"` mode it throws a
 * `SecurityWarningError` every time. In `"warn"` mode it logs `message` unless
 * `alreadyWarned` is true, and returns whether it logged so the caller can
 * record that for its own once-per-scope guard.
 *
 * @internal Not exported from the package entry points.
 */
export const reportSecurityWarning = (
	code: SecurityWarningCode,
	message: string,
	alreadyWarned: boolean,
): boolean => {
	if (currentMode === "throw") throw new SecurityWarningError(code, message);
	if (alreadyWarned) return false;
	console.warn(message);
	return true;
};
