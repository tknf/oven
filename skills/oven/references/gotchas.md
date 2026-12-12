# Gotchas and security defaults

- **oven supports Hono 4 and 5; Hono 5's own breaking changes still apply.**
  Under Hono 5, import runtime adapters from `@hono/*` (for example
  `upgradeWebSocket` from `@hono/cloudflare-workers`), expect Hono
  `setSignedCookie()` cookies issued under Hono 4 to read as missing, type
  `c.req.json()` (now `unknown`) and keyless `c.req.query()` values (may be
  `undefined`), and do not pass `undefined` to `c.json()`. oven's own session,
  remember-token, and CSRF cookies are unaffected. See
  `docs/getting-started.md#upgrading-to-hono-5`.

- **`secure` cookie attribute is OFF by default** (session cookie, remember
  token). Set `secure: true` explicitly in production via the cookie options,
  and prefer a `__Host-` prefix when untrusted subdomains share the apex
  domain. oven warns once when such a cookie is set on an `https:` request
  (including on Cloudflare Workers); leaving `secure` unset is deprecated and a
  future major release will require it.
- **Rotate CSRF secrets alongside `session.regenerate()` (`Csrf#rotate`).**
  `AdminPanel` logins/TOTP completion and `Guard` remember-token login rotate
  any session-bound CSRF secret automatically; custom login handlers should
  call `csrf.rotate(c)` after authentication.
- **`RememberToken` supports per-identity revocation (`forgetAll`) and
  credential binding (`fingerprint` / `stamp`).** Pair `rotationGraceSeconds`
  (default 10s) for concurrent requests with `forgetAll(identity)`, `fingerprint`,
  or `issue(c, id, { stamp })` + `consume(c, { expectedStamp })` (which revokes
  both active and grace-window entries without rotating on mismatch or missing
  `stampHash`) when password changes or global logouts must invalidate
  outstanding remember cookies.
- **`CacheControl#use` downgrades shared caching on `Set-Cookie`.** Register
  it outside `SessionAccessor#register` so responses carrying `Set-Cookie`
  receive `private` `Cache-Control` and suppress non-private
  `CDN-Cache-Control`.
- **`storage.destroy(session)` always wins over `SessionAccessor`'s auto-commit.**
  `destroy` marks the `Session` instance destroyed (`session.isDestroyed`), so a
  `set`/`flash` made on that same instance earlier or later in the request (e.g.
  a "logged out" flash before destroying) does not get auto-committed and
  re-append a reviving `Set-Cookie` after the `Max-Age=0` destroy cookie. Existing
  DB/in-memory session rows are updated conditionally rather than upserted, so a
  concurrent request cannot resurrect a destroyed session row after logout.
  `KeyValueSessionStorage` only narrows that race (no conditional write).
- **Session storages have no absolute lifetime by default.** `ttlSeconds` is an
  idle expiry that activity keeps extending. Set `absoluteTimeoutSeconds` on
  `KeyValueSessionStorage` / `{SQLite,Pg,MySql}DatabaseSessionStorage` to cap a
  session's life from creation or regeneration; the database storages then
  require a `createdAt` column (not in the `*SessionsTable` factories).
  `CookieSessionStorage` has no server-checked expiry unless `ttlSeconds` or
  `absoluteTimeoutSeconds` is set (they sign `iat`/`exp` into a `v1.` payload),
  and a copied cookie survives logout until it expires.
- **`Guard`'s `except` is an exact-match public-path allowlist** —
  `except: ["/admin/login"]` skips session/provider or request `authenticate`
  entirely for that path (no glob/prefix matching, so keep the list minimal).
- **`OAuthFlow` (`@tknf/oven/auth`) binds OAuth/OIDC `state`, `clientId`, PKCE
  `code_verifier`, and `nonce` to the `Session` and consumes them single-use
  before exchanging the authorization code.** Pass `jwks` (`issuer` plus `keys`
  or `jwksUri`, optional `clockToleranceSeconds` defaulting to `60`) to
  validate OIDC ID tokens (`iss`, `aud`/`azp`, `exp`, `nbf`, `iat`, `sub`, and
  `nonce`) via `hono/jwt`'s `verifyWithJwks`, and call `session.regenerate()` +
  `csrf.rotate(c)` after establishing identity. Prefer a server-side
  `SessionStorage` over `CookieSessionStorage` (which cannot enforce
  single-use pending-state consumption across replayed cookies), use distinct
  `sessionKey` values per provider for concurrent multi-provider tabs, catch
  both `OAuthFlowError` and `OAuthError` in callbacks so consumed state commits
  on provider errors, pass matching `{ redirectUri }` to `complete()` if
  overriding a constructor `redirectUri` in `begin()`, pair `c.req.url`-derived
  `redirectUri`s with `TrustedHost`, and note cross-site `form_post` callbacks
  require `SameSite: "None"` + `Secure` on the session cookie and a matching
  `Csrf` exception.
- **Guard authentication modes are exclusive.** Use `authenticate(c)` alone or
  `session`/`identityKey`/`provider` with optional `remember`, `stamp`, and
  `stampKey`; omit the other mode's properties entirely, even undefined ones. When
  `stamp` is configured, use `Guard#login` (and `Guard#logout(c, { everywhere? })`
  to end the session) to resolve and bind `remember`
  before mutating `session` (`identityKey` and SHA-256 `stampKey`), clear any
  prior remember cookie when `remember: true` is omitted, and rotate the session
  - CSRF secret together; unstamped or mismatched sessions/remember tokens fail
    closed and clear the session and remember cookie. Both modes default to
    `Cache-Control: no-store`. `authenticate` reads the external assertion and calls
    an application-owned verifier that checks signature, issuer, audience, expiry,
    and claim types before returning a subject; a decoded payload alone is not
    proof. See the auth guide's [request example](https://github.com/tknf/oven/blob/main/docs/auth.md#authenticate-each-request-without-a-session).
    Null/undefined fails, service errors
    propagate, and no subject is reused across requests. Authentication does not
    replace CSRF: an independent session can hold only the CSRF secret.
