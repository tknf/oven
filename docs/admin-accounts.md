# Admin accounts

## What / Why

`@tknf/oven/admin` ships operator accounts for the admin panel: a users
table you add to your own Drizzle schema (via a per-dialect schema
factory and column contract) plus a service class —
`SQLiteAdminAccounts`, `PgAdminAccounts`, and `MySqlAdminAccounts` —
each parallel-implementing the same contract (method vocabulary, column
contract, and algorithm) for its dialect, with no shared abstract base
(the same reasoning as `SQLiteModel`/`PgModel`/`MySqlModel` in
[Models](./models.md)). The service handles password hashing and
verification (PBKDF2-HMAC-SHA256 — the same `hashPassword`/
`verifyPassword` as `@tknf/oven/auth`), authentication with an
account-enumeration defense, `isActive`/`isSuperuser` flags, and a
stored permission set (a JSON string array in a TEXT column) with a
small permission-string vocabulary (`resourcePermission` and friends).
Everything here is imported from `@tknf/oven/admin`.

These are **admin-panel operator accounts, not your app's end-user
accounts**. The people who log into `/admin` are a handful of staff
operators; your application's own users keep their own table and
authenticate through the `@tknf/oven/auth` primitives (`Guard`,
`hashPassword`/`verifyPassword`, tokens) as described in
[Authentication](./auth.md).

