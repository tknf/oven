import { Logger, type LogFields, type LoggerOptions } from "./logger.js";

/**
 * `Logger` implementation that emits nothing. Intended for use as a placeholder in tests or
 * when no logger has been configured (so APIs requiring a `Logger` don't need null checks).
 * It writes nothing, so `redact` defaults to `false` and never triggers the unset-`redact`
 * warning.
 */
export class NullLogger extends Logger {
	constructor(fields: LogFields = {}, options: LoggerOptions = {}) {
		super(fields, { redact: false, ...options });
	}

	child(fields: LogFields): NullLogger {
		return new NullLogger({ ...this.fields, ...fields }, this.options);
	}

	protected write(): void {
		// No-op.
	}
}