- **Password reset requires an atomic conditional update.**
  `PasswordReset.updatePassword(user, passwordHash, expectedFingerprint)` returns
  true only if the stored fingerprint still matches and the password changed.
  Compare against the supplied verification-time fingerprint, never a fresh
  read after hashing. `reset()` returns null on a lost race; `verify()` does not
  consume. Keep the comparison and update in one database
  statement. Prefer a full password-hash fingerprint and ensure custom hashing
  uses fresh salts so it changes even for the same password. Changing an existing
  fingerprint expression invalidates outstanding links; reissue them.
- **`MySqlModel#upsert` fires on any UNIQUE constraint; `target` only guides
  the post-write re-`SELECT`.** When `conflict.target` is omitted,
  `MySqlModel#upsert` checks the primary key first and falls back to declared
  UNIQUE columns, constraints, and indexes on the Drizzle table. Pass
  `conflict.target` when conflicting on an undeclared UNIQUE index.
- **`MySqlModel#createMany` issues one multi-row `INSERT`** and reads back
  rows via `retrieveMany` in input order (chunked by `maxInValues`); the
  read-back remains non-atomic without `with(tx)` because MySQL lacks
  `RETURNING`.
- **Pass `format: "v1"` to `UrlSigner` and `DataToken`** to sign with a key
  derived per class (HKDF), so one class's signature never verifies in another
  with a shared secret. `verify` accepts both formats, so enable it once every
  instance runs a version that verifies `v1`. `CookieSessionStorage` uses a
  derived key whenever `ttlSeconds`/`absoluteTimeoutSeconds` is set.
- **Pass `{ purpose }` to both `Encrypter#encrypt` and `#decrypt`** (for example
  `"user.api-key"`): it binds the ciphertext to its use (AES-GCM AAD, `v1.`
  format with an HKDF key). A `v1.` value decrypts only with the same purpose;
  legacy values (no prefix) still decrypt. Omitting it on `encrypt` warns once.
- **`secrets` must be high-entropy random ~32 bytes** (`Encrypter`, `UrlSigner`,
  `WebhookVerifier`, `CookieSessionStorage`, ...). Weak/short secrets only emit
  a `console.warn`, never throw — do not rely on the runtime to catch it.
- **`setSecurityWarningMode("throw")` (`@tknf/oven/security`) turns every
  one-time security warning into a `SecurityWarningError` with a `code`** (cookie
  `secure` unset in any environment, weak secret, `Encrypter` without
  `purpose`, non-atomic `RateLimiter` store, `AdminPanel` without `csrf` or
  `rateLimiter`, `MailPreviewHandler` without `authorize`, WebSocket without
  `allowedOrigins`, CSRF field in `cacheFragment`, `Logger` without `redact`).
  Use it in a test setup file, not in production; it sees only code that runs.
- **`WebhookVerifier#verify` verifies raw-byte HMACs and preserves Hono `bodyCache`**
  (capped at `maxBodyBytes` / 1 MiB default; calling `verify(rawRequest)` twice
  on a consumed non-Hono `Request` throws `TypeError`) and supports combined
  (`t=...,v1=...`) or separate `timestampHeader` formats across
  `hex`/`base64`/`base64url` encodings. `replayStore` entries are only recorded
  after HMAC and timestamp verification pass, always deduplicating on the
  signed `(timestamp, rawBody)` digest first and additionally on `idHeader` when
  present (note `idHeader` is unsigned). `KeyValueStore` replay checks are
  read-then-write (pair with a DB unique constraint if concurrent delivery
  atomicity is required).
- **`cacheFragment` (`@tknf/oven/view`) never caches a fragment containing a
  CSRF token field** (it renders and warns once) and treats a non-fragment value
  under its key as a miss. Never pass fragments using `Suspense` or
  `useRequestContext`; render forms outside it.
- **`Model#paginate` is keyset (cursor) pagination**, not offset — options are
  `{ limit, cursor?, direction?, where? }`; there is no `page` number. For an
  arbitrary-column-order, numbered-page listing (e.g. admin), use
  `Model#listPage({ where?, orderBy?, limit, offset? })` instead — offset-based,
  so prefer `paginate` for large-scale public listings. `PaginationView`
  (cursor, "next" link only) and `OffsetPaginationView` (offset, numbered page
  links + optional summary) are the matching `@tknf/oven/pagination` view
  components for each.
- **`Model` soft delete has no implicit global scope** — add
  `isNull(table.deletedAt)` to your own `where` when you want to exclude deleted
  rows. Concurrency uses `updateLocked` + a `lockVersion` column (`StaleRecordError`).
- **`Model` has no built-in tenant/row-level scope either.** `where` is always
  composed by the caller, and PK-addressed methods (`retrieve`/
  `retrieveMany`/`update`/`delete`/`softDelete`/`restore`/`touch`/`increment`/
  `decrement`/`updateLocked`) bypass `where` entirely — a
  forgotten tenant condition silently reads/writes across every tenant. Write
  the scope as an explicit subclass (bind the tenant id, override every
  method that can leak); see the "Tenant-scoped models" recipe in
  `docs/models.md` for the full pattern, including `with(tx)` and the
  INSERT-side pitfall.
- **`Csrf#verify` caps form-token extraction at 64 KiB by default.** Set
  `maxFormBodyBytes` to a positive safe integer to change the byte cap.
  Oversized or malformed forms return 403 even with the token field first;
  use `X-CSRF-Token` for larger uploads or raise the cap. A non-empty header
  takes precedence and skips the body read. Run verification before
  body-consuming middleware: cached Hono bodies are supported, but previous
  buffering cannot be undone. `validateUploadedFile` still checks an already
  buffered `File`; use `hono/body-limit` ahead of upload parsing for an overall
  request limit, including header-token requests.