The services only store permissions: granting is `setUserPermissions` and
reading is `userPermissions`. Pass the services to `AdminPanel`'s `accounts`
option to have the panel enforce them (see
[Let the panel enforce permissions](#let-the-panel-enforce-permissions));
otherwise check them yourself in `authorize` (see
[Grant and check permissions](#grant-and-check-permissions)). A parallel
trio of group services — `SQLiteAdminGroups`, `PgAdminGroups`, and
`MySqlAdminGroups` — adds named permission groups over two more tables;
see [Group your operators](#group-your-operators).

## Minimal example

Add the table to your app's Drizzle schema. The factory only returns a
schema definition — generate and apply the actual migration with your
app's own drizzle-kit setup (oven never generates migrations for you):

```ts check
// src/domains/admin/schema.ts (re-exported from src/db/schema.ts)
import { sqliteAdminUsersTable } from "@tknf/oven/admin";

export const adminUsers = sqliteAdminUsersTable(); // default table name: "admin_users"
```

Construct the service from your Drizzle `db` and the table:

```ts
// src/lib/admin_accounts.ts
import { SQLiteAdminAccounts } from "@tknf/oven/admin";
import { adminUsers } from "../db/schema.js";
import { db } from "../db/client.js"; // a Drizzle db built once for the process

export const accounts = new SQLiteAdminAccounts(db, adminUsers);
```

Bootstrap the first superuser from a seed script that runs on startup (or as
a one-off migration step) and reads credentials from environment variables —
never hardcode credentials. Gate it on `countActiveSuperusers()` rather than a
specific username, so the seed is idempotent (safe to run on every boot) and
keeps working even after that first account is renamed or replaced:

```ts
// db/seed.ts
import { accounts } from "../src/lib/admin_accounts.js";

const username = process.env.OVEN_ADMIN_USERNAME;
const password = process.env.OVEN_ADMIN_PASSWORD;
if (!username || !password) {
  throw new Error("Set OVEN_ADMIN_USERNAME and OVEN_ADMIN_PASSWORD");
}
if ((await accounts.countActiveSuperusers()) === 0) {
  await accounts.createUser({ username, password, isSuperuser: true });
}
```

That covers only the very first operator. Once the panel is reachable, create
every operator after that (and any group) from the panel's own UI instead of
scripting more seeds — see
[Manage operators from the panel](#manage-operators-from-the-panel).

Then back the panel's built-in login screens
([Admin panel](./admin.md#wiring-built-in-loginlogout)) with
`accounts.authenticate`:

```ts
new AdminPanel<AppEnv>({
  authorize: () => true, // every logged-in operator is allowed; see "Grant and check permissions"
  session: sessionAccessor.use,
  csrf,
  auth: {
    authenticate: async (_c, credentials) => {
      const user = await accounts.authenticate(credentials);
      return user ? { id: user.id, label: user.label ?? user.username } : null;
    },
  },
});
```

`authenticate` returns the user row on success and `null` on any
failure (unknown username, wrong password, inactive account, oversized
input) — exactly the shape the panel's `auth.authenticate` callback
wants to map into an `AdminIdentity`.

## Common tasks

### Extend the users table with your own columns

Spread `sqliteAdminUserColumns()` into your own `sqliteTable` and keep
the UNIQUE index on `username` — uniqueness (and `createUser`'s
duplicate handling) depends on it:

```ts
import { sqliteTable, text, uniqueIndex } from "drizzle-orm/sqlite-core";
import { SQLiteAdminAccounts, sqliteAdminUserColumns } from "@tknf/oven/admin";

export const adminOperators = sqliteTable(
  "admin_operators",
  {
    ...sqliteAdminUserColumns(),
    email: text("email").notNull(),
  },
  (t) => [uniqueIndex("admin_operators_username_idx").on(t.username)],
);

export const accounts = new SQLiteAdminAccounts(db, adminOperators);
```

The service is generic over the concrete table, so extra NOT NULL
columns become required on `createUser` (and optional on `updateUser`)
and show up typed on returned rows:

```ts
await accounts.createUser({ username: "ops", password, email: "ops@example.com" });
```

Reserved columns (`passwordHash`, `permissions`, `id`, timestamps, ...)
are excluded from the extra-column input and stripped at runtime, so
they can never be smuggled through the extension mechanism.

### Grant and check permissions

This recipe checks permissions by hand inside your own `authorize`
callback — useful when you don't hand enforcement to `AdminPanel` via the
`accounts` option (see
[Let the panel enforce permissions](#let-the-panel-enforce-permissions)
below), or when you check permissions somewhere other than the panel
entirely.

A permission is a plain string. Resource permissions follow
`resource.<resourceKey>.<action>` with the four actions
`view`/`create`/`update`/`delete` (`ADMIN_PERMISSION_ACTIONS`), built by
`resourcePermission(resourceKey, action)` — or all four at once with
`resourcePermissions(resourceKey)`. A small built-in set covers the
non-resource screens: `jobs.view`, `jobs.manage`, `settings.view`,
`settings.manage`, `audit.view`. Strings are compared by literal set
membership only, never parsed at check time:

```ts
import { resourcePermission, resourcePermissions } from "@tknf/oven/admin";

await accounts.setUserPermissions(user.id, [
  ...resourcePermissions("books"), // resource.books.view/create/update/delete
  "audit.view",
]);
const granted = await accounts.userPermissions(user.id); // string[]
```

`setUserPermissions` replaces the whole set in a single UPDATE. Without the
`accounts` option, the panel does not enforce these permissions — check them
in your own `authorize` callback. Store the operator id under your own session
key during `authenticate` (the session survives the login-time id
reissue) and read it back in `authorize`:

```ts
new AdminPanel<AppEnv>({
  auth: {
    authenticate: async (c, credentials) => {
      const user = await accounts.authenticate(credentials);
      if (!user) return null;
      sessionAccessor.use(c).set("adminUserId", user.id);
      return { id: user.id, label: user.label ?? user.username };
    },
  },
  authorize: async (c) => {
    const userId = sessionAccessor.use(c).get("adminUserId");
    if (typeof userId !== "string") return false;
    const user = await accounts.retrieve(userId);
    if (!user || !user.isActive) return false;
    if (user.isSuperuser) return true; // the superuser bypass is your code, not the vocabulary's
    const granted = await accounts.userPermissions(userId);
    return granted.includes(resourcePermission("books", "view"));
  },
  session: sessionAccessor.use,
  csrf,
});
```

### Group your operators

`SQLiteAdminGroups` (and `PgAdminGroups`/`MySqlAdminGroups`) adds named
permission groups over two more tables from per-dialect factories — a
groups table and a membership table, both required by the constructor:

```ts
import {
  SQLiteAdminGroups,
  sqliteAdminGroupsTable,
  sqliteAdminUserGroupsTable,
} from "@tknf/oven/admin";

// src/domains/admin/schema.ts
export const adminGroups = sqliteAdminGroupsTable(); // default table name: "admin_groups"
export const adminUserGroups = sqliteAdminUserGroupsTable(); // default table name: "admin_user_groups"

// src/lib/admin_groups.ts
export const groups = new SQLiteAdminGroups(db, {
  groups: adminGroups,
  userGroups: adminUserGroups,
});
```

Create a group with a permission set, then assign it. `setUserGroups`
*replaces* the user's memberships (an empty array removes them all):

```ts
const editors = await groups.createGroup({
  name: "Editors",
  permissions: resourcePermissions("books"),
});
await groups.setUserGroups(user.id, [editors.id]);
```

`permissionsForUser` resolves the union of every group's permission set
for one user. Without the `accounts` option, nothing is enforced for you —
union it with the user's own set inside your `authorize` callback (the
superuser bypass stays your code too, as in
[Grant and check permissions](#grant-and-check-permissions)):

```ts
authorize: async (c) => {
  const userId = sessionAccessor.use(c).get("adminUserId");
  if (typeof userId !== "string") return false;
  const user = await accounts.retrieve(userId);
  if (!user || !user.isActive) return false;
  if (user.isSuperuser) return true;
  const granted = new Set([
    ...(await accounts.userPermissions(userId)),
    ...(await groups.permissionsForUser(userId)),
  ]);
  return granted.has(resourcePermission("books", "view"));
},
```

Group management mirrors the accounts service: `retrieve`/`findByName`/
`listGroups` read (names are matched after trimming),
`updateGroup(id, { name })` renames, `setGroupPermissions`/
`groupPermissions` replace and read one group's set, `groupMembers`
lists a group's member user ids, and `deleteGroup` removes the group
along with its membership rows.

### Let the panel enforce permissions

Rather than checking `userPermissions`/`permissionsForUser` by hand inside
`authorize` ([Grant and check permissions](#grant-and-check-permissions)),
pass the services straight to `AdminPanel`'s `accounts` option and let the
panel derive the login screens and enforce permissions itself:

```ts
new AdminPanel<AppEnv>({
  session: sessionAccessor.use,
  csrf,
  accounts: { users: accounts, groups }, // `groups` is optional
  resources: [new PublisherResource(publisherModel)],
  jobs: { console: jobsConsole },
  settings: { featureFlags: { flags: featureFlags, names: ["beta"] } },
  audit: { log: auditLog },
});
```

No `authorize` and no `auth` needed: the built-in login/logout screens are
derived from `accounts.users.authenticate`, and every route resolves to a
required permission checked against the union of the operator's own
`userPermissions` and (when `groups` is injected) every group's
`permissionsForUser`. The operator row is re-read on **every request** (not
cached in the session), so `updateUser(id, { isActive: false })` or
`deleteUser(id)` revokes access on the very next request. A superuser
(`isSuperuser: true`) bypasses every check.

The route-to-permission mapping:

| Route | Permission required |
| --- | --- |
| `GET /` (dashboard) | none — any active operator |
| `GET /resources/:key`, `GET /resources/:key/:id`, `GET /resources/:key/export.csv` | `resource.<key>.view` |
| `GET /resources/:key/new` | `resource.<key>.create` |
| `GET /resources/:key/:id/edit`, `POST /resources/:key/:id` | `resource.<key>.update` |
| `GET`/`POST /resources/:key/:id/delete` | `resource.<key>.delete` |
| `POST /resources/:key` | `resource.<key>.create`; with an `action` field, `.delete` when it is `"delete"` (the list screen's bulk-delete form), otherwise none (a no-op redirect) |
| `GET /jobs` | `jobs.view` |
| `POST /jobs/:id/retry`, `POST /jobs/:id/delete` | `jobs.manage` |
| `GET /settings` | `settings.view` |
| `POST /settings/flags/:name`, `POST /settings/maintenance` | `settings.manage` |
| `GET /audit` | `audit.view` |
| `/accounts/*` | superuser only — no granted permission string reaches it |

The nav links and the dashboard's resource list are filtered to match:
a non-superuser only sees the sections and resources their granted set
actually lets them open (so a link never leads to a 403), and the
Accounts nav link only ever renders for a superuser.

A permission check that fails responds with `denyStatus` (default `403`).
Passing an explicit `authorize` alongside `accounts` still runs it, in
addition to this gate (both must allow); passing `auth` alongside
`accounts` overrides the derived login (an escape hatch for e.g. a custom
rate-limit budget), but its `authenticate` must then
resolve to an identity whose `id` is one of `accounts.users`'s own user
ids, since re-validation on every request looks the row up by that id.
`session` and `csrf` are both required once `accounts` is injected — the
constructor throws otherwise. See
[Handing enforcement to the panel](./admin.md#handing-enforcement-to-the-panel-accounts)
for the full option reference.

### Manage operators from the panel

Once `accounts.users` is wired in as above, a superuser-only screen at
`/accounts/users` (and `/accounts/groups` too, once `accounts.groups` is
also injected) lets an operator create, edit, and delete other operators
without you writing any of this by hand. Reach for
[Manage users programmatically](#manage-users-programmatically) instead
when you need to script account changes (seeding, a migration, an
internal tool) outside the panel's own UI.

The screen covers:

- **Users** (`/accounts/users`): a searchable (`?q=`), paginated (`?p=`)
  list; a create form (username, password, label, active, superuser,
  permissions, and — when `accounts.groups` is injected — group
  membership); an edit form for the same fields (password changes through
  a separate form); and a delete confirmation.
- **Groups** (`/accounts/groups`, requires `accounts.groups`): list,
  create, edit, and delete for the groups themselves (name and permission
  set) — distinct from the group-membership checkboxes on the user form.
- **The permission checkboxes only ever offer a known set**:
  `ADMIN_BUILTIN_PERMISSIONS` (the five built-ins, exported from
  `@tknf/oven/admin`) plus `resource.<key>.<action>` for every wired
  resource. Saving a form writes checked-known permissions **union**
  whatever unrecognized permission strings the row already had — a
  permission granted some other way (an older app version, a script) is
  preserved rather than silently dropped just because this screen doesn't
  recognize it.
- **The last active superuser is protected.** Deactivating, demoting, or
  deleting the last remaining active superuser (`isSuperuser && isActive`)
  is refused with an error, so the panel can never lock every operator out
  of itself. The panel gets this by always passing
  `{ protectLastActiveSuperuser: true }` to `updateUser`/`deleteUser` — see
  [Manage users programmatically](#manage-users-programmatically) for how
  to get the same protection outside the panel.
- **Every write is audited** (once `audit` is also injected):
  `accounts.user.create`/`.update`/`.delete`/`.setPassword` and
  `accounts.group.create`/`.update`/`.delete`. The password itself is
  never recorded — `setPassword`'s audit entry carries no `changes`
  payload at all.

### Manage users programmatically

```ts
await accounts.updateUser(user.id, { label: "Night shift" }); // profile fields only
await accounts.setPassword(user.id, newPassword); // re-validates length, then hashes
await accounts.updateUser(user.id, { isActive: false }); // deactivate: blocks the next login
const rows = await accounts.listUsers({ query: "ops", limit: 20, offset: 0 });
const total = await accounts.count("ops");
```

`updateUser` accepts profile fields only (`username`, `label`,
`isActive`, `isSuperuser`, plus your extra columns) — `passwordHash`,
`permissions`, `id`, and timestamps can never pass through it; the
dedicated methods own those. `listUsers`/`count` match `query` against
`username` OR `label` with a wildcard-escaped `LIKE`. `deleteUser(id)`
removes a row, and `countActiveSuperusers()` tells you how many active
superusers currently exist.

Pass `{ protectLastActiveSuperuser: true }` as the last argument to
`updateUser`/`deleteUser` to get the same protection the panel itself
uses: a patch or delete that would deactivate, demote, or remove the
only remaining active superuser is rejected with `LastActiveSuperuserError`
(exported from `@tknf/oven/admin`) instead of applied. This is enforced
as a single conditional write in the dialect service, not a separate
read-then-write check, so it holds up even under concurrent requests.

```ts
import { LastActiveSuperuserError } from "@tknf/oven/admin";

try {
  await accounts.updateUser(user.id, { isActive: false }, { protectLastActiveSuperuser: true });
} catch (err) {
  if (err instanceof LastActiveSuperuserError) {
    // refused: this would have left zero active superusers
  }
}
```

Omit the options argument (or pass `protectLastActiveSuperuser: false`)
to get the unguarded behavior — the call always applies.

### Use Postgres or MySQL

Same vocabulary, per-dialect classes and factories:

```ts
import { PgAdminAccounts, pgAdminUsersTable } from "@tknf/oven/admin";

export const adminUsers = pgAdminUsersTable();
export const accounts = new PgAdminAccounts(db, adminUsers);
```

```ts
import { MySqlAdminAccounts, mysqlAdminUsersTable } from "@tknf/oven/admin";

export const adminUsers = mysqlAdminUsersTable();
export const accounts = new MySqlAdminAccounts(db, adminUsers);
```

MySQL specifics you will see in the generated migration: `id` and
`username` are `varchar(255)`, and `permissions` has no DEFAULT clause. The
service always writes `permissions` explicitly, so supply it yourself only
if you insert rows outside the service.

### Lock accounts after repeated failures

Opt-in per-account lockout, complementary to
[rate-limiting the built-in login](#gotchas--security-notes) below: rate
limiting bounds attempts per IP/key, this bounds attempts against one
account regardless of where they come from. Spread
`sqliteAdminUserLockoutColumns()` alongside `sqliteAdminUserColumns()` into
the users table and keep the UNIQUE index on `username` as usual:

```ts
import { sqliteTable, uniqueIndex } from "drizzle-orm/sqlite-core";
import {
  SQLiteAdminAccounts,
  sqliteAdminUserColumns,
  sqliteAdminUserLockoutColumns,
} from "@tknf/oven/admin";

export const adminUsers = sqliteTable(
  "admin_users",
  { ...sqliteAdminUserColumns(), ...sqliteAdminUserLockoutColumns() },
  (t) => [uniqueIndex("admin_users_username_idx").on(t.username)],
);

export const accounts = new SQLiteAdminAccounts(db, adminUsers, {
  lockout: { maxAttempts: 5, lockDurationSeconds: 900 },
});
```

`maxAttempts` and `lockDurationSeconds` (in seconds) must each be at least
1 — the constructor throws otherwise, and it also throws if `lockout` is
set on a table that doesn't have both lockout columns. Once configured,
`authenticate` counts consecutive failed attempts per account and locks it
for `lockDurationSeconds` once the count reaches `maxAttempts`; while
locked, `authenticate` returns the same `null` a wrong password gets — see
[the enumeration-safety gotcha](#gotchas--security-notes) below. A
successful login resets the counter. An expired lock stops blocking but does
not reset `failedAttempts`, so the next wrong password locks the account again
for `lockDurationSeconds`; only a successful login or `unlockUser` resets it.
To unlock an account before it expires (e.g. from a superuser
tool), call `unlockUser`:

```ts
await accounts.unlockUser(user.id); // failedAttempts = 0, lockedUntil = null
```

`unlockUser` only requires the table to have the lockout columns — it
works even when `lockout` itself wasn't passed to the constructor.
`pgAdminUserLockoutColumns`/`mysqlAdminUserLockoutColumns` and
`PgAdminAccounts`/`MySqlAdminAccounts` follow the same shape (see
[Use Postgres or MySQL](#use-postgres-or-mysql) above). As with every table
in this guide, migrations are your app's own responsibility — generate them
with your drizzle-kit setup after adding the columns.

### Add TOTP two-factor authentication

Opt-in RFC 6238 TOTP (the codes a phone authenticator app generates), built
on the standalone primitives in [Authentication](./auth.md#common-tasks)
(`generateTotpSecret`/`buildOtpauthUrl`/`verifyTotpCode`). Spread
`sqliteAdminUserTotpColumns()` alongside `sqliteAdminUserColumns()` into the
users table — there is no constructor option (unlike `lockout`); the columns
alone are enough:

```ts
import { sqliteTable, uniqueIndex } from "drizzle-orm/sqlite-core";
import {
  SQLiteAdminAccounts,
  sqliteAdminUserColumns,
  sqliteAdminUserTotpColumns,
} from "@tknf/oven/admin";

export const adminUsers = sqliteTable(
  "admin_users",
  { ...sqliteAdminUserColumns(), ...sqliteAdminUserTotpColumns() },
  (t) => [uniqueIndex("admin_users_username_idx").on(t.username)],
);

export const accounts = new SQLiteAdminAccounts(db, adminUsers);
```

**Enrollment** is a two-step confirm flow, same shape as email verification:
`beginTotpEnrollment` generates a secret and returns it with a scannable
`otpauthUrl` (render it as a QR code app-side — bring your own library, or
show the secret for manual entry); the operator scans it, then submits a
code from their app to `confirmTotpEnrollment`, which only then flips TOTP on:

```ts
const enrollment = await accounts.beginTotpEnrollment(user.id, {
  issuer: "My App",
  accountName: user.username, // optional — defaults to the user's username
});
// enrollment: { secret, otpauthUrl } | undefined (undefined only if user.id doesn't exist)
// Render `enrollment.otpauthUrl` as a QR code, or show `enrollment.secret` for manual entry.

const confirmed = await accounts.confirmTotpEnrollment(user.id, submittedCode);
// true once the first code verifies; false for a wrong code or a missing pending secret.
```

Calling `beginTotpEnrollment` again before confirming simply replaces the
pending secret (e.g. the operator's QR scan failed and they want a fresh
code) — `totpEnabledAt` stays `null` until `confirmTotpEnrollment` succeeds.
Calling it on an already-enrolled account also clears `totpEnabledAt` immediately.
Before building enrollment or recovery screens, read the secret-storage and
re-enrollment warnings in [Gotchas / Security notes](#gotchas--security-notes).

**The built-in login gets a second step automatically once TOTP is
enrolled** — no extra `AdminPanel` option. It activates per-operator by
shape: `accounts.users` exposing `verifyTotp` AND the authenticated row's
`totpEnabledAt` being non-null. A non-enrolled operator logs in with the password
alone (one step); an enrolled operator's password success redirects to
`/login/totp` instead of setting the session identity, and only a correct
code there completes login. See
[Admin panel](./admin.md#wiring-built-in-loginlogout) for the login routes;
there is nothing to wire beyond passing `accounts` as usual
(see [Let the panel enforce permissions](#let-the-panel-enforce-permissions)).

**Disable TOTP** (e.g. from a superuser tool, or the operator's own account
settings) clears all three columns back to `null`:

```ts
await accounts.disableTotp(user.id);
```

`pgAdminUserTotpColumns`/`mysqlAdminUserTotpColumns` and
`PgAdminAccounts`/`MySqlAdminAccounts` follow the same shape (see
[Use Postgres or MySQL](#use-postgres-or-mysql) above).

## Gotchas / Security notes

- **Migrations are your app's responsibility.** The `*AdminUsersTable`
  factories only return a schema definition — generate the actual
  migration with your app's own drizzle-kit setup (oven never generates
  migrations for you).
- **Usernames are normalized (trimmed + lowercased) at the service
  boundary** in `createUser`/`findByUsername`/`authenticate`/
  `updateUser`. Default MySQL collations compare strings
  case-insensitively while SQLite and Postgres do not; without
  normalization the same pair of usernames could collide on one dialect
  and coexist on another. Normalizing before every write and lookup
  makes uniqueness and login behave identically across dialects.
- **Password length is bounded on both sides.** The minimum is 8
  (configurable via `minPasswordLength`); the maximum is a fixed 1024.
  `createUser`/`setPassword` throw outside the range, and
  `authenticate` rejects an oversized password up front — before any
  user lookup or hashing — so unauthenticated input cannot burn PBKDF2
  preprocessing CPU.
- **`authenticate` is enumeration-safe.** When no user matches, it
  still runs `verifyPassword` against a dummy hash generated with the
  instance's `iterations`, so PBKDF2 does the same work for an unknown
  username as for a stored hash; when the user exists, the hash is verified
  *before* the `isActive` check (and, with `lockout` configured, before
  the lock check too), so an inactive or locked account costs the same
  as an active, unlocked one. Every failure returns the same `null` —
  including a locked account given the *correct* password, which is the
  whole point: nothing distinguishes "wrong password" from "locked out"
  from "no such user".
- **`iterations` is forwarded to `hashPassword`.** See
  [Authentication](./auth.md#gotchas--security-notes) for runtime limits; a
  hash the runtime cannot verify makes `verifyPassword` return `false`, so
  every login fails. After a successful `authenticate`, a hash stored with
  other settings is re-hashed with the current `iterations` (`needsRehash`),
  so changing the option migrates accounts as operators sign in.
- **Never register the admin users table as a regular `AdminResource`.**
  The list/show/form screens render the columns you give them —
  including `passwordHash` — and form-based writes would bypass the
  service's normalization and validation.
- **Rate-limit the built-in login.** The service bounds cost per attempt
  but, without `lockout`, does not count attempts — pass `rateLimiter` (a `RateLimiter` from
  `@tknf/oven/security`) straight to `AdminPanel` instead of wrapping
  `authenticate` by hand. It is applied to `POST /login` **before**
  `auth.authenticate` runs, keyed by the submitted username normalized the
  same way the accounts services look it up (trim + lowercase, see
  [the username-normalization gotcha](#gotchas--security-notes) above) — so
  `Admin`/`ADMIN`/` admin ` share one budget rather than each getting their
  own — as `` `admin-login:${normalizedUsername}` `` (or
  `` `admin-login:sha256:<digest>` `` when oversized or percent-encoded above 128
  characters, keeping keys bounded for KV/SQL/filesystem stores), so a request
  over the limit never reaches the credential check at all:

  ```ts
  import { RateLimiter } from "@tknf/oven/security";

  new AdminPanel<AppEnv>({
    // ...
    auth: {
      authenticate: async (_c, credentials) => {
        const user = await accounts.authenticate(credentials);
        return user ? { id: user.id, label: user.label ?? user.username } : null;
      },
    },
    rateLimiter: new RateLimiter(kvStore),
  });
  ```

  This allows 5 attempts per username per 5 minutes. A rejected attempt
  re-renders the login screen with a generic "too many attempts" message
  and `429` (rather than the `401` an invalid credential gets), and a
  successful login resets the counter, so an operator who mistypes their
  password once and then logs in correctly is not penalized on their next
  attempt. Omitting `rateLimiter` while login is wired (`auth`/`accounts`)
  logs a one-time `console.warn` at construction — the panel still starts,
  but `/login` is unprotected against brute-forcing until you wire it.

  If you need a different limit/window, fold rate limiting into
  `auth.authenticate` by hand instead:

  ```ts
  const limiter = new RateLimiter(kvStore);

  authenticate: async (_c, credentials) => {
    // Must match the normalization `accounts.authenticate` applies before its
    // own lookup, or case/whitespace variants of one username would each get
    // an independent budget instead of sharing one.
    const rateLimitKey = `admin-login:${credentials.username.trim().toLowerCase()}`;
    if (!(await limiter.consume(rateLimitKey, 5, 300))) return null;
    const user = await accounts.authenticate(credentials);
    return user ? { id: user.id, label: user.label ?? user.username } : null;
  },
  ```

  `consume(key, limit, windowSeconds)` increments the counter and
  returns `true` while under `limit`; once at the limit it returns
  `false` without counting, and here that maps to the same `null` as a
  failed login (a plain `401`, not the built-in gate's dedicated `429`).
- **Account lockout (see [Lock accounts after repeated
  failures](#lock-accounts-after-repeated-failures) above) is opt-in and a
  deliberate availability trade-off.** Once `lockout` is configured, anyone
  who knows a valid username can lock that account by submitting
  `maxAttempts` wrong passwords for it — trading availability for
  brute-force resistance. This is exactly why it stays opt-in and why
  rate-limiting the login form (above) complements it rather than replaces
  it. The built-in limiter is keyed by normalized username, not source IP;
  it slows attempts but cannot prevent a targeted denial of service against a
  known account. Add an application-level source-IP gate if appropriate, and
  keep a trusted recovery path available.
  Enumeration safety holds throughout: a locked account returns the exact
  same `null` (and the same login error) as a wrong password or an unknown
  username. A lock ends when `lockDurationSeconds` elapses, or when a
  superuser (or your own tooling) calls `unlockUser`. An expired lock does not
  reset `failedAttempts`, so one more wrong password locks the account again.
- **`totpSecret` (`totp_secret`) is stored as plaintext Base32.** A DB read
  exposes every enrolled operator's seed and allows valid codes to be generated.
  Use application-layer column encryption when protecting seeds from a DB-only
  compromise; keep encryption keys separate from the database. There is no
  built-in encryption/decryption hook: the services write the secret during
  enrollment and read it directly during confirmation and verification. Encrypting
  only the returned secret does not protect the value already stored, and writing
  ciphertext into the column breaks verification. An application-owned integration
  must encrypt every secret write and decrypt every secret read before TOTP use.
- **Re-enrollment disables the existing second factor immediately.**
  `beginTotpEnrollment` replaces the secret and clears `totpEnabledAt`, including
  for already-enrolled accounts. Until `confirmTotpEnrollment` succeeds, login
  requires only the password; abandoning the flow leaves TOTP disabled. Gate a
  custom re-enrollment UI behind fresh password verification and the existing
  second factor, or a trusted recovery procedure when that factor is unavailable.
  Authorize the target account and verify CSRF before calling the method. Session
  invalidation does not restore the previous TOTP requirement.
- **`verifyTotp`'s replay guard accepts at most one code per RFC 6238 time
  step, per user — not one code per login.** `verifyTotp` accepts a code only
  when its step is strictly greater than `totpLastUsedStep`, and advances it
  in a single atomic conditional UPDATE (`... WHERE totp_enabled_at IS NOT
  NULL AND (totp_last_used_step IS NULL OR totp_last_used_step < :step)`), so
  a code cannot be replayed even under concurrent requests.
  `confirmTotpEnrollment` sets `totpLastUsedStep` unconditionally, so its code
  cannot later be replayed through `verifyTotp`.
- **The drift window (`verifyTotpCode`'s `driftSteps`, default 1) is a
  clock-skew tolerance, not a security boundary** — see
  [Authentication](./auth.md#gotchas--security-notes) for the trade-off of
  widening it. The admin accounts services always use the default; to change
  it, call `verifyTotpCode` from `@tknf/oven/auth` yourself instead of
  `verifyTotp`.
- **Pair TOTP with [rate-limiting the built-in login](#gotchas--security-notes)
  above, the same way as account lockout.** `rateLimiter`, when wired,
  protects the TOTP step too: `POST /login/totp` is checked against the same
  budget and window (`` `admin-totp:${pendingUserId}` ``, distinct from the
  password step's `` `admin-login:${normalizedUsername}` `` key so the two
  steps don't share a counter) before `verifyTotp` runs, and a successful
  code resets it.
  Without a rate limiter, `verifyTotp`'s replay guard still stops any single
  code from being reused, but nothing stops an attacker from submitting many
  DIFFERENT guesses in a row.
- **With `accounts` injected, deactivation, a password change, and
  enrolling/re-enrolling/disabling TOTP all end every outstanding session
  on its very next request** — no extra wiring needed. Deactivation works
  through the per-request re-validation described in
  [Let the panel enforce permissions](#let-the-panel-enforce-permissions):
  `isActive: false` fails the row re-read on the very next request. The
  other two work through a `passwordStamp`: at login, `AdminPanel` derives
  a short fingerprint of the row's `passwordHash` **and** its
  `totpEnabledAt` (when the table has TOTP columns) and stores it alongside
  the identity in the session; every later request re-derives the
  fingerprint from the row's *current* values and rejects the session on a
  mismatch. Because `setPassword` always produces a different hash (PBKDF2
  with a fresh random salt), and `confirmTotpEnrollment`/`disableTotp`
  always change `totpEnabledAt`, any password change — through
  [the panel's own accounts screen](#manage-operators-from-the-panel) or a
  script calling `setPassword` directly — or any TOTP enrollment/disable
  signs out every session logged in under the old state, including the one
  that made the change. This closes a gap that would otherwise let a
  session established *before* an account enrolled TOTP keep bypassing the
  second login step indefinitely, since nothing else about that session
  changes when TOTP is turned on. **A session with no stamp at all is
  treated the same as a mismatch and rejected.**
- **This protection is scoped to the `accounts` option.** Wiring your own
  `authorize`/`auth` instead — the [minimal example](#minimal-example)
  above, or checking `userPermissions` by hand inside `authorize` — gets
  neither the per-request re-validation nor `passwordStamp`: a session
  issued before a deactivation, a password change, or a TOTP change stays
  valid until it expires or your own `authorize` rejects it. If you need
  the same guarantee without `accounts` (e.g. your own end-user auth from
  [Authentication](./auth.md)), re-read the current row from inside your
  `authorize`/middleware on every request and build a similar fingerprint
  yourself (a hash of the stored password hash, compared to one saved in
  the session at login) — `accounts` has no monopoly on the technique, it
  just does it for you.
- **A pending TOTP second-login-step never survives past a logged-in
  session.** `AdminPanel` keeps the pending state (used between the
  password step and `/login/totp`) and a logged-in identity mutually
  exclusive: logging in directly (no TOTP required) and logging out both
  clear any leftover pending state, and `GET`/`POST "/login/totp"`
  themselves refuse to render or process a pending step while the session
  already has a logged-in identity (redirecting to the panel's base path
  instead). Without this, starting a TOTP step for one account, abandoning
  it, and then logging in as a different, non-TOTP account in the same
  session would leave the first account's code screen reachable — and a
  still-valid code for it able to silently switch the session's identity
  back.
- **The duplicate-username pre-check is advisory.** `createUser`/
  `updateUser` pre-check with `findByUsername` and throw a clear
  "already taken" error, but the table's UNIQUE index is the
  authoritative guard — a concurrent insert racing past the pre-check
  surfaces as a raw driver error instead. The same applies to
  `createGroup`/`updateGroup` and the group name's UNIQUE index.
- **Membership replacement is two statements.** `setUserGroups` deletes
  all of the user's membership rows, then inserts the new set — there is
  no cross-table transaction. The order is deliberately fail-closed: a
  failure between the two statements leaves the user with *fewer* groups,
  never stale extras. Re-run `setUserGroups` on error.
- **Group names are NOT lowercased — only trimmed.** Unlike usernames, a
  group name is a display label, so case is preserved: "Editors" and
  "editors" are distinct groups on SQLite and Postgres. On MySQL's
  default case-insensitive collations they collide instead (in both the
  pre-check and the UNIQUE index).
- **Deleting a user does not remove its membership rows.** The
  membership table has no foreign keys, and the accounts and groups
  services do not know about each other — call
  `groups.setUserGroups(userId, [])` before or after
  `accounts.deleteUser(userId)`. Leftover rows are ignored by
  `userGroups`/`permissionsForUser` (inner join) but keep showing up in
  `groupMembers` until cleaned up.
- **Last-active-superuser protection is opt-in on `updateUser`/`deleteUser`,
  unknown-permission preservation lives only in the panel.** The service
  guards against locking every operator out only when you pass
  `{ protectLastActiveSuperuser: true }` (see
  [Manage users programmatically](#manage-users-programmatically)); the
  panel always passes it, so calling `accounts.updateUser`/`deleteUser`
  without that option bypasses the guard. It is enforced as a single
  conditional `UPDATE`/`DELETE` in the dialect service, not a
  check-then-act read, so it holds even under concurrent requests.
  Unknown-permission preservation (retaining a permission string the
  panel's checkboxes don't recognize) is a UI-level concern with no
  service equivalent — calling `accounts.setUserPermissions` directly
  overwrites the stored set outright, so reimplement that merge yourself
  if you manage permissions programmatically instead of through
  [Manage operators from the panel](#manage-operators-from-the-panel).

## See also

- [Admin panel](./admin.md) — the `auth`/`session`/`authorize` options
  these accounts plug into, and the built-in login/logout screens.
- [Authentication](./auth.md) — `hashPassword`/`verifyPassword` (the
  primitives used here) and auth for your app's own end users.
- [Models](./models.md) — the same per-dialect parallel-implementation
  convention (`SQLiteModel`/`PgModel`/`MySqlModel`) used here.
- [Database](./database.md) — wiring the Drizzle `db` connection the
  service is constructed with.
