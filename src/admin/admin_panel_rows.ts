/**
 * Module-level helpers of `AdminPanel` (`admin_panel.tsx`), split out by feature. Internal:
 * not exported from `@tknf/oven/admin`.
 */
import type { AdminCellValue, AdminResourceRowView } from "./admin_view_models.js";
import type { AdminAuditRow, AdminJobRow } from "./admin_types.js";

/**
 * Returns a shallow copy of `value` with `key` removed, if `value` is an object.
 * Non-objects are returned as-is. Used by the update handler so that, even if a
 * primary key column ends up in the validated value, the row's identity (the `id`
 * from the URL) is not overwritten (because `SQLiteModel#update` etc. unconditionally
 * `.set()`s `patch`).
 */
export const withoutKey = (value: unknown, key: string): unknown => {
	if (typeof value !== "object" || value === null) return value;
	const rest: Record<string, unknown> = {};
	for (const [k, v] of Object.entries(value)) {
		if (k !== key) rest[k] = v;
	}
	return rest;
};

/**
 * Converts an unknown value to a string. Since `String(unknown)` can produce
 * `"[object Object]"` when passed an object (as the lint rule `no-base-to-string`
 * flags), only string/number/bigint are converted; anything else (object,
 * undefined, etc.) becomes an empty string.
 */
export const stringify = (value: unknown): string => {
	if (typeof value === "string") return value;
	if (typeof value === "number" || typeof value === "bigint") return String(value);
	return "";
};

/**
 * Normalizes one cell value into an `AdminCellValue` (see its JSDoc). Every
 * built-in view renders the result exactly as it rendered the raw value.
 */
export const toCellValue = (value: unknown): AdminCellValue => {
	if (typeof value === "string" || typeof value === "number" || typeof value === "boolean") {
		return value;
	}
	if (typeof value === "bigint") return String(value);
	return null;
};

/**
 * Projects one resource row onto its display columns and its primary key
 * (`AdminResourceRowView`), so a column hidden with `exclude()`, or any other
 * column of the table, never reaches a view model.
 */
export const toResourceRowView = (
	row: Record<string, unknown>,
	columns: readonly string[],
	primaryKey: string,
): AdminResourceRowView => {
	const values: Record<string, AdminCellValue> = {};
	for (const name of columns) values[name] = toCellValue(row[name]);
	return { id: stringify(row[primaryKey]), values };
};

/**
 * Normalizes the loosely-typed return of `AdminJobsConsole#listPending`/`listFailed`
 * (`Record<string, unknown>[]`; the real class is loosely typed via `AnySQLiteColumn`)
 * into a display-ready `AdminJobRow`. Since drizzle's `.select()` returns JS property
 * names (camelCase), it is referenced via `runAt`/`failedAt`/`lastError`.
 */
export const toJobRow = (row: Record<string, unknown>): AdminJobRow => ({
	id: stringify(row.id),
	name: stringify(row.name),
	priority: Number(row.priority ?? 0),
	runAt: Number(row.runAt ?? 0),
	attempts: Number(row.attempts ?? 0),
	failedAt: row.failedAt == null ? null : Number(row.failedAt),
	lastError: row.lastError == null ? null : stringify(row.lastError),
});

/**
 * Normalizes the loosely-typed return of `AdminAuditLog#list`
 * (`Record<string, unknown>[]`) into a display-ready `AdminAuditRow`. Same reason
 * and same convention as `toJobRow`.
 */
export const toAuditRow = (row: Record<string, unknown>): AdminAuditRow => ({
	id: stringify(row.id),
	actor: stringify(row.actor),
	action: stringify(row.action),
	target: stringify(row.target),
	changes: row.changes == null ? null : stringify(row.changes),
	createdAt: Number(row.createdAt ?? 0),
});