- **`IdempotencyKeys` inherits `KeyValueStore`'s eventual-consistency and
  non-atomicity model across isolates.** Synchronous same-isolate duplicates are
  rejected in memory and lock release/commit writes are fenced by `lockId`, but
  cross-worker retries or eventually consistent KV reads can still race; use a
  database `UNIQUE` constraint when strict exactly-once execution is required.
  Set `scope(c)` on authenticated endpoints, note that the query string is bound
  into the fingerprint (`422` on query or body mismatch), only `2xx`/`3xx`/`4xx`
  excluding `401`/`403`/`404`/`408`/`429` are cached (`<200`, `>=500`,
  `text/event-stream`, and oversized `Content-Length` skip cloning and release the
  lock), `Set-Cookie`/`Set-Cookie2`/`Clear-Site-Data`/`WWW-Authenticate`/
  `Connection`-nominated headers are stripped on replay (`Content-Encoding` is
  preserved), Hono `bodyCache` (`FormData`, `text`, `arrayBuffer`, `json`) and
  upstream `c.header(...)` are supported cleanly, and payloads must stay within
  `maxRequestBodyBytes` / `maxResponseBodyBytes` (default 1 MiB).
- **`widget: "file"` has no `value`** — browsers refuse to pre-populate
  `input[type=file]`'s selection, so `Form#toInput` never sets a key for it
  either; render a previously uploaded file separately if you need to show it.
  The older `widget: "input"` + `type: "file"` spelling still works.
- **Validate uploads with `await validateUploadedFileContent(file, constraints)`**
  (`@tknf/oven/form`): it adds a magic-byte check for PNG/JPEG/GIF/WebP/PDF, so
  a spoofed `file.type` fails. The synchronous `validateUploadedFile` checks only
  the client-declared type.
- **`validateUploadedFiles` (`@tknf/oven/form`) shares one
  `UploadedFileConstraints` across every file in a `multiple: true` field** —
  there's no per-file override. Wildcard MIME entries such as `"image/*"`
  exclude `"image/svg+xml"` by default (list `"image/svg+xml"` explicitly to
  opt in). Convert a failure with
  `toUploadedFileFormErrors(result, field)` into `FormError[]`;
  `localizeUploadedFileError` accepts each batch entry directly.
- **CSRF is not automatic on `AdminPanel`** — inject a `Csrf` instance so write
  routes are verified, or pass `csrf: false` when CSRF is verified upstream.
  When omitted, a one-time `console.warn` fires on the first unsafe request
  (omission is deprecated; the next major will require `Csrf` or `false`); the
  `accounts` option requires a `Csrf` (the constructor throws).
- **`AdminPanel`'s header user-tools block is opt-in** — inject
  `userTools: (c) => ({ greeting?, links? })` to render a greeting plus links
  (e.g. "View site" / "Log out") in the header. Omit it and nothing renders
  unless `auth`/`accounts` login is wired, in which case a logged-in operator
  gets a default greeting and a POST "Log out" link. A link with `method: "post"`
  renders as a `<form>` + submit button (needed for logout) and picks up the
  CSRF hidden input automatically when `csrf` is also injected; other links
  render as plain `<a>`.
- **`AdminPanel`'s login/logout is opt-in via `auth: { authenticate }`** —
  admin doesn't assume the app's user table shape, so `authenticate: (c, {
username, password }) => Promise<AdminIdentity | null>` (verify however
  you like, e.g. `verifyPassword` from `@tknf/oven/auth`) is the only thing
  the app supplies; `auth` requires `session` to also be injected (throws
  otherwise) and, once wired, registers `GET`/`POST /login` +
  `POST /logout`, redirects any logged-out request to
  `/login?next=<path>` (confined to `basePath`, so an external `next` is
  ignored), reissues the session id on successful login (fixation
  defense), and — unless you also inject `userTools` — defaults the header
  greeting/logout link from the logged-in identity. `authorize` still runs
  on every logged-in request; `auth` only answers "who is this", not "are
  they allowed in here". Without `auth` (or `accounts`) there are no login
  routes and no redirect gate; `authorize` alone gates access.
- **`AdminPanel`'s built-in `/login` is not rate-limited unless you inject
  `rateLimiter`** — a `RateLimiter` (`@tknf/oven/security`), applied to
  `POST /login` before `auth.authenticate` runs (5 attempts per submitted
  username per 5 minutes, key `` `admin-login:${normalizeAdminUsername(username)}` ``
  or `` `admin-login:sha256:<digest>` `` when the normalized/encoded username
  exceeds 128 chars, keeping keys bounded across KV/SQL/file stores); a rejected
  attempt re-renders the login screen with a generic message and `429`
  without calling `authenticate` at all, and a successful login resets the
  counter. Only meaningful when login is wired (`auth`/`accounts`); when it
  is and `rateLimiter` is omitted, a one-time `console.warn` fires at
  construction (`/login` still serves every submission — no fail-closed
  default).
- **`rateLimit` (`@tknf/oven/security`) hashes composite keys with
  `normalizeRateLimitKey` and uses atomic DB counters when available.** Return
  an ordered tuple (such as `[trustedIp, normalizedEmail]`) from `keys(c)` to
  avoid delimiter collisions and length limits (`<= 119` URL-encoded chars), or
  `null`/`undefined` to skip rate limiting. `rateLimit` does not include
  `c.req.path` implicitly — pass a distinct `prefix` or include `c.req.path`
  when sharing one `RateLimiter` across routes, and place body-reading `keys`
  callbacks after `hono/body-limit` and `csrf.verify`. `InMemoryKeyValueStore`,
  `{SQLite,Pg,MySql}DatabaseKeyValueStore`, and `DurableObjectKeyValueStore`
  implement `AtomicFixedWindowCounter`; `CloudflareKVStore`/`UpstashRedisStore`/
  `FileKeyValueStore` fall back to non-atomic `get` -> `set`, and `RateLimiter`
  warns for them unless constructed with `{ allowNonAtomic: true }`. On Cloudflare
  Workers use `DurableObjectKeyValueStore` (export `KeyValueDurableObject` from
  the Worker and bind it): KV rejects more than one write per second per key.
