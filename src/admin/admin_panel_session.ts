/**
 * Module-level helpers of `AdminPanel` (`admin_panel.tsx`), split out by feature. Internal:
 * not exported from `@tknf/oven/admin`.
 */
import { encodeBase64Url } from "../support/base64url.js";
import { constantTimeEqual } from "../support/constant_time.js";
import { normalizeAdminUsername } from "./normalize_username.js";
import type { AdminMessage } from "./admin_types.js";
import type { AdminIdentity } from "./admin_panel_options.js";

/**
 * Reserved session flash key backing the success-message banner (SEC-301-style
 * reservation, mirroring `form.ts`'s `__oven_form_*__` keys so it can't collide
 * with the app's own session data).
 */
export const ADMIN_MESSAGES_FLASH_KEY = "__oven_admin_messages__";

/**
 * Reserved session key holding the logged-in `AdminIdentity`, set by the built-in
 * `/login` route and read by the auth gate in `middleware()`. Same reservation
 * convention as `ADMIN_MESSAGES_FLASH_KEY`.
 */
export const ADMIN_IDENTITY_SESSION_KEY = "__oven_admin_identity__";

/**
 * The session-stored shape of a logged-in identity: `AdminIdentity` plus an
 * optional password/TOTP fingerprint (`passwordStamp`, see
 * `derivePasswordStamp`). Never part of the public `AdminIdentity` contract
 * `AdminPanelOptions.auth.authenticate` returns — the `/login` route (and its
 * TOTP second step) attaches `passwordStamp` itself, only when `accounts` is
 * injected, right before writing the session (see `wireAuth`). The accounts
 * gate in `middleware()` then re-derives the stamp from the re-read row's
 * `passwordHash` and TOTP-enrollment marker on every request and rejects the
 * session when they don't match (or when `passwordStamp` is missing
 * entirely, which is always the case for a session issued before this field
 * existed) — the cheapest way to invalidate every outstanding session on a
 * password change or a TOTP enroll/re-enroll/disable without a dedicated
 * "session generation" column (see `docs/admin-accounts.md`'s "Password
 * changes end existing sessions" gotcha).
 */
export type AdminSessionIdentity = AdminIdentity & { passwordStamp?: string };

/**
 * Reserved session key holding a pending TOTP second-login-step state (see
 * `AdminTotpPending`), set by `POST /login` when the authenticated user has
 * TOTP enrolled (`totpSecondStepRequired`) and read/cleared by `GET`/`POST
 * "/login/totp"`. Same reservation convention as `ADMIN_IDENTITY_SESSION_KEY`.
 * Deliberately a SEPARATE session key from `ADMIN_IDENTITY_SESSION_KEY`: the
 * two are mutually exclusive states (a request either has a logged-in
 * identity or a pending TOTP step, never both) and keeping them apart means
 * the accounts gate in `middleware()` never has to reason about a
 * partially-authenticated identity.
 *
 * This "never both" invariant is actively enforced, not just assumed: every
 * path that calls `setIdentity` (`POST /login`'s direct-success branch and
 * `POST /login/totp`'s success branch) also calls `clearTotpPending` first,
 * `POST /logout` clears it alongside `clearIdentity`, and `GET`/`POST
 * "/login/totp"` themselves refuse to render or process a pending step when
 * `currentIdentity` is already set (redirecting to the base path instead).
 * Without all of these, a session could carry a stale pending step from an
 * abandoned TOTP flow (account A) past a later, unrelated successful login
 * (account B) — reachable at `/login/totp` and able to silently switch the
 * session's identity back to A by submitting A's still-valid code.
 */
export const ADMIN_TOTP_PENDING_SESSION_KEY = "__oven_admin_totp_pending__";

/**
 * How long a TOTP pending state stays valid after `POST /login`'s password
 * check succeeds, in milliseconds. An operator who does not complete the
 * second step within this window has to log in again from scratch (`GET
 * /login/totp` redirects back to `/login` once `expiresAt` has passed).
 */
export const TOTP_PENDING_TTL_MS = 5 * 60 * 1000;

/**
 * The session-stored shape of a pending TOTP second-login-step, set by `POST
 * /login` once the password check succeeds for a user with TOTP enrolled.
 * `next` is the already-sanitized redirect target carried over from the
 * password step (see `sanitizeNext`), re-applied again at the end of `POST
 * /login/totp` as defense in depth.
 */
export type AdminTotpPending = { id: string; next: string; expiresAt: number };

/** Whether `value` has the shape of an `AdminTotpPending`, as stored by `AdminPanel#setTotpPending`. */
export const isAdminTotpPending = (value: unknown): value is AdminTotpPending =>
	typeof value === "object" &&
	value !== null &&
	"id" in value &&
	typeof value.id === "string" &&
	"next" in value &&
	typeof value.next === "string" &&
	"expiresAt" in value &&
	typeof value.expiresAt === "number";

/** Length, in base64url characters, of a `passwordStamp` (see `derivePasswordStamp`). */
export const PASSWORD_STAMP_LENGTH = 16;

