/**
 * Module-level helpers of `AdminPanel` (`admin_panel.tsx`), split out by feature. Internal:
 * not exported from `@tknf/oven/admin`.
 */
import { ADMIN_BUILTIN_PERMISSIONS, resourcePermissions } from "./admin_permissions.js";
import type { AdminResource } from "./admin_resource.js";
import type { AdminAccountsCheckboxOption } from "./admin_accounts_users_form_view.js";
import type { AdminAccountsGroupRow, AdminAccountsGroups } from "./admin_types.js";

/**
 * Every permission an accounts management UI may grant to a user or group:
 * the built-in non-resource permissions (`ADMIN_BUILTIN_PERMISSIONS`) plus
 * each wired resource's four action permissions (`resourcePermissions`). This
 * is deliberately the same enumeration a resource's own permission gate
 * checks against (`requiredPermission`), so a permission granted through the
 * accounts screen is guaranteed to be one the gate can actually match.
 */
export const knownAccountPermissions = (resources: AdminResource[]): string[] => {
	const permissions: string[] = [...ADMIN_BUILTIN_PERMISSIONS];
	for (const resource of resources) permissions.push(...resourcePermissions(resource.key));
	return permissions;
};

/**
 * Merges a user's or group's submitted permission checkboxes with its
 * previously-stored permission strings, for the accounts users/groups
 * create and update handlers (`wireAccounts`/`wireAccountsGroups`).
 * `submitted` is filtered down to `known` (a checkbox can only ever submit a
 * value that was rendered, but the body is untrusted input all the same);
 * `stored` entries absent from `known` (e.g. granted by an app no longer
 * wiring that resource) are preserved as `retainedUnknown` so saving the form
 * never silently drops a permission it has no checkbox to represent.
 * `nextPermissions` — the checked and retained-unknown permissions combined,
 * de-duplicated — is what a create/update handler writes back; a create
 * handler (no prior row) calls this with `stored: []`, so `retainedUnknown` is
 * always `[]` and `nextPermissions` is just the de-duplicated checked set.
 */
export const mergePermissionSelection = (
	known: string[],
	stored: string[],
	submitted: string[],
): { checkedPermissions: string[]; retainedUnknown: string[]; nextPermissions: string[] } => {
	const knownSet = new Set(known);
	const checkedPermissions = submitted.filter((permission) => knownSet.has(permission));
	const retainedUnknown = stored.filter((permission) => !knownSet.has(permission));
	const nextPermissions = [...new Set([...checkedPermissions, ...retainedUnknown])];
	return { checkedPermissions, retainedUnknown, nextPermissions };
};

/** Builds one checkbox option per `known` permission string, checked according to `checked`. */
export const buildPermissionOptions = (
	known: string[],
	checked: ReadonlySet<string>,
): AdminAccountsCheckboxOption[] =>
	known.map((permission) => ({
		value: permission,
		label: permission,
		checked: checked.has(permission),
	}));

/** Builds one checkbox option per group row, checked according to `memberOf` (a set of group ids). */
export const buildGroupOptions = (
	groups: AdminAccountsGroupRow[],
	memberOf: ReadonlySet<string>,
): AdminAccountsCheckboxOption[] =>
	groups.map((group) => ({ value: group.id, label: group.name, checked: memberOf.has(group.id) }));

/**
 * Fetches one group row by id, via `listGroups().find(...)` rather than a
 * dedicated retrieve method: `AdminAccountsGroups` (`admin_types.ts`)
 * deliberately exposes no single-group lookup, since the groups management
 * screen expects a small enough group count that scanning the full list is
 * acceptable.
 */
export const findGroup = async (
	groups: AdminAccountsGroups,
	id: string,
): Promise<AdminAccountsGroupRow | undefined> => {
	const rows = await groups.listGroups();
	return rows.find((row) => row.id === id);
};
