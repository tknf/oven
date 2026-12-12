/**
 * Module-level helpers of `AdminPanel` (`admin_panel.tsx`), split out by feature. Internal:
 * not exported from `@tknf/oven/admin`.
 */
import { adminResourcePathFor } from "./admin_routes.js";
import { and, gte, lt } from "drizzle-orm";
import type { Column, SQL } from "drizzle-orm";
import type { AdminT } from "./admin_catalog.js";
import type { AdminResource } from "./admin_resource.js";
import type {
	AdminDateHierarchyItem,
	AdminDateHierarchyNav,
	AdminResourceSort,
} from "./admin_resource_list_view.js";

/** Number of items per page in the resource list. */
export const PAGE_SIZE = 20;

/**
 * Upper bound on how many rows `GET /resources/<key>/export.csv`
 * (`wireResources`) fetches in a single response. The export has no page
 * boundary of its own — unlike the list screen's `AdminModel#listPage`
 * pagination, it is never paginated — so without a bound, exporting a
 * resource with an unusually large row count would build an unbounded
 * response body in memory. Rows beyond this bound are silently omitted, not
 * paginated or reported as truncated: a deliberate, documented worst-case
 * size cap (see `docs/admin.md`'s CSV export section), not an attempt at
 * unlimited export.
 */
export const EXPORT_MAX_ROWS = 10_000;

/**
 * Parses the list screen's `?o=` sort query into a display column index +
 * direction (`?o=<i>` ascending,
 * `?o=-<i>` descending; `i` indexes `AdminResource#columns()`, the same order
 * the list table's headers render in). Returns `null` for a missing,
 * non-numeric, or out-of-range value, so the caller falls back to its own
 * default order rather than passing a bogus column index to `listPage`.
 */
export const parseSort = (raw: string | undefined, columnCount: number): AdminResourceSort => {
	if (!raw) return null;

	const direction = raw.startsWith("-") ? "desc" : "asc";
	const index = Number.parseInt(direction === "desc" ? raw.slice(1) : raw, 10);
	if (!Number.isInteger(index) || index < 0 || index >= columnCount) return null;

	return { index, direction };
};

/** Parses the list screen's `?p=` page query (0-based). Clamps anything invalid or negative to `0`. */
export const parsePage = (raw: string | undefined): number => {
	const page = Number.parseInt(raw ?? "0", 10);
	return Number.isInteger(page) && page > 0 ? page : 0;
};

/**
 * Combines zero or more optional `WHERE` clauses with `AND`, skipping the
 * `undefined` ones. Returns `undefined` when nothing remains (no narrowing),
 * the single clause unwrapped when only one remains, or an `and(...)` of
 * every remaining clause otherwise.
 */
export const combineWhere = (...conditions: (SQL | undefined)[]): SQL | undefined => {
	const defined = conditions.filter((value): value is SQL => value !== undefined);
	if (defined.length === 0) return undefined;
	return defined.length === 1 ? defined[0] : and(...defined);
};

/**
 * Builds the list screen's "Export CSV" link (`AdminResourceListViewProps.exportHref`)
 * from `currentQuery` (`c.req.query()`), dropping only `?p=` (pagination). Every
 * other current query param — search (`q`), each active filter, sort (`o`), and
 * date-hierarchy drilldown (`dhy`/`dhm`/`dhd`) — is carried over as-is, so the link
 * reproduces exactly the same `q`/filter/date-hierarchy/`o` state the export route
 * (`GET /resources/<key>/export.csv`) re-derives from those same param names; the
 * export itself is never paginated (see `EXPORT_MAX_ROWS`), hence dropping `p`.
 */
export const buildExportHref = (
	basePath: string,
	resourceKey: string,
	currentQuery: Record<string, string | undefined>,
): string => {
	const params = new URLSearchParams();
	for (const [name, value] of Object.entries(currentQuery)) {
		if (value !== undefined && name !== "p") params.append(name, value);
	}
	const qs = params.toString();
	const base = adminResourcePathFor(basePath, resourceKey, "export");
	return qs ? `${base}?${qs}` : base;
};

/**
 * The list screen's `?dhy=`/`?dhm=`/`?dhd=` drilldown query, parsed down to
 * the deepest **valid** level: an out-of-range or non-numeric deeper value is
 * dropped rather than rejecting the whole query (e.g. a valid year with a
 * bogus month yields `{ year }`, not `{}`).
 */
export type DateHierarchyQuery = { year?: number; month?: number; day?: number };

/** Number of days in `year`-`month` (1-based month), via `Date.UTC`'s day-0-of-next-month trick. */
export const daysInMonth = (year: number, month: number): number =>
	new Date(Date.UTC(year, month, 0)).getUTCDate();

/** Parses the list screen's date-hierarchy drilldown query from its raw `?dhy=`/`?dhm=`/`?dhd=` string values. */
export const parseDateHierarchyQuery = (
	rawYear: string | undefined,
	rawMonth: string | undefined,
	rawDay: string | undefined,
): DateHierarchyQuery => {
	const year = Number.parseInt(rawYear ?? "", 10);
	if (!Number.isInteger(year)) return {};

	const month = Number.parseInt(rawMonth ?? "", 10);
	if (!Number.isInteger(month) || month < 1 || month > 12) return { year };

	const day = Number.parseInt(rawDay ?? "", 10);
	if (!Number.isInteger(day) || day < 1 || day > daysInMonth(year, month)) return { year, month };

	return { year, month, day };
};

/**
 * Builds the `WHERE` clause narrowing `column` (an integer epoch-millisecond
 * date column) to the period described by `query` (inclusive start,
 * exclusive end, UTC calendar). `undefined` when no year is selected (no
 * narrowing at all).
 */
