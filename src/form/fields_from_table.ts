/**
 * Derives form field declarations (`FieldDef`) from a Drizzle table, for a
 * `Form#fields()` that edits rows of that table (an admin resource form or an
 * app's own form). `@tknf/oven/admin` re-exports it.
 */
import { getTableColumns } from "drizzle-orm";
import type { Column, Table } from "drizzle-orm";
import type { FieldDef } from "./form.js";

/** Column names that `fieldsFromTable` excludes by default, as auto-managed columns. */
const DEFAULT_OMIT_COLUMN_NAMES: ReadonlySet<string> = new Set([
	"createdAt",
	"updatedAt",
	"lockVersion",
	"deletedAt",
]);

/** Derives the common part of a column (equivalent to `FieldDefBase`). */
const baseFieldFor = (column: Column): { label: string; required: boolean } => ({
	label: column.name,
	required: column.notNull,
});

/**
 * Builds a `FieldDef` for one non-overridden column, following the derivation
 * rules. Constructed via a per-widget union branch; no faking the union with `as`.
 */
const deriveFieldDef = (column: Column): FieldDef => {
	const base = baseFieldFor(column);

	if (Array.isArray(column.enumValues) && column.enumValues.length > 0) {
		return {
			...base,
			widget: "select",
			options: column.enumValues.map((value: string) => ({ value, label: value })),
		};
	}

	if (column.dataType === "boolean") {
		return { ...base, widget: "checkbox" };
	}

	if (column.dataType === "number" || column.dataType === "bigint") {
		return { ...base, widget: "input", type: "number" };
	}

	if (column.dataType === "date") {
		return { ...base, widget: "input", type: "datetime-local" };
	}

	return { ...base, widget: "input", type: "text" };
};

/**
 * Derives defaults for admin form `FieldDef`s from inspecting a Drizzle table
 * (`getTableColumns`). Intended to be spread into the app's admin `Form#fields()`
 * (individual overrides can also be written, e.g.
 * `{ ...fieldsFromTable(itemsTable), status: { label: "Status", ... } }`).
 *
 * - By default, columns with `column.primary` and columns named `createdAt`/
 *   `updatedAt`/`lockVersion`/`deletedAt` are not emitted (auto-managed columns
 *   should not be editable in the form). Column names in `options.omit` are also
 *   additionally excluded.
 * - If `options.overrides[columnName]` exists, its `FieldDef` is adopted as-is (a
 *   full replacement per column, not a partial merge — since `FieldDef` is a
 *   discriminated union, property-level merging would break the type), skipping
 *   derivation for that column. **Exclusion takes precedence**: default-excluded/
 *   `omit`-ted columns are not emitted even if they have overrides.
 */
export const fieldsFromTable = (
	table: Table,
	options?: { omit?: string[]; overrides?: Record<string, FieldDef> },
): Record<string, FieldDef> => {
	const omitted = new Set([...DEFAULT_OMIT_COLUMN_NAMES, ...(options?.omit ?? [])]);
	const overrides = options?.overrides ?? {};
	const tableColumns = getTableColumns(table);

	const result: Record<string, FieldDef> = {};
	for (const [name, column] of Object.entries(tableColumns)) {
		if (column.primary || omitted.has(name)) continue;
		result[name] = overrides[name] ?? deriveFieldDef(column);
	}
	return result;
};
