/**
 * Declarations shared by `{SQLite,Pg,MySql}AdminGroups`, identical in every dialect.
 * Internal: not exported from the package entry points.
 */

/**
 * Normalizes a group name (trim only — group names are NOT lowercased, unlike
 * usernames; see the module JSDoc for the asymmetry). Applied at the service
 * boundary in `createGroup`/`updateGroup`/`findByName`.
 */
export const normalizeGroupName = (name: string): string => name.trim();

/**
 * The contract-guaranteed base columns of a group row, with their concrete
 * data types. Used internally to read fields off rows of the generic table
 * (see `baseRow`).
 */
export type AdminGroupBaseRow = {
	id: string;
	name: string;
	permissions: string;
	createdAt: number;
	updatedAt: number;
};
