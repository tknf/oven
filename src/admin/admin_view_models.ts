/**
 * View models for every screen `AdminPanel` (`admin_panel.tsx`) renders. A
 * handler does the processing (authentication, permission checks, CSRF, rate
 * limiting, schema validation, audit logging, status codes, redirects, and
 * headers), then builds one of these objects and passes it to the screen's
 * renderer. A renderer receives only the view model: never Hono's `Context`.
 *
 * Every view model is safe to serialize as a whole with `JSON.stringify`:
 *
 * - A resource row carries only its display columns (`AdminResource#columns()`)
 *   and its primary key, so a column hidden with `exclude()` never appears.
 *   Cell values are normalized to `AdminCellValue`.
 * - An operator-account row carries only the listed fields, never
 *   `passwordHash`, TOTP secrets, or any extra column of an extended table.
 * - A form is a `FormBinding` (field metadata, values, and errors), which a
 *   renderer cannot use to run validation. Its `toJSON()` returns the bound
 *   fields and the whole-form errors.
 * - The only tokens are the CSRF token and the CSP nonce. The translation
 *   function `t` is omitted by `JSON.stringify`, as every function is.
 */
import type { FormBinding } from "../form/form.js";
import type { AdminT } from "./admin_catalog.js";
import type { AdminAccountsCheckboxOption } from "./admin_accounts_users_form_view.js";
import type { AdminAccountsUserListItem } from "./admin_accounts_users_list_view.js";
import type { AdminBreadcrumb, AdminNavItem } from "./admin_layout.js";
import type { AdminFilter } from "./admin_resource.js";
import type { AdminInlineGroup } from "./admin_resource_form_view.js";
import type { AdminDateHierarchyNav, AdminResourceSort } from "./admin_resource_list_view.js";
import type {
	AdminAccountsGroupRow,
	AdminAuditRow,
	AdminJobRow,
	AdminMessage,
	AdminUserTools,
} from "./admin_types.js";

/**
 * One cell of a resource row in a view model. A string, number, or boolean
 * stays as it is, a `bigint` becomes its decimal string, and anything else
 * (`null`, a `Date`, an object, ...) becomes `null`.
 */
export type AdminCellValue = string | number | boolean | null;

/**
 * One resource row in a view model: its primary key value as a string (`id`,
 * empty when the value is not a string, number, or bigint) and its display
 * columns (`values`, keyed by column name, in `AdminResource#columns()` order).
 */
export type AdminResourceRowView = {
	id: string;
	values: Record<string, AdminCellValue>;
};

/**
 * The stylesheet and scripts of every screen, resolved from
 * `AdminPanelOptions.css` and `AdminPanelOptions.scripts`.
 */
export type AdminViewAssets = {
	/** The stylesheet inlined into `<style>`: `ADMIN_CSS` unless replaced, plus any appended CSS. */
	css: string;
	/** Script URLs loaded with `nonce`. Empty when `scripts` is not configured. */
	scripts: string[];
	/**
	 * This request's CSP nonce, also added to `script-src` of the default
	 * `Content-Security-Policy`. `null` when `scripts` is not configured, in
	 * which case no script is allowed.
	 */
	nonce: string | null;
};

/** Fields shared by every view model, including the login and TOTP screens. */
export type AdminViewBase = {
	/** Brand name shown in the screen header (`AdminPanelOptions.brand`, default `"Admin"`). */
	brand: string;
	/** The resolved admin UI language (`c.get("language") ?? "en"`). */
	lang: string;
	/** The panel's mount path (`AdminPanelOptions.basePath`, default `"/admin"`). */
	basePath: string;
	/** CSRF token for every form on the screen. `null` when `AdminPanelOptions.csrf` is not injected. */
	csrfToken: string | null;
	/** The admin UI translation function, bound to `lang`. */
	t: AdminT;
	/** Stylesheet, scripts, and CSP nonce for the document head. */
	assets: AdminViewAssets;
};

/** Fields shared by every screen rendered inside the admin layout (all screens but login and TOTP). */
export type AdminPageViewBase = AdminViewBase & {
	/** Sidebar links the operator is allowed to open. */
	nav: AdminNavItem[];
	breadcrumbs: AdminBreadcrumb[];
	/** Flash messages consumed for this request. Empty on a validation-failure re-render. */
	messages: AdminMessage[];
	/** Header user-tools block. Absent when neither `userTools` nor auth wiring supplies one. */
	userTools?: AdminUserTools;
	/** The request path, used to mark the current sidebar entry. */
	currentPath: string;
};

/** One row of the dashboard's resource table. `addHref` is `null` when the operator cannot create rows. */
export type AdminDashboardResourceItem = {
	key: string;
	label: string;
	href: string;
	addHref: string | null;
};

export type AdminDashboardViewModel = AdminPageViewBase & {
	screen: "dashboard";
	resources: AdminDashboardResourceItem[];
};

export type AdminResourceListViewModel = AdminPageViewBase & {
	screen: "resourceList";
	resourceKey: string;
	label: string;
	/** Display column names, in order. */
	columns: string[];
	/** The primary key column name of the resource's table. */
	primaryKey: string;
	rows: AdminResourceRowView[];
	canCreate: boolean;
	canUpdate: boolean;
	canDelete: boolean;
	searchEnabled: boolean;
	query: string;
	filters: AdminFilter[];
	activeFilters: Record<string, string | undefined>;
	sort: AdminResourceSort;
	page: number;
	pageCount: number;
	total: number;
	dateHierarchy?: AdminDateHierarchyNav;
	exportHref: string;
};

