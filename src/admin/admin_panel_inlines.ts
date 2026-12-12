/**
 * Module-level helpers of `AdminPanel` (`admin_panel.tsx`), split out by feature. Internal:
 * not exported from `@tknf/oven/admin`.
 */
import { eq, getTableColumns } from "drizzle-orm";
import type { FormInput, FormInputValue, FormResult } from "../form/form.js";
import type { AdminInline, AdminResource } from "./admin_resource.js";
import type { AdminInlineGroup, AdminInlineGroupRow } from "./admin_resource_form_view.js";
import { stringify } from "./admin_panel_rows.js";

/**
 * Prepends `${prefix}-` to every key of `input`. `Form#bind({ prefix, values })`
 * looks up `values` by the already-prefixed key (matching how the browser
 * submits a prefixed form; see `form.ts`'s "prefix round trip" JSDoc), but
 * `Form#toInput(row)` returns raw (unprefixed) keys, so an inline row's
 * prefilled values must be re-keyed through this before being passed to `bind`.
 */
export const prefixFormInput = (input: FormInput, prefix: string): FormInput =>
	Object.fromEntries(Object.entries(input).map(([key, value]) => [`${prefix}-${key}`, value]));

/**
 * Builds the `AdminInlineGroup[]` (`admin_resource_form_view.tsx`) for `target`'s
 * create/edit form, one group per `target.inlines()` entry. Passing `parentId`
 * (the edit form's row id) fetches the existing children via
 * `inline.model.listPage`, matched against `inline.foreignKey`, and renders one
 * bound row per child ahead of `inline.extra` (default `3`) blank rows; omitting
 * it (the new form, where there is no parent row yet) renders only blank rows.
 * Row field-name prefixes (`${key}-${index}`) and the `__pk`/`__total` markers
 * follow the convention documented on `AdminInline` — kept in lockstep with it
 * since a later step's submission handler depends on this exact naming.
 */
export const buildInlineGroups = async (
	target: AdminResource,
	parentId?: string,
): Promise<AdminInlineGroup[]> => {
	const inlines = target.inlines?.() ?? [];
	const groups: AdminInlineGroup[] = [];

	for (const inline of inlines) {
		const extra = inline.extra ?? 3;
		const foreignKeyColumn = getTableColumns(inline.table)[inline.foreignKey];
		if (!foreignKeyColumn) {
			throw new Error(
				`AdminResource "${target.key}": inlines() inline "${inline.key}" specified a nonexistent foreignKey column "${inline.foreignKey}"`,
			);
		}

		const children =
			parentId !== undefined
				? await inline.model.listPage({ where: eq(foreignKeyColumn, parentId), limit: 200 })
				: [];

		const rows: AdminInlineGroupRow[] = children.map((child, index) => {
			const prefix = `${inline.key}-${index}`;
			return {
				index,
				binding: inline
					.form()
					.bind({ prefix, values: prefixFormInput(inline.form().toInput(child), prefix) }),
				pk: stringify(child[inline.primaryKey]),
			};
		});
		for (let index = children.length; index < children.length + extra; index++) {
			rows.push({ index, binding: inline.form().bind({ prefix: `${inline.key}-${index}` }) });
		}

		groups.push({
			key: inline.key,
			label: inline.label,
			headers: inline
				.form()
				.bind()
				.visibleFields()
				.map((field) => field.label),
			rows,
			total: children.length + extra,
		});
	}

	return groups;
};

/**
 * Plan for one submitted inline row (`admin_panel.tsx`'s inline submission
 * handling; see the module JSDoc "Persisting inline child rows"). Built by
 * `planInlineRows` ahead of any write, so the parent write only happens once
 * every row (across every inline) is known to be either skippable, a
 * deletion, or a successful validation.
 */
export type InlineRowPlan = {
	/** 0-based row index within this inline, matching `${key}-${index}-*` field names. */
	index: number;
	/** The row's `${key}-${index}-__pk` value. Empty string for a not-yet-persisted row. */
	pk: string;
	/** Whether `${key}-${index}-__delete` was checked. */
	del: boolean;
	/** A wholly blank extra row (no pk, no field filled in) — not validated, created, updated, or deleted. */
	skip: boolean;
	/**
	 * The row's own `Form#validate` result. `null` when `skip` is `true` or when
	 * the row is a deletion of an existing row (`del && pk !== ""`), neither of
	 * which requires validation.
	 */
	result: FormResult<unknown> | null;
};