- **Read the client IP with `clientIp(c, source)`, never a raw header.**
  `CF-Connecting-IP` / `X-Forwarded-For` are client-controlled unless a proxy
  overwrites them. Pick `{ source: "cloudflare" }` only behind Cloudflare,
  `{ source: "x-forwarded-for", trustedProxies: n }` behind `n` appending
  proxies, or `{ source: "connection", getConnInfo }` when clients connect
  directly. It returns `undefined` when no address is available; never map that
  to a shared constant like `"unknown"` (one client could exhaust everyone's
  bucket).
- **Use `RateLimiter.isLimited` for failure-only verification flows** — probe
  before verification, call `consume` only after a failed verification, and do
  not reset or consume after success. The probe accepts `windowSeconds` for API
  symmetry but never starts or extends a window; an active stored `resetAt`
  remains authoritative. This is non-atomic: eventually-consistent stores can
  return stale data, and the probe widens the race window before a failed
  verification is counted. The built-in `AdminPanel` login flow above remains
  an every-attempt `consume`/success `reset` flow.
- **`AdminPanel` has no request body size limit unless you inject
  `bodyLimitBytes`** — wires `hono/body-limit` (`bodyLimit({ maxSize:
bodyLimitBytes })`) ahead of every request-processing middleware, including
  CSRF verification and any of the panel's own `parseBody` calls, so an oversized
  request (e.g. against an `AdminResource` form with a `File` field) is
  rejected before it's buffered rather than after. Omitting it keeps the
  absence of an overall request limit and emits no one-time warning. An injected
  `Csrf` independently caps form-token extraction at 64 KiB; configure its
  `maxFormBodyBytes` for larger HTML uploads or send `X-CSRF-Token`.
  `bodyLimitBytes` alone does not raise that cap.
- **`AdminPanel` sends a strict `Content-Security-Policy` header on every
  response by default — no wiring needed.** The default is
  `default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'`
  (the panel's screens are script-free SSR HTML with only an inlined
  `<style>`). Pass `contentSecurityPolicy: "<policy>"` to replace it, or
  `contentSecurityPolicy: false` to omit the header (e.g. if you've
  customized the layout with a script or an external image). `SecureHeaders`
  (`@tknf/oven/security`) sets no CSP of its own — this is unrelated to it.
- **`FetchMailer` ships no vendor implementation on purpose.** Subclass it and
  implement `buildRequest` (`MailMessage` → `Request`) for your provider; `send`,
  timeout, and header-injection validation are inherited. See `docs/mailer.md`'s
  complete `ResendMailer` example for a copy-paste starting point (field
  mapping, Base64 attachment encoding, `ScopedValueAccessor` API-key wiring).
- **Gate `MailPreviewHandler` with `authorize`** (for example
  `() => import.meta.env.DEV`); a rejected request gets `404`. Without it the
  previews are public and a one-time `console.warn` fires (omission is
  deprecated; the next major will require `authorize`).
- **Construct loggers with `redact: true`** (`new ConsoleLogger(fields, { redact: true })`).
  Masking matches key names and recurses into plain objects and arrays. Omitting
  `redact` logs fields unmasked with a one-time warning (deprecated; the next
  major will mask by default).
- **`@tknf/oven/admin` also ships operator accounts to back `auth`** —
  `SQLiteAdminAccounts`/`PgAdminAccounts`/`MySqlAdminAccounts` over a shipped
  users table (`sqliteAdminUsersTable()` etc., or spread
  `sqliteAdminUserColumns()` into your own table, keeping the `username`
  UNIQUE index). Security defaults to keep intact: usernames are normalized
  (trim + lowercase) at the service boundary (cross-dialect uniqueness);
  passwords are PBKDF2-hashed with a minimum length of 8 (configurable
  `minPasswordLength`) and a hard maximum of 1024; `authenticate` is
  enumeration-safe (dummy-hash verification when no user matches, inactive
  accounts cost the same, every failure returns the same `null`) and rejects
  oversized passwords before hashing. Do not raise the `iterations` option
  when the app runs on Cloudflare Workers (workerd rejects PBKDF2 above
  100,000 iterations and `verifyPassword` maps the error to `false` — logins
  fail silently), and never expose the users table as an `AdminResource`
  (the screens would render `passwordHash`). Permissions are plain strings
  (`resourcePermission(key, action)`, built-ins like `"audit.view"`) stored
  per user (`setUserPermissions`/`userPermissions`) — without the `accounts`
  option the panel does not enforce them (check them in your own
  `authorize`); with it, the panel enforces them (see below). Opt-in per-account
  lockout: spread `sqliteAdminUserLockoutColumns()` (`failedAttempts`/
  `lockedUntil`) alongside `sqliteAdminUserColumns()` and pass
  `lockout: { maxAttempts, lockDurationSeconds }` to the constructor (both
  ≥ 1, and the table must carry both columns — the constructor throws
  otherwise). `authenticate` then locks an account after `maxAttempts`
  consecutive failures, keeps enumeration safety (a locked account returns
  the same `null` a wrong password gets, verified against the real hash for
  timing parity), resets the counter on success, and unlocks on its own once
  `lockDurationSeconds` elapses or via `unlockUser(userId)` (works off
  column presence alone, independent of the `lockout` option). It's a
  deliberate availability trade-off — an attacker who knows a username can
  lock that account — so pair it with `AdminPanel`'s `rateLimiter` (see
  above) rather than relying on either alone; see `docs/admin-accounts.md`'s
  Gotchas for the full reasoning.
- **Opt-in RFC 6238 TOTP two-factor auth**: spread `sqliteAdminUserTotpColumns()`
  (`totpSecret`/`totpEnabledAt`/`totpLastUsedStep`) alongside
  `sqliteAdminUserColumns()` — no constructor option, unlike lockout; column
  presence alone unlocks `beginTotpEnrollment(userId, { issuer, accountName?
})` (generates+stores a Base32 secret, returns it with a scannable
  `otpauthUrl`; QR rendering is app-side), `confirmTotpEnrollment(userId,
code)` (verifies against the pending secret, only then sets
  `totpEnabledAt`), `verifyTotp(userId, code)`, and `disableTotp(userId)`.
  `verifyTotp`'s replay guard is a single atomic conditional UPDATE (`step`
  must be strictly greater than the stored `totpLastUsedStep`) — a code is
  usable at most once even under concurrent requests. `AdminPanel`'s login
  gets a second step automatically per-operator, by shape — no option to
  set: `accounts.users.verifyTotp` present AND the row's `totpEnabledAt`
  non-null. Password success then redirects to `/login/totp` (5-minute
  pending window) instead of setting the identity; `rateLimiter`, when
  wired, protects this step too (same 5-per-5-minutes budget, key
  `` `admin-totp:${pendingUserId}` ``, distinct from the password step's
  key). `totpSecret` is stored as plain text — encrypt the column yourself
  if a DB compromise exposing it is a concern; see `docs/admin-accounts.md`'s
  "Add TOTP two-factor authentication" for the full flow.