export type AdminResourceShowViewModel = AdminPageViewBase & {
	screen: "resourceShow";
	resourceKey: string;
	label: string;
	columns: string[];
	primaryKey: string;
	row: AdminResourceRowView;
	canUpdate: boolean;
	canDelete: boolean;
};

export type AdminResourceFormViewModel = AdminPageViewBase & {
	screen: "resourceForm";
	resourceKey: string;
	label: string;
	mode: "new" | "edit";
	form: FormBinding<string>;
	/** The URL the form posts to. */
	action: string;
	/** The edited row's primary key value. Absent in `"new"` mode. */
	id?: string;
	inlineGroups: AdminInlineGroup[];
};

export type AdminResourceDeleteViewModel = AdminPageViewBase & {
	screen: "resourceDelete";
	resourceKey: string;
	label: string;
	columns: string[];
	primaryKey: string;
	row: AdminResourceRowView;
};

export type AdminResourceBulkDeleteViewModel = AdminPageViewBase & {
	screen: "resourceBulkDelete";
	resourceKey: string;
	label: string;
	/** Primary key values of the selected rows. */
	selected: string[];
};

export type AdminLoginViewModel = AdminViewBase & {
	screen: "login";
	/** The sanitized in-panel path to return to after logging in. */
	next: string;
	error: false | "invalid" | "tooManyAttempts";
	/** The submitted username, echoed back after a failure. Never the password. */
	username: string;
};

export type AdminTotpViewModel = AdminViewBase & {
	screen: "totp";
	error: false | "invalid" | "tooManyAttempts";
};

export type AdminJobsViewModel = AdminPageViewBase & {
	screen: "jobs";
	pending: AdminJobRow[];
	failed: AdminJobRow[];
};

export type AdminSettingsViewModel = AdminPageViewBase & {
	screen: "settings";
	flags: { name: string; enabled: boolean }[];
	maintenance: { enabled: boolean } | null;
};

export type AdminAuditViewModel = AdminPageViewBase & {
	screen: "audit";
	rows: AdminAuditRow[];
	filter: { actor?: string; action?: string; target?: string };
};

export type AdminAccountsUsersListViewModel = AdminPageViewBase & {
	screen: "accountsUsersList";
	rows: AdminAccountsUserListItem[];
	query: string;
	page: number;
	pageCount: number;
	total: number;
	/** Link to the groups screen. Absent when `accounts.groups` is not injected. */
	groupsHref?: string;
};

export type AdminAccountsUserFormViewModel = AdminPageViewBase & {
	screen: "accountsUserForm";
	mode: "new" | "edit";
	action: string;
	id?: string;
	values: { username: string; label: string; isActive: boolean; isSuperuser: boolean };
	permissionOptions: AdminAccountsCheckboxOption[];
	/** Stored permissions that no wired section or resource declares; kept on save. */
	unknownPermissions: string[];
	/** Group membership checkboxes. Absent when `accounts.groups` is not injected. */
	groupOptions?: AdminAccountsCheckboxOption[];
	error: string | null;
	passwordError: string | null;
};

export type AdminAccountsUserDeleteViewModel = AdminPageViewBase & {
	screen: "accountsUserDelete";
	id: string;
	username: string;
	label: string | null;
};

export type AdminAccountsGroupsListViewModel = AdminPageViewBase & {
	screen: "accountsGroupsList";
	rows: AdminAccountsGroupRow[];
	usersHref: string;
};

export type AdminAccountsGroupFormViewModel = AdminPageViewBase & {
	screen: "accountsGroupForm";
	mode: "new" | "edit";
	action: string;
	id?: string;
	values: { name: string };
	permissionOptions: AdminAccountsCheckboxOption[];
	unknownPermissions: string[];
	error: string | null;
};

export type AdminAccountsGroupDeleteViewModel = AdminPageViewBase & {
	screen: "accountsGroupDelete";
	id: string;
	name: string;
};

/** Every screen's view model, keyed by its `screen` discriminant. */
export type AdminViewModelMap = {
	dashboard: AdminDashboardViewModel;
	resourceList: AdminResourceListViewModel;
	resourceShow: AdminResourceShowViewModel;
	resourceForm: AdminResourceFormViewModel;
	resourceDelete: AdminResourceDeleteViewModel;
	resourceBulkDelete: AdminResourceBulkDeleteViewModel;
	login: AdminLoginViewModel;
	totp: AdminTotpViewModel;
	jobs: AdminJobsViewModel;
	settings: AdminSettingsViewModel;
	audit: AdminAuditViewModel;
	accountsUsersList: AdminAccountsUsersListViewModel;
	accountsUserForm: AdminAccountsUserFormViewModel;
	accountsUserDelete: AdminAccountsUserDeleteViewModel;
	accountsGroupsList: AdminAccountsGroupsListViewModel;
	accountsGroupForm: AdminAccountsGroupFormViewModel;
	accountsGroupDelete: AdminAccountsGroupDeleteViewModel;
};

/** A screen name (`AdminViewModel["screen"]`). */
export type AdminScreen = keyof AdminViewModelMap;

/** The view model of any screen. Narrow it with `screen`. */
export type AdminViewModel = AdminViewModelMap[AdminScreen];