/** Upper bound on `${key}-__total` accepted from submitted inline forms. */
export const MAX_INLINE_ROWS = 1_000;

/**
 * Pre-indexes every row index under `${inlineKey}-<index>-<field>` that carries at
 * least one non-empty field value (excluding `__pk`/`__delete` markers) in a single
 * pass over `body`, avoiding O(total * bodyKeys) scanning in `planInlineRows`.
 */
export const nonEmptyInlineRowIndices = (inlineKey: string, body: FormInput): Set<number> => {
	const prefix = `${inlineKey}-`;
	const indices = new Set<number>();

	for (const [fieldKey, value] of Object.entries(body)) {
		if (!fieldKey.startsWith(prefix)) continue;
		const rest = fieldKey.slice(prefix.length);
		const sep = rest.indexOf("-");
		if (sep <= 0) continue;

		const indexStr = rest.slice(0, sep);
		const index = Number.parseInt(indexStr, 10);
		if (!Number.isInteger(index) || index < 0 || String(index) !== indexStr) continue;

		const suffix = rest.slice(sep + 1);
		if (suffix === "__pk" || suffix === "__delete") continue;

		const hasValue =
			(typeof value === "string" && value !== "") ||
			(Array.isArray(value) && value.some((item) => typeof item === "string" && item !== ""));
		if (hasValue) indices.add(index);
	}

	return indices;
};

/** Parses an inline group's `${key}-__total` hidden field, clamped to `[0, MAX_INLINE_ROWS]`. */
export const parseInlineTotal = (raw: FormInputValue): number => {
	const total = Number.parseInt(stringify(raw), 10);
	if (!Number.isInteger(total) || total <= 0) return 0;
	return Math.min(total, MAX_INLINE_ROWS);
};

/**
 * Plans every row of one submitted `AdminInline`, up to its clamped `${key}-__total`
 * count, following the fixed decision order documented on `InlineRowPlan`:
 * a wholly blank row is skipped before anything else is checked, then a
 * checked delete on an existing row is marked without validating, and every
 * remaining row (an existing row's edit, or a filled-in new row) is validated
 * through the child `Form`.
 */
export const planInlineRows = async (
	inline: AdminInline,
	body: FormInput,
): Promise<InlineRowPlan[]> => {
	const total = parseInlineTotal(body[`${inline.key}-__total`]);
	const nonEmptyIndices = nonEmptyInlineRowIndices(inline.key, body);
	const rows: InlineRowPlan[] = [];

	for (let index = 0; index < total; index++) {
		const prefix = `${inline.key}-${index}`;
		const pk = stringify(body[`${prefix}-__pk`] ?? "");
		const del = body[`${prefix}-__delete`] !== undefined;

		if (pk === "" && !nonEmptyIndices.has(index)) {
			rows.push({ index, pk, del, skip: true, result: null });
			continue;
		}
		if (del && pk !== "") {
			rows.push({ index, pk, del, skip: false, result: null });
			continue;
		}

		const result = await inline.form().validate(body, { prefix });
		rows.push({ index, pk, del, skip: false, result });
	}

	return rows;
};

/** Plans every inline row of every `target.inlines()` entry, keyed by `AdminInline#key`. */
export const planAllInlineRows = async (
	target: AdminResource,
	body: FormInput,
): Promise<Map<string, InlineRowPlan[]>> => {
	const plans = new Map<string, InlineRowPlan[]>();
	for (const inline of target.inlines?.() ?? []) {
		plans.set(inline.key, await planInlineRows(inline, body));
	}
	return plans;
};

/** Whether `row` requires no write-blocking action: it's skippable, a validation-free deletion, or a successful validation. */
export const inlineRowIsValid = (row: InlineRowPlan): boolean =>
	row.skip || (row.del && row.pk !== "") || (row.result?.ok ?? false);