- **`AdminPanel`'s `accounts` option hands enforcement to the panel
  instead** — `accounts: { users, groups? }` (the same services above):
  derives the built-in login from `users.authenticate` when `auth` isn't
  also given (an explicit `auth` overrides the derived one — an escape
  hatch, e.g. for rate limiting — but its identity's `id` must then be an
  accounts user id); makes `authorize` optional (a built-in permission
  gate resolves each route's required permission — resource
  view/create/update/delete, `jobs.view`/`.manage`,
  `settings.view`/`.manage`, `audit.view` — and checks it against the
  operator's granted set; an explicit `authorize` still runs, ANDed with
  the gate); requires both `session` and `csrf` (constructor throws
  otherwise); re-validates the operator row against the DB on **every
  request**, so `isActive: false` or a deleted row revokes access
  immediately; and lets superusers bypass every permission check. A
  password change, or enrolling/re-enrolling/disabling TOTP, ends every
  outstanding session too: at login the panel stores a short
  `passwordStamp` fingerprint of `passwordHash` **and** the row's
  `totpEnabledAt` alongside the identity, re-derives it from the current
  row on every later request, and signs the session out on a mismatch —
  `setPassword`'s fresh PBKDF2 salt, or a changed `totpEnabledAt`,
  guarantees a mismatch after either kind of change (so a session
  established before an account enrolled TOTP can't keep bypassing the
  second login step once enrollment completes). A session with no stamp at
  all is rejected the same way. This applies only to
  the `accounts` option — a hand-rolled `authorize`/`auth` gets neither
  behavior (see `docs/admin-accounts.md`'s Gotchas section). A pending TOTP
  second-step is also kept from ever coexisting with a logged-in session:
  logging in directly (no TOTP required) and logging out both clear any
  leftover pending state, and `/login/totp` itself refuses to render or
  process one while the session already has a logged-in identity — so an
  abandoned TOTP attempt for one account can never switch a later session
  back to it. When omitted, `audit.actor` defaults to the logged-in
  identity's label (falling back to its id), falling back further to the
  literal `"admin"` when there's no login wiring or no logged-in identity.
- **Injecting `accounts.users` also turns on a built-in, superuser-only
  `/accounts/users` screen** (plus `/accounts/groups` once `accounts.groups`
  is injected too) for creating, editing, and deleting operators —
  `/accounts/*` requires `isSuperuser: true` regardless of any granted
  permission string, and the nav/dashboard hide any link a non-superuser
  couldn't actually open. Permission checkboxes only ever offer
  `ADMIN_BUILTIN_PERMISSIONS` (the five built-ins, exported from
  `@tknf/oven/admin`) plus `resource.<key>.<action>` per wired resource;
  saving preserves any already-stored permission string the screen doesn't
  recognize instead of dropping it. Deactivating, demoting, or deleting the
  last active superuser is refused. Writes are audited as
  `accounts.user.create`/`.update`/`.delete`/`.setPassword` and
  `accounts.group.create`/`.update`/`.delete` (`setPassword` never records
  the password itself). The last-active-superuser guard is a service-layer
  feature (`updateUser(id, patch, { protectLastActiveSuperuser: true })` /
  `deleteUser(id, { protectLastActiveSuperuser: true })`, all three
  dialects): a rejected write throws `LastActiveSuperuserError`
  (`@tknf/oven/admin`) via a single conditional `UPDATE`/`DELETE`, not a
  check-then-act read, so it holds under concurrent requests too. The panel
  always passes that option; a script calling `accounts.updateUser`/
  `deleteUser` directly gets the same protection only by passing it too
  (omit it for the unguarded call). Unknown-permission preservation, by
  contrast, is UI-only — `accounts.setUserPermissions` itself always
  overwrites the stored set outright.
- **Operator groups (`SQLiteAdminGroups`/`PgAdminGroups`/`MySqlAdminGroups`)
  layer named permission groups over the accounts** — constructed with both
  shipped tables (`sqliteAdminGroupsTable()` + `sqliteAdminUserGroupsTable()`).
  `setUserGroups` replaces a user's memberships with two statements (DELETE
  then INSERT — not transactional, deliberately fail-closed: a mid-way
  failure leaves fewer groups, never stale extras; re-run on error), and
  group permissions resolve via `permissionsForUser(userId)` (the union of
  every group's set). The `accounts` gate unions it with the user's own
  `userPermissions` itself; without `accounts`, combine them in your
  `authorize`. Group names are only trimmed, never lowercased (unlike
  usernames).
- **`AdminResource#filters()` is a closed allowlist** — declare each filter's
  `options` explicitly; a query value outside that list is silently ignored
  rather than applied. The sidebar (`#changelist-filter`) only renders once
  `filters()` returns at least one entry.
- **`AdminResource#dateHierarchy()` adds a year/month/day drilldown nav to the
  list screen** — return an integer epoch-millisecond column name and
  `?dhy=`/`?dhm=`/`?dhd=` narrow the list to that period (combined with any
  search/filter via `AND`), one level deeper per selection. It's a
  simplified drilldown: the enumerated years/months/days span the column's
  min to max value (two `AdminModel#listPage` calls, no new aggregation
  query), not only periods that actually contain rows, so a selected period
  can render an empty list. No nav renders unless implemented.
- **`AdminPanel` renders every screen from a JSON-safe view model** —
  handlers keep authentication, permission checks, CSRF, rate limiting,
  validation, audit logging, status codes, redirects, and headers, then pass
  only an `AdminViewModel` (`@tknf/oven/admin`) to the renderer, never the
  `Context`. Resource rows carry only `columns()` plus the primary key
  (`exclude()`d columns are dropped), account rows never carry `passwordHash`
  or TOTP secrets, and forms are `FormBinding` (`toJSON()` gives
  `{ fields, baseErrors }`). See `docs/admin.md`'s "Screen view models".
- **Replace form widgets with `widgets`, not by hand-writing inputs** —
  `FormView`/`FormField` take `widgets: FormWidgets` (per built-in widget, plus
  `custom: { [type]: renderer }` for `widget: "custom"` fields; unregistered
  custom types fall back to a text input). Renderers get the `BoundField`, so
  names/prefixes stay correct. `FormView` sets `enctype="multipart/form-data"`
  itself when a field is a file input (`includesFiles` for inline/child file
  inputs). `AdminPanelOptions.formWidgets` applies widgets to the admin
  resource form.
- **`AdminPanel`'s `json: true` serves view models as JSON** to requests
  with `Accept: application/json` (no `t`/`assets`), and accepts JSON bodies
  (`true` = checked, `false`/`null` = omitted). Same handlers, so auth,
  permissions, CSRF (`X-CSRF-Token` header), rate limits, and validation
  apply. Completed actions are `200 { redirect, messages }` (not flashed),
  validation failures `422` with the view model, not-logged-in `401
{ error, redirect }`, other errors `{ error }`.
- **Customize `AdminPanel` screens with `views`/`css`/`scripts`** — `views`
  replaces one screen's renderer (`(vm) => JSX`, unlisted screens use
  `adminDefaultViews`); a denied request never reaches it and a validation
  failure reaches it with errors and `422`. `css: { replace?, append? }` is
  inlined verbatim (developer input only). `scripts: { src? }` adds a
  per-request nonce (`vm.assets.nonce`) and `script-src 'nonce-…'` to the
  default CSP; a string `contentSecurityPolicy` is sent unchanged without it.
  Do not override `middleware()`/`register()` in a subclass to customize: it
  can drop auth and CSRF and is unsupported.