export const dateHierarchyPeriodWhere = (
	column: Column,
	query: DateHierarchyQuery,
): SQL | undefined => {
	const { year, month, day } = query;
	if (year === undefined) return undefined;

	if (month === undefined) {
		return and(gte(column, Date.UTC(year, 0, 1)), lt(column, Date.UTC(year + 1, 0, 1)));
	}
	if (day === undefined) {
		return and(gte(column, Date.UTC(year, month - 1, 1)), lt(column, Date.UTC(year, month, 1)));
	}
	return and(
		gte(column, Date.UTC(year, month - 1, day)),
		lt(column, Date.UTC(year, month - 1, day + 1)),
	);
};

/**
 * Builds one date-hierarchy nav link: preserves the current search `query`
 * and `activeFilters`, sets `?dhy=`/`?dhm=`/`?dhd=` from `dh`, and always
 * resets pagination (`?p=` is dropped), same "changing scope returns to page
 * 0" convention as `buildListUrl` in `admin_resource_list_view.tsx`. Passing
 * an empty `dh` clears every `dh*` param (the "back to all periods" link).
 */
export const buildDateHierarchyHref = (
	basePath: string,
	resourceKey: string,
	query: string,
	activeFilters: Record<string, string | undefined>,
	dh: DateHierarchyQuery,
): string => {
	const params = new URLSearchParams();
	if (query) params.set("q", query);
	for (const [column, value] of Object.entries(activeFilters)) {
		if (value) params.set(column, value);
	}
	if (dh.year !== undefined) params.set("dhy", String(dh.year));
	if (dh.month !== undefined) params.set("dhm", String(dh.month));
	if (dh.day !== undefined) params.set("dhd", String(dh.day));

	const qs = params.toString();
	const base = adminResourcePathFor(basePath, resourceKey, "index");
	return qs ? `${base}?${qs}` : base;
};

/** Localized long month name for `year`-`month` (1-based), via `Intl.DateTimeFormat`. */
export const dateHierarchyMonthLabel = (lang: string, year: number, month: number): string =>
	new Intl.DateTimeFormat(lang, { month: "long", timeZone: "UTC" }).format(
		new Date(Date.UTC(year, month - 1, 1)),
	);

/**
 * Builds the list screen's date-hierarchy nav (`AdminDateHierarchyNav`) one
 * level at a time (year -> month -> day), following how far `dhQuery` has
 * drilled down. `baseWhere` is the search/filter `WHERE` clause **without**
 * the date period narrowing, so the enumerated years/months/days reflect the
 * full search/filter scope rather than just the currently selected period.
 *
 * `dhColumn`'s min/max value is found via two `AdminModel#listPage` calls
 * (`orderBy`+`limit: 1`, ascending and descending) rather than a dedicated
 * aggregation query (no new `AdminModel` method is introduced for this).
 * Every year/month/day between min and max is enumerated, not only periods
 * that actually contain rows — a deliberate simplification documented on
 * `AdminResource#dateHierarchy`; a selected period can render an empty list.
 * Returns `undefined` when there is no row to anchor min/max on.
 */
export const buildDateHierarchyNav = async (
	target: AdminResource,
	dhColumnName: string,
	dhColumn: Column,
	baseWhere: SQL | undefined,
	dhQuery: DateHierarchyQuery,
	basePath: string,
	resourceKey: string,
	searchQuery: string,
	activeFilters: Record<string, string | undefined>,
	lang: string,
	t: AdminT,
): Promise<AdminDateHierarchyNav | undefined> => {
	const [[earliest], [latest]] = await Promise.all([
		target.model.listPage({
			where: baseWhere,
			orderBy: [{ column: dhColumn, direction: "asc" }],
			limit: 1,
		}),
		target.model.listPage({
			where: baseWhere,
			orderBy: [{ column: dhColumn, direction: "desc" }],
			limit: 1,
		}),
	]);
	if (!earliest || !latest) return undefined;

	const minMs = Number(earliest[dhColumnName]);
	const maxMs = Number(latest[dhColumnName]);
	if (!Number.isFinite(minMs) || !Number.isFinite(maxMs)) return undefined;

	const href = (dh: DateHierarchyQuery) =>
		buildDateHierarchyHref(basePath, resourceKey, searchQuery, activeFilters, dh);

	if (dhQuery.year === undefined) {
		const minYear = new Date(minMs).getUTCFullYear();
		const maxYear = new Date(maxMs).getUTCFullYear();
		const items: AdminDateHierarchyItem[] = [];
		for (let year = minYear; year <= maxYear; year++) {
			items.push({ label: String(year), href: href({ year }) });
		}
		return { items };
	}

	const { year } = dhQuery;
	if (dhQuery.month === undefined) {
		const items: AdminDateHierarchyItem[] = [];
		for (let month = 1; month <= 12; month++) {
			items.push({
				label: dateHierarchyMonthLabel(lang, year, month),
				href: href({ year, month }),
			});
		}
		return { back: { label: t("dateHierarchy.all"), href: href({}) }, items };
	}

	const { month } = dhQuery;
	if (dhQuery.day === undefined) {
		const items: AdminDateHierarchyItem[] = [];
		for (let day = 1; day <= daysInMonth(year, month); day++) {
			items.push({ label: String(day), href: href({ year, month, day }) });
		}
		return { back: { label: String(year), href: href({ year }) }, items };
	}

	return {
		back: { label: dateHierarchyMonthLabel(lang, year, month), href: href({ year, month }) },
		items: [],
		current: String(dhQuery.day),
	};
};