/**
 * Derives a short fingerprint of an accounts user row's `passwordHash` and
 * `totpMarker` combined: SHA-256 of the two joined with a `:` (never present
 * in either — `passwordHash` is `hashPassword`'s `pbkdf2$...` base64 format,
 * `totpMarker` is a decimal epoch-millisecond string or `""`), base64url-encoded,
 * truncated to `PASSWORD_STAMP_LENGTH` characters. Truncating keeps the session
 * payload small; a truncated SHA-256 output is still far more
 * collision-resistant than this needs to be, since the fingerprint only has to
 * change whenever either input does (detecting that change, not standing on
 * its own as a security boundary — the hash comparison inside
 * `setPassword`/`authenticate` already is one).
 *
 * `totpMarker` is the row's `totpEnabledAt`, stringified (see callers below).
 * Folding it in means the stamp also changes whenever TOTP is enrolled,
 * re-enrolled, or disabled for the account — not just on a password change —
 * so a session established before TOTP was enrolled cannot keep bypassing the
 * second login step it now requires: the accounts gate in `middleware()`
 * re-derives and compares the stamp on every request and invalidates a
 * session whose stamp no longer matches (same mechanism, same one-time
 * re-login cost for a pre-upgrade session, as the original password-only
 * stamp introduction — see `docs/admin-accounts.md`'s "Password changes end
 * existing sessions" gotcha).
 */
export const derivePasswordStamp = async (
	passwordHash: string,
	totpMarker: string,
): Promise<string> => {
	const digest = await crypto.subtle.digest(
		"SHA-256",
		new TextEncoder().encode(`${passwordHash}:${totpMarker}`),
	);
	return encodeBase64Url(new Uint8Array(digest)).slice(0, PASSWORD_STAMP_LENGTH);
};

/**
 * Constant-time comparison of two `passwordStamp` values (timing-attack
 * mitigation, same convention as `Csrf#verify`/`UrlSigner#verify`). Encodes
 * both to UTF-8 bytes before delegating to `constantTimeEqual`, since a
 * `passwordStamp` is an opaque base64url string rather than raw bytes.
 */
export const passwordStampsMatch = (a: string, b: string): boolean =>
	constantTimeEqual(new TextEncoder().encode(a), new TextEncoder().encode(b));

/**
 * Attempt budget for the built-in `POST /login` route's `rateLimiter` gate
 * (`AdminPanelOptions.rateLimiter`): at most `LOGIN_RATE_LIMIT` submissions per
 * distinct username within `LOGIN_RATE_LIMIT_WINDOW_SECONDS`, matching the
 * manual `RateLimiter` wiring this built-in option replaces (see the
 * "Rate-limit `authenticate`" note in `docs/admin-accounts.md`).
 */
export const LOGIN_RATE_LIMIT = 5;

export const LOGIN_RATE_LIMIT_WINDOW_SECONDS = 300;

export const MAX_RAW_RATE_LIMIT_USERNAME_LENGTH = 128;

/**
 * Derives the `RateLimiter` key for `POST /login` from the normalized username.
 * Keeps the readable `admin-login:<normalized>` form for normal usernames and
 * hashes oversized inputs with SHA-256 so keys fit KV, SQL, and filesystem bounds.
 */
export const buildLoginRateLimitKey = async (username: string): Promise<string> => {
	const normalized = normalizeAdminUsername(username);
	if (
		normalized.length <= MAX_RAW_RATE_LIMIT_USERNAME_LENGTH &&
		encodeURIComponent(normalized).length <= MAX_RAW_RATE_LIMIT_USERNAME_LENGTH
	) {
		return `admin-login:${normalized}`;
	}
	const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(normalized));
	return `admin-login:sha256:${encodeBase64Url(new Uint8Array(digest))}`;
};

/** Whether `value` has the shape of a single `AdminMessage`. */
export const isAdminMessage = (value: unknown): value is AdminMessage =>
	typeof value === "object" &&
	value !== null &&
	"level" in value &&
	"text" in value &&
	(value.level === "success" || value.level === "error" || value.level === "info") &&
	typeof value.text === "string";

/** Whether `value` has the shape of an `AdminMessage[]`, as flashed by `AdminPanel#flashMessage`. */
export const isAdminMessageArray = (value: unknown): value is AdminMessage[] =>
	Array.isArray(value) && value.every(isAdminMessage);

/** Whether `value` has the shape of an `AdminSessionIdentity`, as stored by `AdminPanel#setIdentity`. */
export const isAdminIdentity = (value: unknown): value is AdminSessionIdentity => {
	if (typeof value !== "object" || value === null) return false;
	if (!("id" in value) || typeof value.id !== "string") return false;
	if ("label" in value && value.label !== undefined && typeof value.label !== "string")
		return false;
	if (
		"passwordStamp" in value &&
		value.passwordStamp !== undefined &&
		typeof value.passwordStamp !== "string"
	) {
		return false;
	}
	return true;
};