- **`AdminPanel`'s dashboard (`GET /admin`) is resource-driven** — once you
  inject `resources`, the dashboard shows a module list of every resource
  (with `Add`/`Change` links) instead of the plain welcome message. Every
  screen but the dashboard also renders a breadcrumb trail below the header.
- **Navigation is a left sidebar (`#nav-sidebar`), not a header nav bar** —
  every screen renders a vertical, JS-free link list (dashboard/jobs/
  settings/audit, then a resources heading and one link per `AdminResource`)
  so it stays a single scrollable column no matter how many resources you
  register.
- **`AdminPanel`'s create/edit forms have three submit buttons** —
  `_save`/`_addanother`/`_continue` (list / new-form / just-saved row's edit
  URL, respectively; a missing or unrecognized button name falls back to
  `_save`'s list redirect). Inject `session` (e.g. `SessionAccessor#use`) to
  flash a one-time "added/changed/deleted successfully" `<ul class="messagelist">`
  banner on the next screen; without it, no banner is shown.
- **`AdminPanel` deletes are two-step** — every `Delete` link navigates to a
  `GET /resources/:key/:id/delete` confirmation screen; the row is removed
  only when that screen's form (hidden `post=yes` field) is submitted. A
  `POST` without `post=yes` redirects back to the list without deleting.
- **`AdminPanel`'s list screen supports bulk delete** — a writable resource
  with at least one row shows a row-checkbox column and an actions bar
  (`<select name="action">` + `Run`). Choosing "Delete selected {label}" and
  running it is also two-step: it posts `action`/`_selected_action` (no
  `post=yes` yet) to render a confirmation screen, which then posts
  `post=yes`/`action=delete`/`_selected_action` back to actually delete. Both
  the actions-bar form and the create-form POST target the same
  `/resources/:key` URL; `AdminPanel` dispatches on whether `action` is
  present in the body. `AdminModel` requires a `count(where?)` method (all of
  `SQLiteModel`/`PgModel`/`MySqlModel` already have it); the list screen shows
  the total row count near pagination for every resource, writable or not.
- **`AdminPanel`'s list screen is numbered pagination + single-column sort**,
  built on `AdminModel#listPage` (not `Model#paginate`) — `?o=<i>`/`?o=-<i>`
  sorts the `i`-th display column (`AdminResource#columns()`'s order)
  ascending/descending with a primary-key descending tiebreaker (falling back
  to primary key descending when absent or out of range); `?p=<n>` selects the 0-based page. Clicking a column header or
  a filter link resets to page 0; only the paginator's own page links keep the
  current sort/search/filters. Both the resource list and the accounts-user
  list render this pagination with `OffsetPaginationView`
  (`@tknf/oven/pagination`).
- **`AdminPanel`'s list screen has an "Export CSV" link**
  (`GET /resources/:key/export.csv`) that dogfoods `@tknf/oven/view`'s
  `View` (a `csv()`-only subclass, called directly rather than through
  `respond()`) and `@tknf/oven/helpers`'s `csvDocument` (always with
  `{ formulaGuard: true }` — the file is meant to be opened in a
  spreadsheet app). It re-derives `where`/`orderBy` from the same
  `q`/filter/date-hierarchy/`o` params as the list route, so the export
  matches what's on screen, but is capped at 10,000 rows in one
  `listPage` call (no pagination) — writable and read-only resources
  alike, gated by the same `resource.<key>.view` permission as the list
  itself (no separate export permission).
- **`AdminResource#inlines()` renders and persists child rows, but not
  atomically.** Each `AdminInline` (child `model`/`table`/`primaryKey`/
  `foreignKey`/`form()`, plus `extra` blank rows, default 3) renders a
  fixed-row `.inline-group` table inside the parent's create/edit form —
  no "add another row" JS. Row `i`'s fields use the name prefix
  `${key}-${i}`; an existing row additionally carries hidden
  `${key}-${i}-__pk` and a `${key}-${i}-__delete` checkbox, and the group
  carries a hidden `${key}-__total` (clamped at 1,000 rows). Submitting the parent form validates
  the parent and every row first (re-rendering `422` with nothing written
  if any of them fails), then creates/updates/deletes each row via
  `inline.model` — a checked `__delete` on a row with `__pk` deletes it, a
  row with `__pk` and filled-in fields updates it, a row with no `__pk`
  but at least one non-empty field creates it, and an untouched blank row is
  skipped. Every submitted `__pk` must name an existing child of the parent
  being edited (none are accepted on create), or the request gets `404` with
  nothing written; created and updated rows always get `foreignKey` set to
  the parent's id. The parent write and the child writes are separate
  sequential calls, not one transaction. The child `Form#fields()` should
  omit the foreign key column.
- **`AdminPanel` uses AAA-contrast (7:1) text colors** plus a skip link to `#content`,
  a `<nav>`/`<ol>` breadcrumb trail, sortable/labeled table headers
  (`scope`, `aria-sort`, per-link `aria-label`), no inert "select all"
  checkbox, and `aria-current="page"` on both the active sidebar item and
  the current breadcrumb; every added string lives under the `a11y.*`
  catalog keys in `admin_catalog.ts`.
- **WebSocket routes need an Origin check + connection authorization**: pass
  `middleware(upgradeWebSocket, { allowedOrigins: "same-origin" })` (or a list of
  public origins behind a URL-rewriting proxy) and authorize in
  `BroadcastWebSocket`'s `authorize` hook (prevents Cross-Site WebSocket
  Hijacking). Omitting `allowedOrigins` warns once and is deprecated.
