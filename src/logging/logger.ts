import { reportSecurityWarning } from "../security/security_warning.js";

/** Log level, corresponding to `console.debug`/`console.info`/`console.warn`/`console.error`. */
export type LogLevel = "debug" | "info" | "warn" | "error";

/** Additional fields for a structured log entry. Keys and values are free-form as long as the output backend can interpret them. */
export type LogFields = Record<string, unknown>;

/**
 * Default sensitive key names to mask when `redact` is `true` (substring match, case-insensitive).
 * Covers things like passwords, tokens, auth headers, and cookies whose values should never be
 * written to logs as-is.
 */
const DEFAULT_REDACT_KEYS = ["password", "token", "authorization", "cookie", "secret", "apikey"];

/** Placeholder string written in place of a masked value. */
const REDACTED_PLACEHOLDER = "[REDACTED]";

export type LoggerOptions = {
	/**
	 * Masking of sensitive fields. When `true`, the default key set (`DEFAULT_REDACT_KEYS`) is
	 * masked. When given a string array, those key names are masked instead (matched against
	 * field keys by substring, case-insensitive). Masking recurses into plain objects and arrays,
	 * so `{ request: { headers: { authorization } } }` is masked too.
	 *
	 * When unspecified, fields are emitted unmodified and the first logger constructed this way
	 * logs a one-time `console.warn`: omitting the option is deprecated, and a future major
	 * release will mask by default. Pass `false` to keep fields unmodified without the warning.
	 */
	redact?: boolean | string[];
};

/** Whether the deprecation warning for an unspecified `redact` was already logged. */
let redactUnsetWarned = false;

const isPlainObject = (value: unknown): value is Record<string, unknown> => {
	if (typeof value !== "object" || value === null) return false;
	const prototype: unknown = Object.getPrototypeOf(value);
	return prototype === Object.prototype || prototype === null;
};

/**
 * Returns a copy of `value` with the values of sensitive keys replaced, recursing into plain
 * objects and arrays. Class instances (`Error`, `Date`, ...) are kept as-is. A reference cycle
 * is replaced with `"[Circular]"`.
 */
const redactValue = (
	value: unknown,
	patterns: readonly string[],
	seen: WeakSet<object>,
): unknown => {
	if (Array.isArray(value)) {
		if (seen.has(value)) return "[Circular]";
		seen.add(value);
		const result = value.map((item) => redactValue(item, patterns, seen));
		seen.delete(value);
		return result;
	}
	if (!isPlainObject(value)) return value;
	if (seen.has(value)) return "[Circular]";
	seen.add(value);
	const result: Record<string, unknown> = {};
	for (const [key, item] of Object.entries(value)) {
		const isSensitive = patterns.some((pattern) => key.toLowerCase().includes(pattern));
		result[key] = isSensitive ? REDACTED_PLACEHOLDER : redactValue(item, patterns, seen);
	}
	seen.delete(value);
	return result;
};

/**
 * Abstract base for structured loggers, following the same single idiom (abstract base class +
 * inheritance) used by `Mailer`/`Storage`/`KeyValueStore`.
 *
 * The `fields` (bound fields) passed to the constructor are automatically merged into every log
 * entry subsequently emitted from this instance. `debug`/`info`/`warn`/`error` are all thin
 * wrappers that merge the bound fields with the call-site `fields` and delegate to the abstract
 * `write` method; the actual output mechanism (console, external logging service, etc.) is the
 * responsibility of the subclass implementing `write`.
 *
 * `child` is the contract for creating a new logger with per-request information (e.g. the
 * `requestId` issued by `hono/request-id`) added to the bound fields. IDs should not be generated
 * manually (the expectation is to use `hono/request-id`).
 *
 * `fields` are emitted unmodified by default. It is the caller's responsibility not to pass
 * sensitive values such as passwords, tokens, or Authorization headers, but `options.redact` can
 * be used to opt into masking (see `LoggerOptions`).
 *
 * @example
 * ```ts
 * const requestLogger = logger.child({ requestId: c.get("requestId") });
 * requestLogger.info("item created", { itemId });
 * ```
 */
export abstract class Logger {
	protected readonly fields: LogFields;
	protected readonly options: LoggerOptions;

	constructor(fields: LogFields = {}, options: LoggerOptions = {}) {
		this.fields = fields;
		this.options = options;
		if (
			options.redact === undefined &&
			reportSecurityWarning(
				"logger-redact-unset",
				`${this.constructor.name}: the redact option is not set, so log fields are written unmasked. Pass redact: true (or false to keep fields as they are). A future major release will mask by default.`,
				redactUnsetWarned,
			)
		) {
			redactUnsetWarned = true;
		}
	}

	debug(message: string, fields?: LogFields): void {
		this.write("debug", message, this.mergeFields(fields));
	}

	info(message: string, fields?: LogFields): void {
		this.write("info", message, this.mergeFields(fields));
	}

	warn(message: string, fields?: LogFields): void {
		this.write("warn", message, this.mergeFields(fields));
	}

	error(message: string, fields?: LogFields): void {
		this.write("error", message, this.mergeFields(fields));
	}

	/** Returns a new logger of the same type with `fields` merged into the bound fields. */
	abstract child(fields: LogFields): Logger;

	/** Performs the actual output. Receives the `level`, `message`, and merged `fields`. */
	protected abstract write(level: LogLevel, message: string, fields: LogFields): void;

	private mergeFields(fields?: LogFields): LogFields {
		const merged = fields ? { ...this.fields, ...fields } : this.fields;
		return this.redactSensitiveFields(merged);
	}

	/** Replaces the values of sensitive keys with `REDACTED_PLACEHOLDER`, but only when `options.redact` is enabled. */
	private redactSensitiveFields(fields: LogFields): LogFields {
		const { redact } = this.options;
		if (!redact) return fields;

		const patterns = (redact === true ? DEFAULT_REDACT_KEYS : redact).map((pattern) =>
			pattern.toLowerCase(),
		);
		const result: LogFields = {};
		const seen = new WeakSet<object>([fields]);
		for (const [key, value] of Object.entries(fields)) {
			const isSensitive = patterns.some((pattern) => key.toLowerCase().includes(pattern));
			result[key] = isSensitive ? REDACTED_PLACEHOLDER : redactValue(value, patterns, seen);
		}
		return result;
	}
}
