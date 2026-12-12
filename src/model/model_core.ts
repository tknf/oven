/**
 * Declarations shared by `SQLiteModel`, `PgModel`, and `MySqlModel`, identical in every dialect.
 * Internal: not exported from the package entry points.
 */

/** Column names that the model classes manage automatically, when the table actually has them. */
export type AutoManagedKey = "id" | "createdAt" | "updatedAt";

/**
 * Default upper bound on the number of values accepted by `listIn`/`groupedIn`/
 * `retrieveMany` (methods that pass a set of values to an `IN` clause). Chosen with
 * SQLite's bound-parameter limit in mind (`SQLITE_MAX_VARIABLE_NUMBER`, which varies by
 * version/build but is roughly 999-32766), while staying large enough not to break
 * existing call sites. Can be overridden via each model's third constructor argument.
 */
export const DEFAULT_MAX_IN_VALUES = 1000;
