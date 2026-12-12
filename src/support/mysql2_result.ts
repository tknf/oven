/**
 * The mysql2 driver's `update`/`delete` result shape, read by every MySQL adapter that
 * needs the affected-row count. Internal: not exported from `@tknf/oven/support`.
 */

/** Shape of a mysql2 `update`/`delete` result (`[ResultSetHeader, FieldPacket[]]`). */
export type MySql2StyleResult = readonly [{ affectedRows: number }, ...unknown[]];

/** Whether `value` has the mysql2 result shape (a first element with a numeric `affectedRows`). */
export const isMySql2StyleResult = (value: unknown): value is MySql2StyleResult =>
	Array.isArray(value) &&
	value.length > 0 &&
	typeof value[0] === "object" &&
	value[0] !== null &&
	"affectedRows" in value[0] &&
	typeof value[0].affectedRows === "number";
