# Changelog

All notable changes to this project are documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.1.0/),
and this project adheres to [Semantic Versioning](https://semver.org/).

## [Unreleased]

## [4.2.0] - 2026-12-12

### Added

- Added `setSecurityWarningMode`, `getSecurityWarningMode`, and `SecurityWarningError` (`@tknf/oven/security`; `SecurityWarningCode`, `SecurityWarningMode`). In `"throw"` mode, each one-time security warning (cookie `secure` unset, weak secret, `Encrypter` without `purpose`, non-atomic `RateLimiter` store, `AdminPanel` without `csrf` or `rateLimiter`, `MailPreviewHandler` without `authorize`, WebSocket without `allowedOrigins`, a CSRF field in `cacheFragment`, `Logger` without `redact`) throws on every occurrence instead, so a test suite can fail on insecure configuration. The default `"warn"` mode is unchanged.
- Added `absoluteTimeoutSeconds` to `KeyValueSessionStorage` and `{SQLite,Pg,MySql}DatabaseSessionStorage` (`@tknf/oven/session`), which ends a session a fixed time after it was created or regenerated regardless of activity. The database storages require an optional `createdAt` column (`{SQLite,Pg,MySql}SessionCreatedAtRecordTable`).
- Added `clientIp` and `ClientIpSource` (`@tknf/oven/security`) to read the client IP address from an explicitly trusted source (`CF-Connecting-IP`, `X-Forwarded-For` with a trusted proxy count, or the runtime's `getConnInfo`). The rate-limit examples in `docs/security.md` now use it instead of reading `CF-Connecting-IP` with an `"unknown"` fallback.
- Added the `skipLocked` option (`LockingDatabaseJobWorkerOptions`) to `PgDatabaseJobWorker` and `MySqlDatabaseJobWorker` (`@tknf/oven/jobs`). It claims each row in a transaction with `SELECT ... FOR UPDATE SKIP LOCKED`, so concurrent workers take different rows instead of racing for the same candidates.
- Added `Guard#logout(c, { everywhere? })` and `GuardLogoutOptions` (`@tknf/oven/auth`). It removes the identity and credential stamp, regenerates the session ID, rotates the session-bound CSRF secret, and clears the remember cookie; `everywhere: true` also revokes every remember token of the identity through the optional `forgetAll` of the `remember` adapter.
- Added `needsRehash(stored, { iterations? })` (`@tknf/oven/auth`), which reports whether a stored password hash was made with other settings. `{SQLite,Pg,MySql}AdminAccounts#authenticate` (`@tknf/oven/admin`) now re-hashes such a password with its `iterations` option after a successful login.
- Added `leaseRenewalSeconds` to `{SQLite,Pg,MySql}DatabaseJobWorker` (`@tknf/oven/jobs`). While `perform` runs, the worker renews the row's claim, so a job that runs longer than `visibilityTimeoutSeconds` is no longer re-claimed and run again by another worker. Renewal is on by default (a third of the visibility timeout); `false` disables it.
- `AdminPanel` (`@tknf/oven/admin`) now accepts `csrf: false` to state that CSRF is verified upstream, which silences the missing-CSRF warning.
- Added the `authorize` option to `MailPreviewHandler` (`@tknf/oven/mailer`). A request it rejects gets `404 Not Found`.
- Added `DurableObjectKeyValueStore` and `KeyValueDurableObject` (`@tknf/oven/cloudflare`): a strongly consistent `KeyValueStore` that routes each key to its own Durable Object and implements `AtomicFixedWindowCounter`, for `RateLimiter` on Cloudflare Workers.
- Added the `allowNonAtomic` option to `RateLimiter` (`@tknf/oven/security`).
- Added `validateUploadedFileContent` (`@tknf/oven/form`), an async `validateUploadedFile` that also checks the file's magic bytes, so a file whose declared `file.type` is spoofed (for example HTML sent as `image/png`) fails `allowedMimeTypes`.
- Added the `allowedOrigins` option to `WebSocketHandler#middleware` (`@tknf/oven/realtime`; `WebSocketMiddlewareOptions`, `WebSocketOriginPolicy`). It rejects an upgrade whose `Origin` is not allowed with `403`, which prevents Cross-Site WebSocket Hijacking.
- Added the `purpose` option to `Encrypter#encrypt` and `#decrypt` (`@tknf/oven/security`; `EncryptOptions`). With it, values use a `v1.` format with an HKDF-SHA256 key and the purpose bound as AES-GCM additional authenticated data, so a value encrypted for one purpose does not decrypt under another. `decrypt` still reads values in the previous format.
- The npm package now includes `docs/`, the agent skill under `skills/oven/`, `CHANGELOG.md`, `SECURITY.md`, and an `llms.txt` index, so `node_modules/@tknf/oven/` holds the guides for the installed version. README describes installing the skill for Claude Code as well as Codex.
- Added `ttlSeconds` and `absoluteTimeoutSeconds` to `CookieSessionStorage` (`@tknf/oven/session`). When either is set, the signed payload carries issue and expiry times (a `v1.`-prefixed format) and `get` treats an expired cookie as empty; the `v1.` format is signed with a key derived from the secret for sessions only (HKDF-SHA256); a cookie in the previous format is accepted once and re-issued in the new format. Without them, the format and behavior are unchanged.
- Added the `format` option to `UrlSigner` (`@tknf/oven/security`; `SignatureFormat`) and `DataToken` (`@tknf/oven/auth`). `"v1"` signs with a key derived from the secret for that class only (HKDF-SHA256) and marks the value with a `v1.` prefix, so a signature from another oven class with the same secret never verifies. `verify` accepts both formats; the default stays `"legacy"`.
- Added view model types for every `AdminPanel` screen (`AdminViewModel`, `AdminViewModelMap`, `AdminPageViewBase`, `AdminResourceRowView`, ...; `@tknf/oven/admin`). Each handler now builds a view model that is safe to serialize as JSON and passes only that to the renderer; the built-in HTML is unchanged.
- Added `FormBinding#toJSON()` (`@tknf/oven/form`), which serializes the bound fields and the whole-form errors.
- Added `views`, `css`, and `scripts` to `AdminPanelOptions` (`@tknf/oven/admin`). `views` replaces individual screen renderers (`adminDefaultViews` and `AdminViews` are exported); `css` replaces or appends to the built-in stylesheet; `scripts` loads script URLs with a per-request nonce that the default `Content-Security-Policy` allows. Without them, the HTML and the CSP are unchanged. `AdminLayout`, `AdminLoginView`, and `AdminTotpView` accept an `assets` prop, and `AdminHeadAssets` renders it.
- Added form widget replacement and custom widgets (`@tknf/oven/form`): `FormView` and `FormField` accept `widgets` (`FormWidgets`), `FieldDef` accepts `widget: "custom"` with a `type`, and `FormFieldMessages`, `FormBaseErrors`, and `hasFileField` are exported. `fieldsFromTable` is now also exported from `@tknf/oven/form`. `AdminPanelOptions.formWidgets` (`@tknf/oven/admin`) applies widgets to the resource form; `createAdminDefaultViews` and `AdminInlineGroupFields` are exported.
- Added `json` to `AdminPanelOptions` (`@tknf/oven/admin`). When enabled, a request that accepts `application/json` gets each screen's view model as JSON and may send a JSON body; the same handlers apply authentication, permission checks, CSRF (via `X-CSRF-Token`), rate limiting, and validation. Completed actions return `{ redirect, messages }`, validation failures `422`, and a request that is not logged in `401`.
- Added `oven new <dir>` to the CLI. It writes a runnable project for Node.js with SQLite (libSQL), Cloudflare Workers with D1, or Node.js with PostgreSQL (postgres.js) (`--runtime`, `--dialect`): app composition with `TrustedHost` and `SecureHeaders`, database wiring, a drizzle-kit configuration, a layout, an example domain, and route tests. The project uses Vite+ (`vp`).

### Changed

- `AdminAccountsUsersListView`'s `rows` (`@tknf/oven/admin`) now accepts `AdminAccountsUserListItem`, the listed fields of `AdminAccountsUserRow` without `passwordHash`. A full row is still accepted.
- Declared `engines.node` as `>=22.12.0` (the minimum required by Hono 5) and added Node 24 to CI. README and `SECURITY.md` now name the current `4.x` release line.
- `SessionAccessor` (`@tknf/oven/session`) and `RememberToken` (`@tknf/oven/auth`) now log a one-time `console.warn` when they set a cookie without the `Secure` attribute on an `https:` request. Unlike the existing `NODE_ENV` check, this also fires on Cloudflare Workers.
- `Logger` (`@tknf/oven/logging`) `redact` now masks sensitive keys inside nested plain objects and arrays, not only top-level fields.

### Deprecated

- Leaving the cookie `secure` option unset on a `SessionStorage` or `RememberToken` is deprecated. The next major release will require it to be set explicitly.
- Constructing a `Logger` without the `redact` option is deprecated and now logs a one-time warning (`NullLogger` defaults to `redact: false`). The next major release will mask by default; pass `redact: false` to keep fields unmodified.
- Omitting the `csrf` option of `AdminPanel` is deprecated. The next major release will require a `Csrf` instance or `false`.
- Constructing `MailPreviewHandler` without `authorize` is deprecated and now logs a one-time warning. The next major release will require the option.
- Constructing `RateLimiter` with a store that does not implement `AtomicFixedWindowCounter` (such as `CloudflareKVStore`) without `{ allowNonAtomic: true }` now logs a warning. The next major release will throw.
- Calling `WebSocketHandler#middleware` without `allowedOrigins` is deprecated and now logs a one-time warning per handler class. The next major release will default to `"same-origin"`.
- Calling `Encrypter#encrypt` without `purpose` is deprecated and now logs a one-time warning. The next major release will require it.

### Fixed

- `FormView` (`@tknf/oven/form`) now adds `enctype="multipart/form-data"` when the form has a file input, so the admin resource form can upload files.
- `cacheFragment` (`@tknf/oven/view`) now stores fragments in a tagged envelope and re-renders when the key holds any other value, so a string another `Cache#put` wrote under the same key is never returned as raw HTML. A fragment containing a CSRF token field is returned without being cached, with a one-time warning. Fragments cached by an earlier version are re-rendered once.
- `KeyValueSessionStorage#get` now reads the key again before its TTL refresh write, so a session destroyed after the first read is no longer resurrected by the refresh (best-effort on a non-atomic `KeyValueStore`).
- `{SQLite,Pg,MySql}AdminAccounts#authenticate` (`@tknf/oven/admin`) now verifies an unknown username against a dummy hash generated with the instance's `iterations` option instead of a fixed 100,000-iteration hash, so a custom iteration count no longer reveals whether a username exists through response time.

## [4.1.0] - 2026-12-09

### Changed

- Widened the `hono` peer dependency to `^4.12.27 || ^5.0.0`. `IdempotencyKeys` (`@tknf/oven/security`) now hashes parsed multipart form data before cached raw bytes, so Hono 5 replays stay independent of the multipart boundary, and `broadcastSse` (`@tknf/oven/realtime`) keeps omitting the `id:` line for an empty `BroadcastMessage#id` on Hono 5.

## [4.0.0] - 2026-12-06

### Added

- Added `rateLimit`, `normalizeRateLimitKey`, and `RateLimiter#attempt` (`@tknf/oven/security`) for Hono rate-limit middleware with fixed-length SHA-256 composite keys and quota metadata.
- Added `AtomicFixedWindowCounter` (`@tknf/oven/kv`) and implemented atomic fixed-window increments across `{SQLite,Pg,MySql}DatabaseKeyValueStore` and `InMemoryKeyValueStore`.
- Added `OAuthFlow` and `OAuthFlowError` (plus `OAuthClient#clientId` and `generateNonce`) under `@tknf/oven/auth` for session-bound OAuth 2.0 / OIDC login flows with PKCE, constant-time single-use `state` consumption, and `hono/jwt` `verifyWithJwks` ID token verification.
- Added SSE `Last-Event-ID` emission and reconnect replay support (`BroadcastMessage#id`, `Broadcaster#replay`, `BroadcastSseOptions#lastEventId`, and `{SQLite,Pg,MySql}DatabaseBroadcaster#replay` with `commitLagMs` gap coordination under `@tknf/oven/realtime`).
- Added `Csrf#rotate(c)` (`@tknf/oven/security`) to regenerate the session-bound CSRF secret on login or privilege changes.
- Added `WebhookVerifier` (`@tknf/oven/security`) for HMAC-SHA256 webhook signature verification, secret rotation, timestamp tolerance validation, bounded raw-body reads, and optional `KeyValueStore` replay protection.
- Added `IdempotencyKeys` (`@tknf/oven/security`) middleware backed by `KeyValueStore` for `Idempotency-Key` response replay, request body-hash mismatch detection (`422`), and in-flight conflict (`409`) handling.
- Added `RememberToken#forgetAll(identity)`, `RememberTokenOptions#fingerprint`, and `RememberTokenOptions#rotationGraceSeconds` (`@tknf/oven/auth`) for per-identity revocation and race-safe token rotation (**Breaking:** `rotationGraceSeconds` defaults to `10` seconds; pass `0` to restore immediate invalidation after rotation).
- Added optional `waitUntil` / `onDeliveryError` request options to `PasswordReset#request` and `PasswordlessLogin#request` (`@tknf/oven/auth`) for uniform-timing background delivery.
- Added transactional enqueue (`{SQLite,Pg,MySql}DatabaseJobQueue#with(tx)`), pending-job per-name deduplication (`EnqueueOptions#uniqueKey` backed by a composite `(name, unique_key)` unique index on `{sqlite,pg,mysql}JobsTable`, with worker release on permanent failure), and optional `StandardSchemaV1` payload validation (`Job#schema`, `validateJobPayload`, `JobPayloadValidationError`) (`@tknf/oven/jobs`). **Breaking:** Upgrade migration required: apps using `{sqlite,pg,mysql}JobsTable()` must generate and apply a database migration adding the nullable `unique_key` column and `(name, unique_key)` unique index before upgrading, because `DatabaseJobQueue#enqueue` and `DatabaseJobWorker` reference `table.uniqueKey` whenever the column exists on the schema.
- Added `storageResponse` and `DEFAULT_SAFE_INLINE_TYPES` (`@tknf/oven/storage`) for safe HTTP file delivery (`X-Content-Type-Options: nosniff`, sanitized `Content-Disposition`, active-content MIME downgrade, `ETag`/`Last-Modified` conditional responses, and `Range`/`If-Range`), along with optional `size`, `etag`, and `lastModifiedMs` metadata on `StorageObject`.
- Added credential-stamp revocation across `Guard` sessions and `RememberToken` (`GuardOptions#stamp`, `Guard#stampKey`, `Guard#login`, `RememberToken#issue(..., { stamp })`, `RememberToken#consume(..., { expectedStamp })`, plus `stamp`/`stampKey` on `actingAs`) (`@tknf/oven/auth`, `@tknf/oven/test`).

### Changed

- **Breaking (Security):** `validateUploadedFile` / `validateUploadedFiles` now exclude `"image/svg+xml"` from wildcard MIME patterns such as `"image/*"` by default; pass `"image/svg+xml"` explicitly in `allowedMimeTypes` to accept SVG uploads.
- **Breaking (Security):** Changed `CacheControl#use` (`@tknf/oven/cache`) to automatically downgrade `Cache-Control` (`public` / `s-maxage`) to `private` and suppress non-private `CDN-Cache-Control` when `Set-Cookie` is present on the response.

### Fixed

- `CloudflareEmailMailer` now passes attachment content to the Cloudflare `SendEmail` binding as raw `Uint8Array` bytes (Base64-decoding `encoding: "base64"` attachments and UTF-8 encoding text attachments) instead of Base64 strings, preventing double Base64 encoding when the binding composes MIME.
- `R2Storage#put` now passes known-length `ReadableStream` inputs (`Request`/`Response` bodies with `Content-Length`, `FixedLengthStream`) directly to `bucket.put` without buffering, chunks unknown-length streams in O(n) time instead of copying on every read, and reduces the unknown-length stream chunk and multipart threshold to 5 MiB while holding at most one full part in memory at a time.
- **Security:** `AdminPanel` now parses `POST /resources/<key>` bodies identically (`parseBody({ all: true })`) in both `requiredPermission` and `actions.create`, rejecting duplicate or non-string `action` values with `403`/`400` and re-checking `create`/`delete` permissions in the handlers so repeated `action` fields cannot bypass `resource.<key>.create` permission.
- **Security:** `AdminPanel#requiredPermission` now normalizes `HEAD` requests to `GET`, enforcing `view`/`create`/`update`/`delete` permissions on `HEAD` routes.
- **Security:** `AdminPanel` inline submission planning now caps `${key}-__total` at `1,000` rows and pre-indexes submitted row keys in one pass, preventing memory/CPU exhaustion from forged row counts.
- `AdminPanel`'s built-in `/login` rate-limit key hashes oversized usernames (`> 128` normalized or percent-encoded characters) with SHA-256 (`admin-login:sha256:<digest>`) so keys stay within KV, SQL, and filesystem store limits.
- `AdminPanel` list pagination and CSV export now append a primary-key descending tiebreaker whenever sorting by another display column via `?o=`.
- `GoogleCloudStorage#put` now sets `duplex: "half"` when sending a `ReadableStream` (required by Node `fetch`), and `GoogleCloudStorageConfig` adds optional `maxBytes` and `timeoutMs` controls.
- **Security:** `RestDatasource` now rejects `"."` and `".."` entity IDs in `retrieve`/`update`/`delete` so dot-segments cannot normalize to parent upstream paths.
- **Security:** `FileStorage` now rejects keys ending with `.oven-meta.json` (protecting metadata sidecars from overwrite), verifies symlinks via `realpath` on `get` including direct file symlinks, and safely validates parsed metadata JSON.
- **Security:** `UpstashRedisStore` now rejects `"."` and `".."` keys before issuing REST requests.
- Fixed `MySqlModel#upsert` re-`SELECT` failing when `ON DUPLICATE KEY UPDATE` updates an existing row via a non-primary-key UNIQUE constraint by falling back to declared Drizzle UNIQUE columns/constraints/indexes and adding optional `conflict.target` guidance.
- Changed `MySqlModel#createMany` to issue a single multi-row `INSERT` followed by chunked `retrieveMany` read-back in input order, matching SQLite/Postgres write atomicity.
- Widened unbounded MySQL default-table `text` (64 KiB) columns to `longtext` in `mysqlKeyValueTable`, `mysqlSessionsTable`, `mysqlBroadcastsTable`, `mysqlJobsTable` (`payload`, `lastError`), and `mysqlAuditsTable` (`changes`).
- Rotated existing session CSRF secrets automatically on `Guard#login`, `Guard` remember-token login, `Guard` stamp-revocation session clearing, and `AdminPanel` login / TOTP completion to prevent CSRF secret fixation via subdomain cookie tossing.
- Fixed concurrent `SessionStorage#commit` resurrection after `destroy()` across SQLite, PostgreSQL, MySQL, KV, and in-memory storages by updating existing sessions conditionally instead of blindly upserting.
- Fixed `{SQLite,Pg,MySql}DatabaseKeyValueStore#get` lazy expired-row cleanup to require `expires_at <= now`, preventing deletion of concurrently written fresh values.
- Fixed `Cache#get` to return `null` on corrupt JSON and fixed `Cache#remember` SWR to bound stale serving and physical TTL by a hard `staleUntil` deadline while failing soft when inline revalidation throws within the grace window.
- Fixed `{SQLite,Pg,MySql}DatabaseJobWorker#run` terminating on transient `runOnce()` errors by adding `DatabaseJobWorkerHooks.onWorkerError` and exponential error backoff capped at `maxErrorBackoffMs` (default `30_000`).
- Fixed `{SQLite,Pg,MySql}DatabaseJobWorker#runOnce` to increment `attempts` at claim time, abort poison rows that already reached `maxAttempts` after crashes without invoking `perform()`, and fence completion `DELETE` / failure `UPDATE` writes by `lockedAt` and `attempts`.
- Fixed `Schedule#run` double-firing on early timer wakeups or skipping minutes after slow `runDue` executions by tracking processed minute epochs.
- Fixed `{SQLite,Pg,MySql}DatabaseBroadcaster` polling lifecycle so in-flight queries from an unsubscribed generation cannot mutate cursor state, deliver messages after re-subscribing, or start duplicate poll timers.
- Fixed `PgDatabaseBroadcaster` and `MySqlDatabaseBroadcaster` missing concurrent transactions committed out of auto-increment `id` order by tracking skipped ID intervals for `DatabaseBroadcasterOptions.commitLagMs` (default `5000`, `0` to disable).
- Fixed `broadcastSse` unhandled stream write rejections, CR/LF/NUL `event`/`id` validation errors, `replay` failures, and unbounded buffering by writing sequentially through a bounded queue (`BroadcastSseOptions.maxQueueSize`, default `100`) and reporting validation, overflow, `replay`, or write errors to `BroadcastSseOptions.onError`.

## [3.1.0] - 2026-10-03

### Changed

- `oven generate` now writes plural file names for roles that hold several classes: `model` writes `models.ts`, `form` writes `forms.ts`, `policy` writes `policies.ts`, `view` writes `views.tsx`, and `job` writes `jobs.ts`, all directly in `src/domains/<domain>/`. `routes.ts`, `schema.ts`, and `admin.ts` are unchanged. The documented layout starts each role as one file and splits it into a directory of the same name as it grows (for example `views/list.tsx`). Existing application files are not affected.

## [3.0.0] - 2026-09-27

### Changed

- **Breaking:** `AdminPanel` and `MailPreviewHandler` now extend `Hono` directly instead of `RouteHandler`. Mounting them with `app.route()` is unchanged, and mounting them inside a method chain keeps the route types of the app's other routes.
- **Breaking:** `oven generate` now takes `<type> <domain> [name]` and writes into `src/domains/<domain>/`: `routes`, `schema`, `model`, `form`, `policy`, and `admin` become `<type>.ts`, `view` becomes `views/<name>.tsx`, and `job` becomes `jobs/<name>.ts`. The `admin-resource` type is renamed `admin`, the model template imports its table from the new `schema` template and passes that schema as the `Model`'s schema type argument (so a `db` created with `drizzle(..., { schema })` is accepted), and `--dialect` applies to both `schema` and `model`.
- The documented application layout now groups each feature in a domain directory (`src/domains/<domain>/`), keeps database tooling in `db/` (`db/config.ts`, `db/migrations/`, `db/seed.ts`) and runtime database code in `src/db/`, and mirrors `src/` under `test/`.

### Removed

- **Breaking:** Removed `RouteHandler` and `ResourceActions` from `@tknf/oven/routing`, including `resources()`. Write each route module as a plain Hono app built with one method chain and mount it with `app.route()`; apply layouts with `.use(jsxRenderer(layout))` and middleware with `.use()` at the start of the chain. Route types now reach Hono's `hc` client and `testClient`.
- **Breaking:** Removed the deprecated `SignedCookieAccessor` and `SignedCookieDefinition` from `@tknf/oven/support`. Call Hono's `getSignedCookie`/`setSignedCookie` directly.
- **Breaking:** Removed the `handler` and `seed` generator types. Write a seed script in `db/seed.ts` instead, for example with `drizzle-seed`.

### Fixed

- **Security:** `AdminPanel` inline child rows are now checked against the parent being edited. A submitted `__pk` that does not name an existing child of that parent (or any `__pk` on create) returns 404 with nothing written, so an operator allowed to edit one parent can no longer update or delete another parent's children through its form. Updated child rows also keep `foreignKey` set to the parent's id.

## [2.0.0] - 2026-09-08

### Added

- Add session-free request authentication to `Guard` via `authenticate(c)`, with mutually exclusive mode options, per-request subject resolution, and unchanged failure, exclusion, and cache-control behavior.

### Changed

- **Breaking:** `PasswordResetOptions.updatePassword` now receives the exact verified fingerprint as a third argument and must atomically update only while it matches, returning a boolean. `reset()` returns `null` when that conditional update loses a race. Replace old unconditional, void-returning callbacks with the conditional update described in the authentication guide before upgrading.

### Fixed

- Encode admin resource IDs consistently in edit form actions and validation responses, including IDs containing reserved URL characters.
- Reject and cancel oversized `S3Storage.put()` streams while reading when `maxBytes` is set, before signing or sending the body.
- Escape S3 multipart completion ETags as XML text and warn on failed best-effort aborts while preserving the original upload error.
- Continue expired-record pruning after individual target failures in every database dialect, then report the original failures in an `AggregateError`.

## [1.3.0] - 2026-09-05

### Added

- Added the optional `MultipartUploader` capability with backend-neutral upload references and part metadata, implemented by `R2Storage` and `InMemoryStorage` for client-driven create, upload-part, complete, and abort operations across requests. Completion returns `MultipartUploadResult` with the final stored object size in bytes.
- Added `RateLimiter.isLimited()` as a read-only probe for failure-only verification flows.

### Fixed

- Bound `Csrf` form-token extraction to 64 KiB by default with configurable `maxFormBodyBytes`; oversized or malformed forms return 403. Larger forms must send `X-CSRF-Token` or raise the cap, even when the token field comes first.

### Changed

- Simplified the Codex development workflow around Astra root ownership with only on-demand research, review, and bounded bulk-edit agents.

## [1.2.0] - 2026-07-11

### Added

- Added `TestBroadcaster` to `@tknf/oven/test`, joining `TestJobQueue`/`TestMailer`: records every publish (`published`, `publishedTo(channel)`, `clear()`) and genuinely delivers to `subscribe`d listeners.
- Added `{SQLite,Pg,MySql}PruneExpiredRecordsJob` for the DB-backed `KeyValueStore`/`SessionStorage` tables: batched garbage collection via `{ db, targets, batchSize?, maxBatches? }` (each target names its own table/pk/expiry columns).
- Added a `widget: "file"` `FieldDef` variant for file inputs, plus `validateUploadedFiles()` / `toUploadedFileFormErrors()` for batch validation of `multiple: true` upload fields.
- Added the `oven generate admin-resource <Name>` CLI generator, scaffolding an `AdminResource` subclass with its `Model`/table injected via the constructor; `--dialect` is now rejected with an explicit error for every generator type that doesn't accept it (previously silently ignored).
- Added a `rateLimiter` option to `AdminPanel`: throttles the built-in `POST /login` route (keyed `admin-login:${normalized username}`, so case/whitespace variants share one budget, `429` on exceed, counter reset on success); a one-time `SEC-302` warning is logged when login is wired without it.
- Added a `bodyLimitBytes` option to `AdminPanel`: rejects an oversized multipart request via `hono/body-limit` before CSRF verification or body parsing runs.
- Added a strict default Content-Security-Policy header to every `AdminPanel` response; override it with a custom policy string or disable it via the `contentSecurityPolicy` option.
- Added session invalidation on admin credential changes: with `accounts` injected, a `passwordStamp` on the session identity is re-verified on every request, so changing a password — or enabling, disabling, or re-enrolling TOTP — invalidates every other outstanding session.
- Added automatic reconnection to `DurableObjectBroadcaster` with exponential backoff (`reconnectInitialDelayMs`/`reconnectMaxDelayMs`) and `onDisconnect`/`onReconnect` hooks; set `reconnect: false` to restore the previous no-reconnect behavior.
- Added `OffsetPaginationView` / `OffsetPaginationViewProps` to `@tknf/oven/pagination` (and the package root): numbered-page pagination for bounded back-office screens, alongside the existing cursor-based `PaginationView`.
- Added opt-in per-account lockout to the admin accounts services: `sqliteAdminUserLockoutColumns()` / `pgAdminUserLockoutColumns()` / `mysqlAdminUserLockoutColumns()`, a `lockout: { maxAttempts, lockDurationSeconds }` service option, and `unlockUser(userId)`.
- Added `GcsUrlSigner` to `@tknf/oven/storage`: GCS V4 signed GET URLs (`GOOG4-RSA-SHA256`) from a service account's `client_email`/`private_key`.
- Added RFC 6238 TOTP two-factor authentication for admin operators: a Base32 codec (`@tknf/oven/support`), TOTP primitives (`@tknf/oven/auth`), and opt-in column factories plus `beginTotpEnrollment`/`confirmTotpEnrollment`/`verifyTotp`/`disableTotp` on the admin accounts services, wired into the built-in login flow as an automatic second step.
- Added `Model#deleteWhere(where)` to `SQLiteModel`/`PgModel`/`MySqlModel`: the bulk hard-delete counterpart to `updateWhere`, returning the number of rows removed.
- Added `PasswordlessLogin` to `@tknf/oven/auth`: a headless magic-link login flow (third sibling of `EmailVerification`/`PasswordReset`), single-use via a per-user rotating nonce that `login` consumes atomically (compare-and-swap), so a link cannot be replayed even under concurrent requests.
- Added a CSV export action to every `AdminPanel` resource list (`GET /resources/<key>/export.csv`), built on `@tknf/oven/view`'s `View` and `@tknf/oven/helpers`' `csvDocument`: it respects the current search/filter/sort, is gated by the same `resource.<key>.view` permission as the list, keeps formula-injection guarding on by default, and is capped at 10,000 rows.

### Changed

- `AdminResourceListViewProps` (exported from `@tknf/oven/admin`) gained a required `exportHref: string` field for the new CSV export link; a direct consumer of the exported `AdminResourceListView` must now supply it. `AdminCatalog` also gained new required keys for the CSV export and TOTP UI strings, which affects only a hand-rolled custom catalog.
- `AdminAccountsUserRow`'s structural contract now declares the `passwordHash: string` field all three dialect services already returned.
- `S3Storage#put` and `GoogleCloudStorage#put` now switch to multipart/resumable upload protocols automatically for known-size bodies above 100 MiB; behavior for smaller bodies and streams is unchanged.
- `failedAttempts`/`lockedUntil` (admin account lockout) and `totpSecret`/`totpEnabledAt`/`totpLastUsedStep` (admin TOTP) are now reserved column names on the admin users table.

### Deprecated

- `SignedCookieAccessor` / `SignedCookieDefinition` are now `@deprecated`, with removal planned for the next major. Use `CookieAccessor` combined with explicit signing, or call Hono's `getSignedCookie`/`setSignedCookie` directly.

## [1.1.0] - 2026-07-10

### Added

- Added an `except` option to `Guard` — an exact-match list of request paths that pass through the guard entirely, so opening a public path (e.g. a login page) inside a protected range no longer depends solely on registration order.
- Added a `keyPrefix` option to `KeyValueSessionStorage` (default `"oven_session:"`, unchanged) to namespace multiple session purposes on a shared store, or to match an existing key scheme when migrating.
- Added `CloudflareEmailMailer` to `@tknf/oven/cloudflare`: a `Mailer` for the Workers Email Sending binding (`send_email`), using the binding's structured builder API; attachment content is base64-encoded automatically.
- Added `DurableObjectBroadcaster` and `BroadcasterDurableObject` to `@tknf/oven/cloudflare`: a Durable Objects-backed multi-instance `Broadcaster` (one Durable Object per channel, WebSocket Hibernation on the server side; at-most-once delivery, no reconnection).
- Added `Session.isDestroyed` / `Session.markDestroyed()` (set by every `SessionStorage#destroy`) as part of the destroy-wins fix below.
- Documented a tenant-scoped model recipe for multi-tenant apps (`docs/models.md`), and the `layout()`/`middleware()` leak when mounting a `RouteHandler` at the app root (`docs/routing.md`).

### Fixed

- Destroying a session now always wins over the automatic dirty commit: `SessionAccessor` skips committing a destroyed session, so a `flash` in the same request as a logout no longer revives the session (and its cookie) after the `Max-Age=0` destroy cookie has gone out.

## [1.0.0] - 2026-07-10

First published release on npm.

### Changed

- Renamed the public test-harness subpath export from `@tknf/oven/test-support` to `@tknf/oven/test`, and unified the internal folder to `src/test/`.

### Security

- Added a CSRF verification hook to `AdminPanel`, moving write routes toward a secure-by-default posture.
- Added an `authorize` hook to `BroadcastWebSocket` to prevent Cross-Site WebSocket Hijacking.
- Rejected `..` segments in S3-family Storage `key`s (path traversal prevention).
- Fixed `MySqlModel#delete` to verify whether the delete actually occurred.
- Added runtime warnings for an unset cookie `secure` attribute and low-entropy `secrets`.

### Fixed

- Fixed the job worker claim to write the actual claim time into `lockedAt` (prevents double execution caused by a shortened visibility window).
- Fixed `ScopedValueAccessor` (`scope: "app"`) so it no longer permanently caches a failed initialization.

### Added

- Added index declarations to the bundled table factories (jobs / broadcasts / kv / session / audit).
- Added timeout configuration to external `fetch` calls (OAuth / Mailer / S3 Storage / Upstash).
- Added CI (GitHub Actions) running format / lint / typecheck / test.

## [0.1.0] - Unreleased

- Initial release (not yet published to npm).
