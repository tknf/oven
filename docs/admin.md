# Admin panel

## What / Why

`@tknf/oven/admin` is a unified admin panel in oven's explicit-registration
style: you mount it once, and each of its sections (resource CRUD, job
operations, settings, audit log) only renders and gets routes when you
inject the corresponding config. Nothing is auto-discovered.

`AdminPanel` is a `Hono` subclass, mounted like any other sub-app
via `app.route("/admin", new AdminPanel({...}))`. Access needs either an
`authorize` callback you write yourself, typically by reusing your existing
`Guard`/`Policy` (see [Auth](./auth.md)), or the DB-backed `accounts` option
(see [Admin accounts](./admin-accounts.md)); the constructor throws if both
are missing. There's no client-side
JavaScript: every write action is a native `<form method="post">` plus a
303 redirect, and the panel's CSS is inlined server-side.

`AdminResource` is the abstract base class for one resource's CRUD screen
(one Drizzle table + one `Model`): you implement `key`/`label`/`model`/
`table`/`primaryKey`, and optionally `form()` to make it writable.

## Minimal example

```ts
// src/main.ts
import { Hono } from "hono";
import { AdminPanel } from "@tknf/oven/admin";
import type { AppEnv } from "./env.js"; // Account here carries `role: "admin" | "member"`
import { accountGuard } from "./lib/auth.js";
import { sessionAccessor } from "./lib/session.js";

const app = new Hono<AppEnv>()
  .use(sessionAccessor.register)
  .use("/admin/*", accountGuard.require)
  .route(
    "/admin",
    new AdminPanel<AppEnv>({
      authorize: (c) => accountGuard.use(c).role === "admin",
    }),
  );
```

`accountGuard` and `sessionAccessor` are wired as in the [auth
guide](./auth.md), with a `role` field added to `Account`.