- **Database broadcasters guard against stale polls and out-of-order commits.**
  `{SQLite,Pg,MySql}DatabaseBroadcaster` tag each subscribe/unsubscribe cycle
  with a polling generation so an in-flight query cannot leak across
  re-subscriptions, emit `BroadcastMessage.id` as stringified row IDs, and
  implement `replay(channel, afterId)` bounded by `retentionSeconds` and
  `pollLimit`. PostgreSQL and MySQL also track skipped auto-increment ID ranges
  for `commitLagMs` (default `5000`, `0` to disable) to deliver late-committing
  transactions without duplicating higher IDs, including channel-scoped gaps
  discovered during `replay()`.
- **`broadcastSse` emits `id:` fields, replays on `Last-Event-ID`, bounds
  per-connection buffering (`maxQueueSize`, default `100`), and skips invalid
  CR/LF/NUL `event`/`id` values.** Live subscriptions are registered before `replay()`
  runs so concurrent live events are buffered and deduplicated against replayed IDs
  (`options.lastEventId: null` disables replay). Overflow, validation errors,
  replay failures, and stream write errors report via `options.onError`; queue
  overflow, replay failures, and write failures close the stream cleanly.
- **`DurableObjectBroadcaster` reconnects automatically with exponential
  backoff** (`reconnectInitialDelayMs`/`reconnectMaxDelayMs`, `reconnect: false`
  to opt out) — still at-most-once: a `publish` while the socket is down (or
  reconnecting) is never redelivered. `onDisconnect`/`onReconnect` are
  observability-only hooks (logging/metrics); there's nothing to act on beyond
  that since the adapter retries on its own.
