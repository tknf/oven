/**
 * Dialect-independent parts of `SQLiteAdminAccounts`, `PgAdminAccounts`, and
 * `MySqlAdminAccounts`: constants, input normalization, the reserved column
 * names, the row shapes read off the generic table, and password validation.
 * The dialect files keep only what differs per dialect (the Drizzle column
 * types, the queries, and how each driver reports affected rows), so a fix to
 * shared behavior is made once here instead of three times.
 *
 * Internal: not exported from `@tknf/oven/admin`.
 */

/** Default lower bound on password length (overridable via the accounts option `minPasswordLength`). */
export const DEFAULT_MIN_PASSWORD_LENGTH = 8;

/**
 * Hard upper bound on password length. PBKDF2 preprocesses the whole input
 * before iterating, so accepting unbounded input would let a client burn server
 * CPU with megabyte-sized "passwords"; 1024 characters is far beyond any real
 * passphrase while keeping the preprocessing cost bounded.
 */
export const MAX_PASSWORD_LENGTH = 1024;

/** Default number of rows returned by `listUsers` when `limit` is not specified. */
export const DEFAULT_LIST_LIMIT = 50;

/** Salt and hash segments of the fallback dummy hash; see each class's `dummyPasswordHash`. */
export const DUMMY_SALT_AND_HASH =
	"AAAAAAAAAAAAAAAAAAAAAA==$AAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA=";

/**
 * Normalizes a username (trim + lowercase). Applied at the service boundary in
 * `createUser`/`findByUsername`/`authenticate`/`updateUser`; see the module
 * JSDoc of `sqlite_admin_accounts.ts` for the cross-dialect rationale.
 */
export const normalizeUsername = (username: string): string => username.trim().toLowerCase();

/**
 * Escapes LIKE pattern wildcard characters (`%`/`_`) and the escape character
 * itself (`\`) so user input in `listUsers`/`count` cannot widen the match
 * scope. Same convention as the admin panel's search (`AdminResource#searchWhere`);
 * duplicated locally so the accounts service does not depend on `AdminResource`.
 */
export const escapeLikePattern = (value: string): string =>
	value.replace(/[\\%_]/g, (char) => `\\${char}`);

/**
 * Column keys owned and managed by the accounts service. They are excluded
 * from the extra-column input types (`*AdminUserExtraInput`) and stripped from
 * extra input at runtime (`sanitizeExtraColumns`), so callers can never smuggle
 * e.g. a `passwordHash` through the extension mechanism. `failedAttempts`/
 * `lockedUntil` are reserved even though they are optional columns: when a
 * table has them, only `authenticate` and `unlockUser` may write them.
 * `totpSecret`/`totpEnabledAt`/`totpLastUsedStep` are the same kind of optional
 * reservation: when present, only `beginTotpEnrollment`/`confirmTotpEnrollment`/
 * `verifyTotp`/`disableTotp` may write them.
 */
export type ReservedAdminUserColumnKey =
	| "id"
	| "username"
	| "passwordHash"
	| "label"
	| "isActive"
	| "isSuperuser"
	| "permissions"
	| "lastLoginAt"
	| "createdAt"
	| "updatedAt"
	| "failedAttempts"
	| "lockedUntil"
	| "totpSecret"
	| "totpEnabledAt"
	| "totpLastUsedStep";

/** Runtime counterpart of `ReservedAdminUserColumnKey`, used to strip reserved keys from extra-column input. */
const RESERVED_ADMIN_USER_COLUMN_KEYS: ReadonlySet<string> = new Set([
	"id",
	"username",
	"passwordHash",
	"label",
	"isActive",
	"isSuperuser",
	"permissions",
	"lastLoginAt",
	"createdAt",
	"updatedAt",
	"failedAttempts",
	"lockedUntil",
	"totpSecret",
	"totpEnabledAt",
	"totpLastUsedStep",
] satisfies ReservedAdminUserColumnKey[]);

/**
 * The contract-guaranteed base columns of an admin user row, with their
 * concrete data types. Used internally to read fields off rows of the generic
 * table (see each class's `baseRow`).
 */
export type AdminUserBaseRow = {
	id: string;
	username: string;
	passwordHash: string;
	label: string | null;
	isActive: boolean;
	isSuperuser: boolean;
	permissions: string;
	lastLoginAt: number | null;
	createdAt: number;
	updatedAt: number;
};

/** The lockout columns' concrete data types, read off a row the same way as `AdminUserBaseRow`. */
export type AdminUserLockoutBaseRow = {
	failedAttempts: number;
	lockedUntil: number | null;
};

/** The TOTP columns' concrete data types, read off a row the same way as `AdminUserBaseRow`. */
export type AdminUserTotpBaseRow = {
	totpSecret: string | null;
	totpEnabledAt: number | null;
	totpLastUsedStep: number | null;
};

/**
 * Copies extra-column input into a fresh record, dropping any reserved key.
 * The type level already excludes reserved keys (each dialect's
 * `*AdminUserExtraInput`), so this is a runtime backstop for callers that
 * bypass the types.
 */
export const sanitizeExtraColumns = (extras: object): Record<string, unknown> => {
	/**
	 * `extras` arrives as a rest-destructured generic remainder, which TypeScript
	 * does not relate to an index signature; the contract's tables are plain
	 * column-value records, so `as` is used only here to read keys generically.
	 */
	const source = extras as Record<string, unknown>;
	const sanitized: Record<string, unknown> = {};
	for (const key of Object.keys(source)) {
		if (!RESERVED_ADMIN_USER_COLUMN_KEYS.has(key)) {
			sanitized[key] = source[key];
		}
	}
	return sanitized;
};

/**
 * Throws when `password` is shorter than `minLength` or longer than
 * `MAX_PASSWORD_LENGTH`. `owner` (the class name) prefixes the message.
 */
export const assertPasswordLength = (owner: string, password: string, minLength: number): void => {
	if (password.length < minLength) {
		throw new Error(`${owner}: password must be at least ${minLength} characters`);
	}
	if (password.length > MAX_PASSWORD_LENGTH) {
		throw new Error(`${owner}: password must be at most ${MAX_PASSWORD_LENGTH} characters`);
	}
};