With only `authorize` supplied, the panel renders a dashboard at
`GET /admin` and nothing else — every other section below is opt-in. The
dashboard shows a welcome message until you inject `resources`; once you
do, it becomes a module list of every registered resource (with `Add`/
`Change` links) instead. Every screen renders a left-hand sidebar
(`#nav-sidebar`, a vertical link list built from the same `authorize`-gated
nav) rather than a horizontal header nav, so it stays a single scrollable
column regardless of how many resources you register — a header nav would
grow sideways and eventually overflow. Every screen also renders a
breadcrumb trail below the header (e.g. `Home › Publisher › Add`; the
dashboard's is just `Home`).

## Common tasks

### Adding a resource CRUD screen

Subclass `AdminResource` per table. `fieldsFromTable` derives sensible
`FieldDef`s (widget, required-ness, `<select>` options for enum columns,
etc.) from the Drizzle table's columns, so a simple form doesn't need to
restate them by hand:

```ts
// src/domains/publishers/admin.ts
import { z } from "zod";
import { AdminResource, fieldsFromTable } from "@tknf/oven/admin";
import type { AdminModel } from "@tknf/oven/admin";
import { Form } from "@tknf/oven/form";
import type { FieldDef } from "@tknf/oven/form";
import { publishers } from "./schema.js";

const publisherSchema = z.object({
  name: z.string().min(1),
  contactEmail: z.string().email(),
});

class PublisherForm extends Form<typeof publisherSchema> {
  protected schema() {
    return publisherSchema;
  }
  protected fields(): Record<string, FieldDef> {
    return fieldsFromTable(publishers);
  }
}

export class PublisherResource extends AdminResource {
  constructor(private readonly publisherModel: AdminModel) {
    super();
  }
  get key() {
    return "publishers";
  }
  get label() {
    return "Publishers";
  }
  get model() {
    return this.publisherModel;
  }
  get table() {
    return publishers;
  }
  get primaryKey() {
    return "id";
  }
  form() {
    return new PublisherForm();
  }
}
```

```ts
// src/main.ts
import { db } from "./db/client.js"; // a Drizzle db built once for the process
import { PublisherResource } from "./domains/publishers/admin.js";
import { PublisherModel } from "./domains/publishers/models.js";

new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  resources: [new PublisherResource(new PublisherModel(db))],
});
```

You can scaffold a resource skeleton with `oven generate admin <domain>
[name]` (default output `src/domains/<domain>/admin.ts`). The generated
class takes its `Model` instance and Drizzle table via the constructor —
fill in the `key`/`label`/`primaryKey` TODOs and register it with
`resources: [new BookResource(bookModel, book)]`. `--dialect` does not
apply to this template (the `AdminModel` contract is dialect-agnostic)
and is rejected if passed. See the [CLI guide](./cli.md) for the full
generator reference (all 8 types, flags, and gotchas).

Leaving `form()` unimplemented makes a resource view-only: no create/
edit/delete routes are registered for it (`AdminResource#canWrite()`
governs this). Override `listColumns()`/`exclude()` to control which
columns the list screen shows, and `searchColumns()` to enable a search
box (search terms are matched with an escaped `LIKE`, so `%`/`_` in user
input can't widen the match unexpectedly).

### Sorting and paging the list screen

The list screen is offset-based, numbered pagination over
`AdminModel#listPage` (`SQLiteModel`/`PgModel`/`MySqlModel` all implement
it) — not `Model#paginate`'s cursor pagination, which has no way to jump
to an arbitrary page. Every display column's header (`AdminResource#columns()`'s
order) is a sort link: clicking an unsorted column sorts it ascending;
clicking the active column toggles its direction. This is reflected in
two query parameters:

- `?o=<i>` sorts the `i`-th display column ascending; `?o=-<i>` sorts it
  descending. An absent or out-of-range `o` falls back to primary key
  descending (newest first).
- `?p=<n>` selects the `n`-th page, 0-based. The page footer
  (`.paginator`) shows numbered links (eliding long runs down to the
  first 2, the last 2, and 3 pages on either side of the current page)
  plus the total row count.

Changing the sort or a filter always resets back to page 0; only the
paginator's own page links preserve the current sort/search/filters.
The page footer itself is rendered with `OffsetPaginationView` (see
[Pagination](./pagination.md)) — the same component the accounts-user
list screen uses for its own, sort/filter-free `?p=` pagination.

### Deleting rows and save buttons

Deleting a row is a two-step flow: every `Delete` link (on the list,
show, and edit screens) navigates to a `GET
/resources/:key/:id/delete` confirmation screen that summarizes the
target row, rather than deleting immediately. The row is only removed
once that screen's `<form method="post">` — which embeds a hidden
`post=yes` field — is submitted; a `POST` to the same URL without
`post=yes` (e.g. one that skipped the confirmation screen) redirects
back to the list without deleting anything.

Every create/edit form renders three submit buttons — `Save`, `Save and
add another`, and `Save and continue editing` — submitted as `_save`/`_addanother`/
`_continue`. Pressing `Save` (or posting without one of these three names)
redirects to the resource's list;
`Save and add another` redirects to the resource's own new-form URL; and
`Save and continue editing` redirects to the just-saved row's edit URL.

### Exporting the list screen to CSV

Every resource's list screen renders an "Export CSV" link
(`GET /resources/<key>/export.csv`) next to "Add" — writable and read-only
resources alike, since exporting is a read, not a write, operation. The
link carries over the current `q`/filter/sort/date-hierarchy query state, so
the exported rows always match what's on screen:

```ts
new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  resources: [new PublisherResource(publisherModel)],
});
// GET /admin/resources/publishers?status=active&o=1
// -> "Export CSV" links to
//    /admin/resources/publishers/export.csv?status=active&o=1
```

The response is built with `@tknf/oven/view`'s `View` and
`@tknf/oven/helpers`'s `csvDocument` (`AdminResourceCsvView`, internal to
`AdminPanel`) — the header row is `AdminResource#columns()`'s display column
names, and every cell is stringified the same way the list table renders it
(a boolean column reads `"true"`/`"false"`, not `"1"`/`"0"`). The CSV is
always built with `{ formulaGuard: true }` (see
[Helpers](./helpers.md#gotchas--security-notes)): an admin operator is
assumed to open this file in a spreadsheet app, so guarding against formula
injection is the safe default, not opt-in.

The export shares the list screen's own `resource.<key>.view` permission —
there is no separate "export" permission to wire — and is capped at 10,000
rows in one response (`AdminModel#listPage` with a fixed `limit`, no
pagination). Rows beyond the cap are silently omitted rather than paginated
or reported as truncated; export a narrower `q`/filter/date-hierarchy
selection if a resource's matching row count can exceed it.

### Bulk deleting rows from the list screen

For a writable resource, the list screen also shows a row-selection
checkbox column and an actions bar (`<select name="action">` + a `Run`
button) above the result table, whenever at least one row is on the
current page. Selecting one or more rows, choosing "Delete selected
{label}", and pressing `Run` follows the same two-step confirmation
contract as a single-row delete: it first renders a confirmation screen
listing the selected rows, and only deletes them once that screen's
`<form method="post">` — embedding `post=yes`, `action=delete`, and one
hidden `_selected_action` per selected id — is submitted. Rows that no
longer exist by the time the confirmation is submitted are skipped
rather than causing an error. Read-only resources (no `form()`) show
neither the checkbox column nor the actions bar.

The list screen also always shows the total row count (matching the
current search/filter) near the pagination controls, for both writable
and read-only resources.

When `audit` is injected, a confirmed bulk delete records one
`resource.bulkDelete` audit entry (covering every id in the batch, not
one entry per row). When `session` is injected, a one-time success banner
("{count} {label} were deleted successfully.") appears on the next
screen, same as the single-row delete/create/update banners.

### Success messages after save

Inject `session` (any session accessor's `.use`, e.g. `SessionAccessor#use`
from `@tknf/oven/session`) to show a one-time success banner
("The {label} was added/changed successfully.") at the top of the next
screen after a resource create or update:

```ts
import { sessionAccessor } from "./lib/session.js";

new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  resources: [new PublisherResource(publisherModel)],
  session: sessionAccessor.use,
});
```

The banner is pushed to `session`'s flash storage (consume-once — it
disappears after being shown, even if the redirect target changes based
on which save button was pressed) and rendered as a `<ul class="messagelist">`
between the breadcrumb trail and the screen body. The same banner
("The {label} was deleted successfully.") appears after a confirmed
delete. Without `session` injected, no banner is shown (the same opt-in
pattern as `csrf`/`audit`).

### Adding a filter sidebar to the list screen

Override `filters()` to declare one or more columns as filterable. Each
filter lists the exact values it offers via `options`; the sidebar
renders those values as links, and only a listed value is ever applied
to the query — an unrecognized value in the URL is silently ignored
rather than turned into an arbitrary `WHERE` clause:

```ts
export class PublisherResource extends AdminResource {
  // ...key/label/model/table/primaryKey/form as above

  filters() {
    return [
      {
        column: "status",
        label: "Status",
        options: [
          { value: "active", label: "Active" },
          { value: "inactive", label: "Inactive" },
        ],
      },
    ];
  }
}
```

The sidebar (`#changelist-filter`) only renders when `filters()` returns
at least one entry; resources that don't implement it keep the
single-column list layout. Selecting a filter combines with an active
search (`q`) via `AND` and resets pagination back to the first page.

### Adding a year/month/day drilldown to the list screen

Override `dateHierarchy()` to return the name of a date column, and the
list screen renders a year → month → day drilldown nav above the toolbar.
The column is assumed to hold an integer epoch-millisecond timestamp
(oven's usual convention, e.g. `createdAt: integer(...)`):

```ts
export class PublisherResource extends AdminResource {
  // ...key/label/model/table/primaryKey/form as above

  dateHierarchy() {
    return "createdAt";
  }
}
```

Selecting a year (`?dhy=`), then a month (`&dhm=`), then a day (`&dhd=`)
narrows the list to that period (combined with any active search/filter
via `AND`) and drills one level deeper each time, down to a day. Every
link preserves the current search query and active filters and resets
pagination back to the first page.

This is a simplified drilldown: the year/month/day lists enumerate every
period between the column's min and max value (found via two
`AdminModel#listPage` calls, not a new aggregation query), not only
periods that actually contain rows. Selecting an empty period is possible
and simply renders an empty list. A resource that doesn't implement
`dateHierarchy()` renders no drilldown nav, same opt-in pattern as
`filters()`.

### Editing child rows inline (tabular inlines)

Override `inlines()` to render a related child table as an editable,
fixed-row grid inside the parent's create/edit form — no JavaScript "add
another row" control. Each declared `AdminInline` needs the child's own
`Model`, table, primary/foreign key column names, and a `Form` (the same
kind of `Form` subclass a top-level resource uses):

```ts
import { AdminResource, fieldsFromTable } from "@tknf/oven/admin";
import type { AdminInline, AdminModel } from "@tknf/oven/admin";
import { Form } from "@tknf/oven/form";
import type { FieldDef } from "@tknf/oven/form";
import { z } from "zod";
import { books } from "../books/schema.js";

const bookSchema = z.object({ title: z.string().min(1) });

class BookForm extends Form<typeof bookSchema> {
  protected schema() {
    return bookSchema;
  }
  protected fields(): Record<string, FieldDef> {
    return fieldsFromTable(books, { omit: ["publisherId"] });
  }
}

export class PublisherResource extends AdminResource {
  constructor(
    private readonly publisherModel: AdminModel,
    private readonly bookModel: AdminModel,
  ) {
    super();
  }
  // ...key/label/model/table/primaryKey/form as above

  inlines(): AdminInline[] {
    return [
      {
        key: "books",
        label: "Books",
        model: this.bookModel,
        table: books,
        primaryKey: "id",
        foreignKey: "publisherId",
        form: () => new BookForm(),
        extra: 2, // blank rows rendered in addition to existing children (default 3)
      },
    ];
  }
}
```

The edit form renders one bound row per existing child, up to the first 200
(via `inline.model.listPage`, matched on `foreignKey`), plus `extra` blank rows;
the new form (no parent row yet) renders only blank rows. Each rendered
row's fields use the name prefix `${key}-${index}` (0-based), an existing
row additionally carries a hidden `${key}-${index}-__pk` (the child's
primary key) and a `${key}-${index}-__delete` checkbox, and the group as a
whole carries a hidden `${key}-__total` (the rendered row count; submitted
counts are capped at 1,000 rows per inline). A
resource that doesn't implement `inlines()` renders no inline group, same
opt-in pattern as `filters()`.

Submitting the parent create/edit form also creates, updates, and deletes
child rows, one per rendered row:

- A row with a `${key}-${index}-__pk` and its `${key}-${index}-__delete`
  checked is **deleted** (`inline.model.delete`) — its own fields are not
  validated.
- A row with a `${key}-${index}-__pk` and its fields filled in is
  **updated** (`inline.model.update`) through the child `Form`, with
  `foreignKey` kept at the parent's row id.
- A row with no `${key}-${index}-__pk` but at least one non-empty field is
  **created** (`inline.model.create`), with `foreignKey` set to the
  parent's row id.
- A row with no `${key}-${index}-__pk` and every field left blank (an
  untouched extra row) is **skipped** entirely — it is not validated or
  created.

The parent form and every inline row are validated **before anything is
written**: if the parent or any row fails validation, the whole request
re-renders with `422` and nothing is written, parent or child. Every
submitted `${key}-${index}-__pk` must then name an existing child of this
parent (on create, no `__pk` is accepted at all); otherwise the request gets
`404` and nothing is written. Once everything passes, the parent is written first, then each inline row
in declaration order — **this sequence is not a single transaction**
(`AdminModel` has no cross-table transaction primitive), so a DB failure
partway through child writes can leave the parent and some children
committed while others are not.

### Wiring CSRF protection

Inject a `Csrf` instance (from `@tknf/oven/security`) so every write
route under `/admin` is verified, and every generated form embeds the
hidden token input automatically:

```ts
import { Csrf } from "@tknf/oven/security";
import { sessionAccessor } from "./lib/session.js";

const csrf = new Csrf<AppEnv>({ session: sessionAccessor.use });

new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  csrf,
});
```

### Adding a user-tools block to the header

Authentication is outside admin's scope, so the header's user-tools block
(a greeting plus links such as "View site" or "Log out") is entirely
opt-in: inject `userTools` to build it from `Context`, or omit it to
render nothing (unless `auth`/`accounts` login is wired — see below):

```ts
new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  csrf,
  userTools: (c) => ({
    greeting: `Welcome, ${accountGuard.use(c).name}.`,
    links: [
      { label: "View site", href: "/" },
      { label: "Change password", href: "/account/password" },
      { label: "Log out", href: "/logout", method: "post" },
    ],
  }),
});
```

`greeting` is rendered as-is (admin does not prepend any wording of its
own), and each link renders as a plain `<a>` unless `method: "post"` is
set, in which case it renders as a `<form method="post">` with a submit
button — the shape a logout link needs, since logging out must not be a
plain `GET`. When `csrf` is also injected, every `method: "post"` link's
form automatically embeds the CSRF hidden input, same as every other
form in the panel.

### Wiring built-in login/logout

Admin does not assume the app's user table shape, so authentication is
split the same way as everything else it doesn't own: inject `auth` with
an `authenticate` callback that verifies credentials however the app's
own user table works, and admin provides the login/logout screens,
session wiring, and the redirect-when-not-logged-in gate on top of it.
`auth` requires `session` to also be injected (the constructor throws
otherwise — there is nowhere to hold the logged-in identity between
requests):

```ts
import { hashPassword, verifyPassword } from "@tknf/oven/auth";
import { sessionAccessor } from "./lib/session.js";
import { operators } from "./lib/operators.js"; // your own operator lookup

// Verified when no operator matches, so a missing username costs the same
// PBKDF2 work as a wrong password.
const dummyHash = await hashPassword("dummy password for timing");

new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  session: sessionAccessor.use,
  csrf,
  auth: {
    authenticate: async (c, { username, password }) => {
      const user = await operators.findByUsername(username);
      const ok = await verifyPassword(password, user?.passwordHash ?? dummyHash);
      if (!user || !ok) return null;
      return { id: user.id, label: user.name };
    },
  },
});
```

`authenticate` returns an `AdminIdentity` (`{ id, label? }`) on success or
`null` on failure. `verifyPassword` (from `@tknf/oven/auth`) is oven's
PBKDF2 verifier; admin does not require it — any check that resolves to an
identity or `null` works.

If you'd rather not maintain your own operator user table,
`@tknf/oven/admin` also ships an operator-accounts service
(`SQLiteAdminAccounts`/`PgAdminAccounts`/`MySqlAdminAccounts`, plus a
users-table schema factory) purpose-built to back `auth.authenticate` —
password hashing, an enumeration-safe `authenticate`, active/superuser
flags, and a stored permission set. See
[Admin accounts](./admin-accounts.md).

Once `auth` is injected:

- `GET`/`POST "/login"` and `POST "/logout"` are registered under the
  panel's mount base (e.g. `/admin/login`, `/admin/logout`).
- Any other request without a logged-in identity in the session is
  redirected to `/login?next=<original path>` (confined to the panel's
  own `basePath` — an unrecognized or external `next` falls back to
  `basePath` itself, an open-redirect guard). A logged-in request still
  goes through `authorize` (when `accounts` is also injected,
  it goes through the accounts permission gate too — both must allow), so
  `auth` narrows "is this operator who they say they are" while
  `authorize`/`accounts` decide "is this operator allowed in here".
- On successful login, the session id is reissued (`Session#regenerate`)
  before the identity is stored, as a defense against session-fixation.
- `POST /login` is not brute-force protected by default — inject
  `rateLimiter` (a `RateLimiter` from `@tknf/oven/security`) to bound
  attempts before `authenticate` even runs; see
  [Admin accounts § Rate-limit the built-in login](./admin-accounts.md#gotchas--security-notes).
- If `userTools` is not separately injected, the header's user-tools block
  defaults to a greeting built from the identity (`label` falling back to
  `id`) plus a working "Log out" link — so `auth` alone is enough to get a
  functioning login/logout flow without also wiring `userTools`. Injecting
  `userTools` explicitly still takes priority.
- `GET`/`POST "/login/totp"` are registered too; they serve the TOTP second
  login step when `accounts` requires it for an operator (see
  [Admin accounts](./admin-accounts.md#add-totp-two-factor-authentication)).

Without `auth` (or `accounts`) injected, there are no login/logout routes and
no redirect gate — every route is guarded by `authorize` alone.

### Handing enforcement to the panel (`accounts`)

Wiring `auth` still leaves "who is allowed to do what" up to your own
`authorize` callback. Injecting `accounts` instead hands both login and
permission enforcement to the panel itself, built on top of the operator
accounts service described in [Admin accounts](./admin-accounts.md):

```ts
import { SQLiteAdminAccounts, SQLiteAdminGroups } from "@tknf/oven/admin";
import { adminGroups, adminUserGroups, adminUsers } from "./db/schema.js";
import { db } from "./db/client.js"; // a Drizzle db built once for the process
import { csrf } from "./lib/security.js";
import { sessionAccessor } from "./lib/session.js";

const accounts = new SQLiteAdminAccounts(db, adminUsers);
const groups = new SQLiteAdminGroups(db, { groups: adminGroups, userGroups: adminUserGroups });

new AdminPanel<AppEnv>({
  session: sessionAccessor.use,
  csrf,
  accounts: { users: accounts, groups }, // `groups` is optional
  resources: [new PublisherResource(publisherModel)],
});
```

With `accounts` injected and no explicit `authorize`:

- The built-in login/logout screens are derived from `accounts.users.authenticate`
  automatically (same as wiring `auth` yourself, so `auth` is optional too).
  Passing an explicit `auth` still wins over the derived one — an escape
  hatch for e.g. a custom rate-limit budget — but its
  returned identity's `id` must then be one of `accounts.users`'s own user
  ids, since every request re-validates the logged-in operator by that id.
- `authorize` becomes optional: a built-in permission gate takes over,
  resolving the permission each route requires (view/create/update/delete
  per resource, plus `jobs.view`/`jobs.manage`/`settings.view`/
  `settings.manage`/`audit.view`) and checking it against the operator's
  granted set. Passing `authorize` anyway runs it IN ADDITION to the
  accounts gate (both must allow — an AND). At least one of `authorize`/
  `accounts` is required; the constructor throws if both are omitted.
- `session` and `csrf` are both required once `accounts` is injected — the
  constructor throws if either is missing.
- The logged-in operator's row is re-validated against the DB on **every
  request** (not only at login), so setting `isActive: false` or deleting
  the row revokes access immediately, redirecting the stale session back
  to `/login`.
- Superusers (`isSuperuser: true`) bypass every permission check. Everyone
  else needs the resolved permission to be in the union of their own
  granted set (`accounts.users.userPermissions`) and, when `groups` is
  also injected, every group's set (`accounts.groups.permissionsForUser`).
  The dashboard itself requires no permission — any active operator may
  open it.

See [Admin accounts](./admin-accounts.md#let-the-panel-enforce-permissions)
for the permission vocabulary and the full route-to-permission mapping.

Injecting `accounts.users` also turns on a built-in, superuser-only
`/accounts/users` screen for managing operators themselves (and
`/accounts/groups` too, once `accounts.groups` is injected), so you don't
have to hand-build one on top of `AdminAccountsUsers`/`AdminAccountsGroups`.
The nav and dashboard also drop any link a non-superuser's granted set
wouldn't actually let them open. See
[Manage operators from the panel](./admin-accounts.md#manage-operators-from-the-panel)
for what the screen does and its guardrails.

### Adding job operations, settings, and audit log sections

Each section activates independently by injecting its config; the nav
only lists the sections you've wired:

```ts
new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  jobs: { console: jobsConsole }, // e.g. an `SQLiteJobsConsole` — see the jobs guide
  settings: {
    featureFlags: { flags: featureFlags, names: ["new-checkout", "beta-search"] },
    maintenance: maintenanceMode, // from `@tknf/oven/security`
  },
  audit: { log: auditLog, actor: (c) => accountGuard.use(c).name },
});
```

When `audit.actor` is omitted, the recorded actor defaults to the
logged-in identity's `label` (falling back to its `id`) if `auth` or
`accounts` is wired and a request is logged in; the literal string
`"admin"` remains the last-resort fallback for a panel with no login
wiring at all, or a write that somehow reaches the handler while logged
out. Job retry/delete, flag toggles, and maintenance toggles are all
recorded to `audit.log` automatically once `audit` is injected.

### Limiting request body size

Pass `bodyLimitBytes` to bound how large a request the panel will accept,
across every route:

```ts
new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  csrf,
  resources: [new PublisherResource(publisherModel)], // e.g. a resource with a File field
  bodyLimitBytes: 10 * 1024 * 1024, // 10 MB
});
```

This wires `hono/body-limit` (`bodyLimit({ maxSize: bodyLimitBytes })`)
before the auth/permission gate, CSRF verification, and any
`c.req.parseBody()` call the panel itself makes, so an oversized request is
rejected with `413` before it's buffered. This is unrelated to (and stricter than) `AdminResource`
field-level `File` validation (`maxSizeBytes` via `validateUploadedFile` —
see [Forms](./forms.md#validating-an-uploaded-files-size-and-mime-type)),
which only rejects an already-fully-buffered file after the fact.
`bodyLimitBytes` is optional and has no default; omitting it adds no overall
request limit or warning. An injected `Csrf` still caps form-token extraction
at 64 KiB by default. For larger HTML uploads, configure that instance's
`maxFormBodyBytes` to the intended form size (for example, `10 * 1024 * 1024`
for the panel above), or send `X-CSRF-Token`. Setting `bodyLimitBytes` alone
does not raise the CSRF cap, and placing the hidden token first is insufficient.
See [Security](./security.md) for CSRF configuration.

### Content Security Policy

The panel sends a strict `Content-Security-Policy` header on every response
it produces, on by default — no wiring needed. The panel's own screens are
self-contained SSR HTML with no script and no external resource of any
kind (only an inlined `<style>`), so the default closes as tightly as:

```
default-src 'none'; style-src 'unsafe-inline'; form-action 'self'; base-uri 'none'; frame-ancestors 'none'
```

To load your own scripts, set `scripts` instead of rewriting the policy (see
[Replacing screen renderers, CSS, and scripts](#replacing-screen-renderers-css-and-scripts)):
each request then gets a fresh nonce, and the default policy adds
`script-src 'nonce-<nonce>'`.

Pass a string to replace it outright (e.g. to allow an image host), or `false`
to omit the header entirely. A string is sent unchanged, so it never contains
the per-request nonce:

```ts
new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  contentSecurityPolicy: false, // or a custom policy string
});
```

This is unrelated to `hono/secure-headers` — see
[Security](./security.md#gotchas--security-notes) for the app-wide CSP story.

### Localizing the admin UI

The panel's own chrome (nav labels, headings, buttons, column headers —
not your resource/brand/flag names, which always render as-is) resolves
its language from `c.get("language")`, the same value `languageDetector`
sets on the context elsewhere in oven (see [i18n](./i18n.md)). Wiring
`languageDetector` upstream of the mount is the only step required —
there's no separate admin-specific i18n API to call:

```ts
import { languageDetector } from "hono/language";

app.use(languageDetector({ supportedLanguages: ["en", "ja"], fallbackLanguage: "en" }));
app.route("/admin", new AdminPanel<AppEnv>({ authorize: (c) => accountGuard.use(c).role === "admin" }));
```

Without `languageDetector` applied (or for an unsupported/undetected
language), the panel falls back to English.

### Screen view models

Every handler separates processing from rendering. It runs authentication,
permission checks, CSRF, rate limiting, schema validation, and audit logging,
and decides the status code, redirect, and headers. It then builds a view
model for the screen and passes only that object to the renderer. The
built-in renderer passes it to the public view components (`AdminLayout`,
`AdminResourceListView`, ...), so the HTML is the same as before.

The view model types are exported from `@tknf/oven/admin`. `AdminViewModel`
is the union of every screen, discriminated by `screen` (`"dashboard"`,
`"resourceList"`, `"resourceForm"`, `"login"`, `"accountsUsersList"`, ...);
`AdminViewModelMap` maps each screen name to its type. Every screen inside the
layout extends `AdminPageViewBase` (brand, language, base path, nav,
breadcrumbs, flash messages, user tools, CSRF token, and `t`); the login and
TOTP screens extend `AdminViewBase`.

A view model is safe to serialize with `JSON.stringify` as a whole:

- A resource row (`AdminResourceRowView`) holds only its primary key (`id`)
  and its display columns (`values`, from `AdminResource#columns()`), so a
  column hidden with `exclude()` is not included. Cell values are strings,
  numbers, booleans, or `null`; a `bigint` becomes a string.
- An operator-account row holds only `id`, `username`, `label`, `isActive`,
  `isSuperuser`, and `lastLoginAt`, never `passwordHash`, TOTP secrets, or an
  extended table's extra columns.
- A form is a `FormBinding`, which cannot run validation. Its `toJSON()`
  returns `{ fields, baseErrors }`.

### Replacing screen renderers, CSS, and scripts

`views` replaces the renderer of individual screens. Each renderer receives
only that screen's view model and returns JSX or `html`-tagged output from
`hono/html`, so interpolated values are escaped. Screens without an entry use
`adminDefaultViews`, which you can also call to wrap the built-in output:

```tsx
import { html } from "hono/html";
import { AdminPanel, adminDefaultViews } from "@tknf/oven/admin";

new AdminPanel<AppEnv>({
  authorize: (c) => accountGuard.use(c).role === "admin",
  views: {
    resourceList: (vm) =>
      vm.resourceKey === "books"
        ? html`<ul>${vm.rows.map((row) => html`<li>${row.values.title}</li>`)}</ul>`
        : adminDefaultViews.resourceList(vm),
  },
  css: { append: "#header { background: #123; }" },
  scripts: { src: ["/assets/admin.js"] },
});
```

A renderer cannot change processing. Authentication, permission checks,
CSRF, rate limiting, validation, and audit logging run before it, and the
handler decides the status code, redirects, and headers. A denied request
never reaches the renderer; a validation failure reaches it with the errors in
`vm.form` and status `422`.

- `css.replace` replaces the built-in stylesheet and `css.append` adds rules
  after it. Both are inlined verbatim, so they must come from your code, never
  from request input.
- `scripts` enables scripts. The built-in layouts load each `src` with the
  request's nonce (`vm.assets.nonce`), and a custom renderer can use the same
  nonce for an inline script. Without `scripts`, no script is allowed. The
  panel ships no script of its own; every screen works without one.
- `formWidgets` replaces field renderers in the built-in resource form,
  parent and inline rows alike (`FormWidgets` from `@tknf/oven/form`,
  including `widget: "custom"` renderers). A custom form screen can reuse
  `AdminInlineGroupFields`, which names the inline row fields and the
  `__total`/`__pk`/`__delete` inputs the handler reads.
- The public view components (`AdminLayout`, `AdminResourceListView`, ...)
  accept an `assets` prop; pass `vm.assets` so a custom screen keeps the
  configured stylesheet and scripts.

### Serving JSON to another client

`json: true` lets a separate client (an SPA, a script) use the same handlers.
A request whose `Accept` header includes `application/json` gets the screen's
view model as JSON (without `t` and `assets`), and may send an
`application/json` body instead of form data. Send the CSRF token from any
view model's `csrfToken` in the `X-CSRF-Token` header.

```ts
new AdminPanel<AppEnv>({ session, csrf, accounts: { users }, json: true });

const page = await fetch("/admin/resources/books", { headers: { Accept: "application/json" } });
const { csrfToken, rows } = await page.json();
await fetch("/admin/resources/books", {
  method: "POST",
  headers: { Accept: "application/json", "Content-Type": "application/json", "X-CSRF-Token": csrfToken },
  body: JSON.stringify({ title: "New book" }),
});
```

| Outcome | HTML | JSON |
| --- | --- | --- |
| A screen | `200` HTML | `200` view model |
| Validation failure | `422` form | `422` view model, errors in `form` |
| Completed action | `303` redirect, flashed message | `200` `{ redirect, messages }` (nothing flashed) |
| Not logged in | redirect to `/login?next=…` | `401` `{ error, redirect }` |
| Failed login | `401`/`429` login screen | `401`/`429` login view model |
| Other errors | plain text | same status, `{ error }` |

In a JSON body, a string or number becomes the field value, `true` becomes a
checked checkbox, `false` or `null` leaves the field out, and an array becomes
a multi-value field. Login, TOTP, and logout work the same way, with the same
session cookie, rate limit, and timing protection. Every response carries
`Vary: Accept` when `json` is enabled.

### Internal routing conventions

The panel uses `NamedRoutes` for its links, form actions, and redirects, sharing
route templates with registration. `basePath` must match the mount path, for
example `app.route("/staff", new AdminPanel({ ...options, basePath: "/staff" }))`.
Resource keys remain literal mount segments; record IDs are encoded as URL
parameters, including in edit forms and their validation responses.

Resource index, new, create, show, and edit routes are registered on a nested
Hono sub-app per resource. CSV export is registered before the member route. Updates
remain native `POST /resources/:key/:id`; deletion keeps its GET confirmation
and `POST /resources/:key/:id/delete`. The panel's authorization, CSRF,
read-only resource rules, and bulk-action handling apply to the mounted routes.

## Gotchas / Security notes

- **The Content-Security-Policy header is on by default and needs no
  wiring**, unlike `csrf`/`bodyLimitBytes`/`rateLimiter` above. Pass
  `contentSecurityPolicy: false` only if you've customized the layout in a
  way the strict default can't accommodate (e.g. an
  external image); see "Content Security Policy" above.
- **Customize screens through `views`, `css`, and `scripts`, not by
  overriding `middleware()` or `register()` in a subclass.** Overriding those
  methods can drop authentication, CSRF, and the other checks; it is not a
  supported extension point and may be closed in a future major release.
- **CSRF is not enforced unless you inject `csrf`.** This mirrors the
  general CSRF guidance in [Security](./security.md) and
  [`SECURITY.md`](../SECURITY.md): wire CSRF verification into the
  panel's write routes yourself, either via the `csrf` option shown above
  or by verifying upstream and passing `csrf: false` to say so. When the
  option is omitted, the panel logs a one-time `console.warn` on the first
  unsafe-method request, but still serves it — it does not fail closed on
  its own. Omitting it is deprecated; a future major release will require a
  `Csrf` or `false`. The `accounts` option requires a `Csrf` (the
  constructor throws without one, including for `csrf: false`).
- **Use `bodyLimitBytes` for an overall request body limit.** An injected
  `Csrf` independently limits form-token extraction, but header-token requests
  skip that read. Upload parsing still buffers files before
  `validateUploadedFile` checks `maxSizeBytes`. See "Limiting request body size"
  above for configuring both limits.
- **`/login` is not rate-limited unless you inject `rateLimiter`.** Pass a
  `RateLimiter` (`@tknf/oven/security`) so brute-force credential guessing
  is bounded; see [Admin accounts](./admin-accounts.md#gotchas--security-notes)
  for the full example. Without it, and only when login is wired
  (`auth`/`accounts`), the panel logs a one-time `console.warn` at
  construction, but `/login` still serves every submission — it does not
  fail closed on its own.
- **An access gate is mandatory and the panel assumes nothing about
  roles.** At least one of `authorize` or `accounts` must be injected —
  the constructor throws otherwise. Without `accounts`, there's no
  default "is this user an admin" check; a misconfigured `authorize`
  (e.g. one that always returns `true`) is the same as leaving `/admin`
  unauthenticated. When both are injected, they run as an AND (every
  request must pass both). `auth` (see "Wiring built-in login/logout"
  above), when injected on its own, only answers "who is this operator"
  — `authorize` still runs on every logged-in request and still decides
  "are they allowed in here".
- **`auth` doesn't hash or store anything — that's still the app's own
  user table and `verifyPassword`/`hashPassword` (`@tknf/oven/auth`).**
  `authenticate` is a plain lookup-and-verify callback; admin only wires
  the screens, the session-backed identity, and the redirect gate on top
  of whatever it returns.
- **Resources are structural, not tied to a specific dialect.**
  `AdminResource#model` only needs to satisfy the `AdminModel` shape
  (`paginate`/`listPage`/`retrieve`/`create`/`update`/`delete`/`count`), so
  `SQLiteModel`, `PgModel`, and `MySqlModel` subclasses all work without
  adapters.
- **Primary keys are assumed to be strings.** Number-PK tables aren't
  supported by `AdminResource` today.
- **List sort/pagination is single-column and offset-based.** `?o=`
  supports sorting by one display column at a time (clicking a
  different header replaces, not adds to, the active sort) with a primary-key
  descending tiebreaker when sorting on another column so `?p=` pagination
  remains deterministic across ties.
- **CSV export is capped at 10,000 rows and is never paginated.** Unlike the
  list screen's `?p=` pagination, `GET /resources/<key>/export.csv` always
  fetches up to the cap in one `AdminModel#listPage` call and silently
  omits anything beyond it — there is no truncation warning in the
  response. Narrow the export with `q`/a filter/`dateHierarchy()` if a
  resource's row count can exceed the cap. See "Exporting the list screen
  to CSV" above.
- **`dateHierarchy()` assumes an integer epoch-millisecond column and lists
  every period in range, not only non-empty ones.** The year/month/day
  lists span the column's min to max value, so selecting a period that
  happens to contain no rows is possible and just renders an empty list.
- **Column allowlisting on write is your form's job, not the panel's.**
  `AdminPanel` passes a successful `Form#validate()` result straight to
  `model.create`/`model.update` (stripping only the primary-key column on
  update, so the URL's `id` can't be overwritten); your `Form#schema()`
  is what determines which fields are actually accepted.
- **Inline child writes are not transactional.** The parent and every
  inline row are validated together before any write, but the writes
  themselves (parent, then each child) happen as separate sequential
  `AdminModel` calls, not inside one DB transaction — `AdminModel` exposes
  no cross-table transaction primitive. A failure partway through child
  writes can leave the parent and some children committed while others
  are not.
- **An inline child `Form#fields()` should not declare the foreign key
  column.** `AdminPanel` sets `foreignKey` to the parent's id on every
  created and updated child row, so a value the form accepts is overwritten;
  omit the column (`fieldsFromTable(childTable, { omit: ["theForeignKey"] })`,
  as in the example above) so the form does not render a field that has no
  effect.
- **Inline rows can only reference the parent's own children.** A submitted
  `__pk` that does not name an existing child of the parent being edited
  (or any `__pk` on create) makes the request `404` with nothing written.

## See also

- [Auth](./auth.md) — `Guard`/`Policy`, the building blocks typically
  reused inside `authorize`.
- [Security](./security.md) — `Csrf`, `MaintenanceMode`, and the rest of
  the hardening primitives the panel's options accept.
- [Forms](./forms.md) — the `Form`/`FieldDef` machinery `AdminResource`
  builds its create/edit screens on top of.
- [i18n](./i18n.md) — `languageDetector` wiring and how the translation
  fallback chain behaves.
- [Helpers](./helpers.md) and [View](./view.md) — the CSV assembly and
  `View` machinery the list screen's CSV export is built on.