/** Whether every planned row across every inline in `plans` is valid (see `inlineRowIsValid`). */
export const allInlineRowsValid = (plans: Map<string, InlineRowPlan[]>): boolean =>
	[...plans.values()].every((rows) => rows.every(inlineRowIsValid));

/**
 * Rebuilds `AdminInlineGroup[]` for a 422 re-render, straight from the
 * submitted `body` and its `plans` (`planAllInlineRows`) rather than from the
 * DB (the write hasn't happened yet). `values: body` works as-is because
 * `body`'s keys are already prefixed with `${key}-${index}-` (the exact shape
 * `Form#bind({ prefix, values })` expects), unlike `buildInlineGroups`'s
 * DB-sourced rows which need `prefixFormInput` first.
 */
export const buildInlineGroupsFromBody = (
	target: AdminResource,
	body: FormInput,
	plans: Map<string, InlineRowPlan[]>,
): AdminInlineGroup[] => {
	const groups: AdminInlineGroup[] = [];

	for (const inline of target.inlines?.() ?? []) {
		const rows = plans.get(inline.key) ?? [];
		groups.push({
			key: inline.key,
			label: inline.label,
			headers: inline
				.form()
				.bind()
				.visibleFields()
				.map((field) => field.label),
			rows: rows.map((row) => {
				const prefix = `${inline.key}-${row.index}`;
				const errors = row.result && !row.result.ok ? row.result.errors : [];
				return {
					index: row.index,
					binding: inline.form().bind({ prefix, errors, values: body }),
					pk: row.pk !== "" ? row.pk : undefined,
				};
			}),
			total: rows.length,
		});
	}

	return groups;
};

/**
 * Whether every existing child row referenced in `plans` (a row carrying a
 * `${key}-${index}-__pk`) belongs to `parentId`. The `__pk` values come from
 * the request body, so without this check an operator allowed to edit one
 * parent could update or delete another parent's children through it. On
 * create there is no parent row yet (`parentId` is `undefined`), so any
 * submitted `__pk` is rejected. Called before any write.
 */
export const inlineRowsBelongTo = async (
	target: AdminResource,
	plans: Map<string, InlineRowPlan[]>,
	parentId: string | undefined,
): Promise<boolean> => {
	for (const inline of target.inlines?.() ?? []) {
		for (const row of plans.get(inline.key) ?? []) {
			if (row.pk === "") continue;
			if (parentId === undefined) return false;
			const child = await inline.model.retrieve(row.pk);
			if (!child || stringify(child[inline.foreignKey]) !== parentId) return false;
		}
	}
	return true;
};

/**
 * Returns a shallow copy of `value` with `foreignKey` set to `parentId`, if
 * `value` is an object. Applied to every created and updated inline child
 * row, so a child `Form#schema()` that also accepts the foreign key column
 * can neither attach a new row to, nor move an existing row to, another
 * parent.
 */
export const withForeignKey = (value: unknown, foreignKey: string, parentId: string): unknown => {
	if (typeof value !== "object" || value === null) return value;
	return { ...value, [foreignKey]: parentId };
};

/**
 * Persists every planned inline row (`planAllInlineRows`) against `parentId`,
 * one `AdminModel` call per row, in declaration order — sequentially, not in
 * a transaction (see the module JSDoc "Persisting inline child rows": admin
 * has no cross-table transaction primitive to use here). Only called once the
 * caller has confirmed `allInlineRowsValid(plans)`, so `!row.result.ok` is not
 * expected to occur; such a row is defensively skipped rather than persisted
 * with unvalidated data.
 */
export const persistInlineRows = async (
	target: AdminResource,
	plans: Map<string, InlineRowPlan[]>,
	parentId: string,
): Promise<void> => {
	for (const inline of target.inlines?.() ?? []) {
		for (const row of plans.get(inline.key) ?? []) {
			if (row.skip) continue;
			if (row.del && row.pk !== "") {
				await inline.model.delete(row.pk);
				continue;
			}
			if (!row.result || !row.result.ok) continue;

			if (row.pk !== "") {
				await inline.model.update(
					row.pk,
					withForeignKey(row.result.value, inline.foreignKey, parentId),
				);
			} else {
				await inline.model.create(withForeignKey(row.result.value, inline.foreignKey, parentId));
			}
		}
	}
};