- **Sanitize user-derived `Storage`/`KeyValueStore` keys** (no `..`, path
  separators, or `FileStorage`'s reserved `.oven-meta.json` suffix) at the
  application boundary; `UpstashRedisStore` rejects `"."`/`".."` and
  `FileStorage` checks symlinks on `get`/`put`/`delete`.
- **The remote adapters below auto-switch `put` to a multi-request upload
  above 100 MiB, but the threshold, protocol, and streaming story differ per
  backend.**
  `S3Storage` buffers a `ReadableStream` fully first (SigV4 needs the whole
  body); configure `maxBytes` to reject and cancel a stream as soon as its
  running byte count crosses the cap, before signing or sending. This limits
  accepted bytes, not producer allocations or buffering/signing copies. It then
  multiparts a `Blob`/`ArrayBuffer` above 100 MiB.
  `GoogleCloudStorage` switches a `Blob`/`ArrayBuffer` above 100 MiB to a
  resumable upload, while a `ReadableStream` always stays on the simple upload
  (with `duplex: "half"` for Node streaming, optional `maxBytes` byte capping
  on the stream, and optional `timeoutMs`). `R2Storage`
  (`@tknf/oven/cloudflare`) passes `Blob`/`File`/`ArrayBuffer` directly to
  `bucket.put` up to 100 MiB and slices into 100 MiB multipart parts above
  100 MiB — pass `File`/`Blob` directly rather than calling `.stream()`.
  Known-length `ReadableStream`s (`Request`/`Response` bodies with
  `Content-Length`, `FixedLengthStream`) pass straight to `bucket.put` without
  buffering (up to ~5 GiB single-put limit; use `MultipartUploader` above that);
  unknown-length streams fall back to O(n) 5 MiB chunking (holding at most one
  full part in memory at a time) and switch to Multipart Upload above 5 MiB (up
  to ~48.8 GiB across 10,000 parts).
- **S3 automatic multipart cleanup is best-effort.** Failed abort requests
  (HTTP other than 404, or transport errors) warn without sensitive request
  details, preserving the original upload error. Monitor warnings and configure
  incomplete-upload lifecycle cleanup. Completion XML escapes ETags; UploadId
  parsing expects the canonical unprefixed, attribute-free element.
- **For multipart uploads across client requests, use `MultipartUploader`.**
  `R2Storage` and `InMemoryStorage` implement this optional interface from
  `@tknf/oven/storage`. Creation returns `{ key, uploadId }`; uploading a part
  returns `{ partNumber, etag }`. Retain both, use the latest metadata when
  replacing a part, and pass a nonempty ascending list without duplicates to
  complete. Completion returns `MultipartUploadResult` with the finalized
  object's backend-confirmed byte count as `size`; abort returns void. A size
  comparison here runs after publication, so the application handles mismatches
  and cleanup. R2 passes bodies to its binding and
  propagates errors without automatically aborting; handle expired uploads and
  races in the caller. Authenticate and validate each request, authorize the
  key/upload ID, enforce request/total limits, and clean up abandoned uploads.
  Cookie-authenticated browser uploads need CSRF protection (`X-CSRF-Token`).
  The in-memory implementation buffers everything and skips provider size/count
  limits and expiry; use it for unit tests, not production large uploads.
- **`GcsUrlSigner` signs with a service account's RSA key, not a shared
  secret.** `clientEmail`/`privateKeyPem` come from a service account JSON
  key's `client_email`/`private_key` fields — treat `privateKeyPem` like any
  other credential (Worker secret, not checked-in config); it can sign a
  download URL for anything in the bucket.
- **`storageResponse` hardens HTTP file downloads, not key authorization.**
  Authorize the caller and validate user-derived keys before calling
  `storageResponse(c, storage, key, options?)`. It always attaches
  `X-Content-Type-Options: nosniff`, defaults `Content-Disposition` to
  `"attachment"`, sanitizes `filename` (with RFC 5987 `filename*` for non-ASCII
  names), downgrades active-content MIME types (`image/svg+xml`, `text/html`,
  `*+xml`, `*+html`, JS) to `"attachment"` even if listed in `inlineTypes`,
  integrates `ETag`/`Last-Modified` conditional `304` responses and single-byte
  `Range`/`If-Range` (`206`/`416`), and cancels unused streams on `HEAD`/`304`/`416`.
- **Job delivery is at-least-once** — make `Job#perform` idempotent.
  `{SQLite,Pg,MySql}DatabaseJobWorker` renews a running job's `lockedAt` every
  `leaseRenewalSeconds` (default a third of `visibilityTimeoutSeconds`; `false`
  disables it), so a long job is not re-claimed while its worker is alive.
  `{Pg,MySql}DatabaseJobWorker` claim optimistically by default; pass
  `skipLocked: true` for `FOR UPDATE SKIP LOCKED` claims when many workers share
  a table (needs interactive transactions and a connection pool).
  `InlineJobQueue` is for dev/tests only. `{SQLite,Pg,MySql}DatabaseJobQueue#with(tx)`
  returns a transaction-bound queue sharing the same options and ID generator so
  domain writes and enqueues commit or roll back atomically. `EnqueueOptions#uniqueKey`
  requires a `uniqueKey` column + composite `UNIQUE(name, unique_key)` index
  (`{sqlite,pg,mysql}JobsTable` now include this — apps upgrading those
  factory tables must run a migration; custom tables without `uniqueKey` fail
  only when `uniqueKey` is passed). `uniqueKey` must be a trimmed non-empty
  string (<= 255 chars), is scoped per `Job#name`, and on MySQL is subject to
  column collation case-/accent-folding unless using a binary collation.
  Duplicate enqueues no-op while an active row exists; workers delete rows on
  completion and set `uniqueKey = null` on permanent failure/abort. Optional
  `Job#schema` (`StandardSchemaV1`) validates payloads at enqueue time
  (`DB`/`Cloudflare`/`Test` queues — `InlineJobQueue` validates once inside
  `JobRegistry`) and before `perform` (`JobRegistry`); keep transforms
  JSON-round-trip idempotent. DB workers dead-letter only candidate payload
  validation failures (`JobPayloadValidationError` from the claimed row's own
  `schema`), routing `perform()` errors (including failed child enqueues) to
  retry backoff.
  `{SQLite,Pg,MySql}DatabaseJobWorker` increments `attempts` when claiming a row,
  aborts poison rows that already reached `maxAttempts`, fences completion
  `DELETE`/failure `UPDATE` statements against `lockedAt` + `attempts`, and
  catches `runOnce()` infrastructure errors in `run()` via `onWorkerError` +
  exponential backoff (`maxErrorBackoffMs`). `Schedule#run` tracks processed
  minute epochs so early timer wakeups do not double-fire and slow `runDue` runs
  catch up without skipping a minute.
- **DB-backed `KeyValueStore`/`SessionStorage` tables never GC themselves** —
  expiry is checked lazily on `get` only. Sweep them with
  `{SQLite,Pg,MySql}PruneExpiredRecordsJob`, invoked directly
  (`job.perform()`) from a `Schedule` entry / `ScheduledDispatcher` (see
  `docs/jobs.md`'s "Pruning expired rows" task).
- **Expired-record pruning isolates target failures.** Each
  `{SQLite,Pg,MySql}PruneExpiredRecordsJob.perform()` attempts all targets and
  then throws an `AggregateError` with original failures in target order.
  Successful deletions remain applied; retries safely revisit the targets.
- **`Datasource`/`RestDatasource` treat every response body as untrusted** —
  always pass a `schema`; a failed validation throws
  `DatasourceValidationError` (distinct from `DatasourceError`, which covers
  non-2xx transport failures, and `DatasourceParseError`, for a 2xx response
  whose body isn't valid JSON). `RestDatasource#retrieve` returns `undefined`
  only on `404`; other non-2xx statuses still throw, and
  `retrieve`/`update`/`delete` reject literal `"."` and `".."` IDs. `DatasourceError#body`/
  `DatasourceParseError#body` are truncated to 8192 characters — may still
  contain sensitive upstream data, so avoid forwarding them verbatim to logs.
- **`Datasource` is the constraint layer, not just an escape hatch.** Beyond
  `RestDatasource`'s retrieve/list/create/update/delete, any subclass can call
  the protected `request(path, { method?, query?, body?, headers?, schema? })`
  to define its own fully typed method for any endpoint — passing `schema`
  makes the return type infer from the schema, no cast needed. Use this for
  enveloped/metadata-carrying list responses (`{ items, totalCount, ... }`):
  declare a schema for the envelope and return `this.request(path, { schema:
envelopeSchema })` directly; `toArray` only fits a list that's a bare array
  or a thin `{ data: [...] }` wrapper, since it discards everything else.
- **ESM-only.** The package ships only ES modules; use it from an ESM project.
