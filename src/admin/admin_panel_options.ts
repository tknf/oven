/**
 * Module-level helpers of `AdminPanel` (`admin_panel.tsx`), split out by feature. Internal:
 * not exported from `@tknf/oven/admin`.
 */
import type { Context, Env } from "hono";
import type { ContentfulStatusCode } from "hono/utils/http-status";
import type { Csrf } from "../security/csrf.js";
import type { RateLimiter } from "../security/rate_limiter.js";
import type { Session } from "../session/session.js";
import type { AdminResource } from "./admin_resource.js";
import type { FormWidgets } from "../form/form_field.js";
import type { AdminViews } from "./admin_default_views.js";
import type {
	AdminAccountsGroups,
	AdminAccountsUsers,
	AdminAuditLog,
	AdminFeatureFlags,
	AdminJobsConsole,
	AdminMaintenanceMode,
	AdminUserTools,
} from "./admin_types.js";

/**
 * The logged-in operator's identity, as returned by `AdminPanelOptions.auth.authenticate`
 * and held in the session between requests. Deliberately minimal — admin does not
 * assume the app's user table shape (role, permissions, etc. stay the app's own
 * concern, read back via `session` from within `authorize`).
 */
export type AdminIdentity = {
	id: string;
	label?: string;
};

export type AdminPanelOptions<E extends Env = Env> = {
	/**
	 * Admin access authorization callback. Required unless `accounts` is injected
	 * (the built-in permission gate takes over then); when both are given, this
	 * runs IN ADDITION to the accounts gate (both must allow — an AND). Assumes
	 * reuse of the existing `Guard`/`Policy`; the core does not assume an
	 * admin-only role (e.g. `authorize: (c) => adminPolicy.canAccess(c.get("user"))`).
	 */
	authorize?: (c: Context<E>) => boolean | Promise<boolean>;
	/** Brand name shown in the screen header/title. Default `"Admin"`. */
	brand?: string;
	/** Response status when `authorize` returns `false`. Default `403`. */
	denyStatus?: ContentfulStatusCode;
	/** This panel's mount base path. Default `"/admin"`. Used to prefix internal links/redirects. */
	basePath?: string;
	/**
	 * CSRF verification (`Csrf` from `security/csrf.ts`). When injected, `csrf.verify`
	 * applies to all write routes (`SAFE_METHODS` self-skip), and each form embeds a
	 * hidden input derived from `csrf.csrfToken(c)`. When not injected, neither
	 * verification nor the hidden input is emitted, as before (backward compatible),
	 * but a one-time warning is issued on the first unsafe-method request (SEC-301).
	 * Pass `false` to state that CSRF is verified upstream, which silences the
	 * warning. Omitting the option is deprecated: a future major release will
	 * require either a `Csrf` or `false`.
	 */
	csrf?: Csrf<E> | false;
	/** Job operations screen. No rendering or routes if not injected. */
	jobs?: { console: AdminJobsConsole };
	/** Settings screen (feature flags/maintenance mode). Each section may be omitted independently. */
	settings?: {
		featureFlags?: { flags: AdminFeatureFlags; names: string[] };
		maintenance?: AdminMaintenanceMode;
	};
	/**
	 * Audit log viewing screen. If `actor` is not specified, the recorded actor
	 * defaults to the logged-in identity's label (falling back to its id), and to
	 * `"admin"` when there is no auth wiring or no logged-in identity (see
	 * `recordAudit`).
	 */
	audit?: { log: AdminAuditLog; actor?: (c: Context<E>) => string | Promise<string> };
	/** Resource CRUD screen (`AdminResource` from `admin_resource.ts`). No rendering or routes if not injected. */
	resources?: AdminResource[];
	/**
	 * Session accessor (e.g. `SessionAccessor#use`), injected the same optional way as
	 * `csrf`/`audit`. When injected, resource create/update success flashes a
	 * `message.added`/`message.changed` banner, shown once on the next GET (consume-once,
	 * same as `Session#flash`). When not injected, no banner is ever shown (backward
	 * compatible).
	 */
	session?: (c: Context<E>) => Session;
	/**
	 * Header user-tools block (`#user-tools`: a greeting plus links such as
	 * "View site" / "Log out"), injected the same optional way
	 * as `csrf`/`audit`/`session`. Authentication/session details are the
	 * app's responsibility, not admin's, so the app builds the greeting text
	 * and link list itself from `Context`. When not injected, no user-tools
	 * block is rendered (backward compatible).
	 */
	userTools?: (c: Context<E>) => AdminUserTools;
	/**
	 * Built-in login/logout screens and session wiring (`GET`/`POST "/login"`,
	 * `POST "/logout"`), injected the same optional way as `csrf`/`audit`/`session`.
	 * Admin does not assume the app's user table shape — credential verification is
	 * entirely the app's own `authenticate` callback (e.g. looking up a row and
	 * checking it with `verifyPassword` from `@tknf/oven/auth`); admin only wires the
	 * screens, the session-backed identity, and the auth gate that redirects an
	 * unauthenticated request to `/login`. Requires `session` to also be injected
	 * (enforced by the constructor); without it there is nowhere to hold the
	 * logged-in identity between requests. When neither this nor `accounts` is
	 * injected, there are no login/logout routes and no auth gate — every route is
	 * guarded by `authorize` alone, exactly as before (backward compatible). When
	 * `accounts` is injected, omitting this derives the screens from the accounts
	 * service; injecting it explicitly overrides the derived wiring (see
	 * `effectiveAuth` — the returned identity's `id` must then be an accounts
	 * user id).
	 */
	auth?: {
		authenticate: (
			c: Context<E>,
			credentials: { username: string; password: string },
		) => Promise<AdminIdentity | null>;
	};
	/**
	 * Brute-force protection (`RateLimiter` from `security/rate_limiter.ts`) for the
	 * built-in `POST /login` route, keyed by the submitted username
	 * (`` `admin-login:${username}` ``, the same key shape as the manual wiring
	 * documented in `docs/admin-accounts.md`'s "Rate-limit `authenticate`" note).
	 * Checked BEFORE `auth.authenticate` runs, so a request over the limit never
	 * reaches the credential check at all: the login screen re-renders with a
	 * generic "too many attempts" message and `429`. Every submission (successful
	 * or not) consumes one attempt, and a successful login resets the counter
	 * (`RateLimiter#reset`) so a legitimate operator who mistypes their password
	 * once is not penalized on their next real attempt. Only meaningful when
	 * login is wired (`auth` or `accounts`) — there is no `/login` route
	 * otherwise. When login is wired but `rateLimiter` is not, a one-time
	 * `console.warn` is issued at construction (SEC-302: same one-time-warning
	 * pattern as `csrf`'s SEC-301).
	 */
	rateLimiter?: RateLimiter;
	/**
	 * `Content-Security-Policy` header applied to every response this panel
	 * produces (set in `middleware()`, so it also lands on the auth gate's
	 * redirect, the rate limiter's `429`, and the body-limit's `413`). Default
	 * (when omitted):
	 *
	 * ```
	 * default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'
	 * ```
	 *
	 * (see `ADMIN_DEFAULT_CSP`'s JSDoc for why each directive is there). Pass a
	 * string to replace the default outright — e.g. to relax it for a
	 * customized layout that adds its own script or image — or `false` to omit
	 * the header entirely. Default ON: unlike `csrf`/`rateLimiter`, there is no
	 * one-time warning for leaving this unset, since the built-in default is
	 * already safe.
	 */
	contentSecurityPolicy?: string | false;
	/**
	 * Replaces the renderer of individual screens. Each renderer receives only
	 * that screen's view model (`AdminViewModelMap`) and returns JSX (or
	 * `html`-tagged output from `hono/html`), so interpolated values are
	 * HTML-escaped. A screen without an entry uses `adminDefaultViews`.
	 *
	 * Renderers cannot change processing: the handler has already run
	 * authentication, permission checks, CSRF, rate limiting, validation, and
	 * audit logging, and decides the status code, redirects, and headers.
	 */
	views?: Partial<AdminViews>;
	/**
	 * Changes the stylesheet inlined into every screen (`AdminViewAssets#css`).
	 * `replace` replaces `ADMIN_CSS`; `append` is added after it (or after
	 * `replace`). The text is inserted verbatim, so it must come from the
	 * developer, never from request input.
	 */
	css?: { replace?: string; append?: string };
	/**
	 * Replacement field renderers for the built-in resource form (parent and
	 * inline fields), by widget (`FormWidgets` from `@tknf/oven/form`),
	 * including renderers for `widget: "custom"` fields. Field names, prefixes,
	 * the CSRF field, and `enctype` stay the ones the form components compute.
	 */
	formWidgets?: FormWidgets;
	/**
	 * Enables JSON responses. When `true`, a request whose `Accept` header
	 * includes `application/json` gets every screen's view model as JSON
	 * (without `t` and `assets`) instead of HTML, and may send an
	 * `application/json` body instead of form data. Requests go through the
	 * same handlers, so authentication, permission checks, CSRF (send the token
	 * in `X-CSRF-Token`), rate limiting, validation, and audit logging all
	 * apply. In a JSON response:
	 *
	 * - a screen is `200` with its view model, a validation failure `422` with
	 *   the view model (errors in `form`), and a failed login `401`/`429`;
	 * - a completed action is `200` with `{ redirect, messages }` instead of a
	 *   `303` redirect, and its messages are not flashed into the session;
	 * - a request that is not logged in is `401` with `{ error, redirect }`;
	 * - any other error is its status with `{ error }`.
	 *
	 * Omitted or `false`, every response is HTML, as before.
	 */
	json?: boolean;
	/**
	 * Enables scripts. When set, each request gets a fresh nonce
	 * (`AdminViewAssets#nonce`), the built-in layouts load every `src` with
	 * it, and the default `Content-Security-Policy` adds
	 * `script-src 'nonce-<nonce>'`. An inline script in a custom renderer can
	 * use the same nonce. When `contentSecurityPolicy` is a string, that string
	 * is sent unchanged and the nonce is not added to it. Omitted, no script
	 * is allowed and the header stays `ADMIN_DEFAULT_CSP`.
	 */
	scripts?: { src?: readonly string[] };
	/**
	 * DB-backed operator accounts (`SQLiteAdminAccounts` etc., via the structural
	 * contracts in `admin_types.ts`). Injecting this: (a) derives the built-in
	 * login/logout (`auth`) from the users service when `auth` is not given,
	 * (b) makes `authorize` optional — a built-in permission gate takes over,
	 * resolving the required permission per route (`requiredPermission`, using the
	 * `admin_permissions.ts` vocabulary) and checking it against the operator's
	 * granted set, (c) requires both `session` and `csrf` (the constructor throws
	 * otherwise), (d) re-validates the logged-in operator against the DB on every
	 * request, so setting `isActive: false` or deleting the row revokes access
	 * immediately, and (e) lets superusers bypass all permission checks. When
	 * `groups` is injected too, the granted set is the union of the user's own
	 * permission set and every group's set (`permissionsForUser`).
	 */
	accounts?: {
		users: AdminAccountsUsers;
		groups?: AdminAccountsGroups;
	};
	/**
	 * Request body size limit (bytes), applied to every route via `hono/body-limit`
	 * (`bodyLimit({ maxSize: bodyLimitBytes })`). Inserted as the very first entry
	 * in `middleware()`'s array — ahead of the auth gate and CSRF verification —
	 * because both `requiredPermission` (the accounts permission gate, for
	 * `POST /resources/<key>`) and `csrf.verify` call `c.req.parseBody()`, which
	 * buffers the request body in full; limiting the raw byte count before either
	 * runs is what actually bounds how much a single request can make the panel
	 * buffer, unlike `validateUploadedFile`'s `maxSizeBytes` (`form/uploaded_file.ts`),
	 * which only rejects an already-fully-buffered `File` after the fact. Not
	 * required: unlike `csrf`/`rateLimiter`, an upload surface isn't universal to
	 * every admin deployment, so omitting this option is silent (no SEC-style
	 * one-time warning) and keeps the existing unlimited-body behavior. Exceeding it
	 * returns Hono's own default `413 Payload Too Large` (no custom `onError`). A
	 * request with no body (e.g. `GET`) passes through untouched — `bodyLimit`
	 * forwards to the next middleware immediately when `c.req.raw.body` is `null`
	 * (verified against Hono's `body-limit` implementation).
	 */
	bodyLimitBytes?: number;
};
