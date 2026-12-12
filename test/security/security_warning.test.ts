/**
 * Verifies the shared security-warning path: one-time `console.warn` by default,
 * and a `SecurityWarningError` on every occurrence after
 * `setSecurityWarningMode("throw")`.
 */
import { afterEach, describe, expect, test, vi } from "vite-plus/test";
import { Logger, type LogFields } from "../../src/logging/logger.js";
import { MailPreviewHandler } from "../../src/mailer/mail_preview_handler.js";
import {
	getSecurityWarningMode,
	SecurityWarningError,
	setSecurityWarningMode,
} from "../../src/security/index.js";
import { warnInsecureCookieInProduction } from "../../src/support/cookie_security_warning.js";
import { warnWeakSecrets } from "../../src/support/secret_strength_warning.js";

class SilentLogger extends Logger {
	child(fields: LogFields): SilentLogger {
		return new SilentLogger({ ...this.fields, ...fields }, this.options);
	}

	protected write(): void {}
}

const captureError = (run: () => unknown): unknown => {
	try {
		run();
	} catch (error) {
		return error;
	}
	return undefined;
};

afterEach(() => {
	setSecurityWarningMode("warn");
	vi.restoreAllMocks();
});

describe("setSecurityWarningMode", () => {
	test("defaults to warn", () => {
		expect(getSecurityWarningMode()).toBe("warn");
	});

	test("warn mode logs once per scope and does not throw", () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);

		warnWeakSecrets(["short"], "security_warning:warn-mode");
		warnWeakSecrets(["short"], "security_warning:warn-mode");

		expect(warnSpy).toHaveBeenCalledTimes(1);
	});

	test("throw mode throws a SecurityWarningError with the code on every occurrence", () => {
		const warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
		setSecurityWarningMode("throw");

		for (let attempt = 0; attempt < 2; attempt++) {
			const error = captureError(() => warnWeakSecrets(["short"], "security_warning:throw-mode"));
			expect(error).toBeInstanceOf(SecurityWarningError);
			expect(error instanceof SecurityWarningError ? error.code : undefined).toBe("weak-secret");
		}
		expect(warnSpy).not.toHaveBeenCalled();
	});

	test("throw mode reports an unset cookie secure attribute outside production", () => {
		setSecurityWarningMode("throw");

		const error = captureError(() =>
			warnInsecureCookieInProduction(undefined, "security_warning:cookie"),
		);

		expect(error instanceof SecurityWarningError ? error.code : undefined).toBe(
			"cookie-secure-unset",
		);
		expect(() => warnInsecureCookieInProduction(false, "security_warning:cookie")).not.toThrow();
	});

	test("throw mode makes a Logger without redact fail at construction", () => {
		setSecurityWarningMode("throw");

		expect(() => new SilentLogger()).toThrow(SecurityWarningError);
		expect(() => new SilentLogger({}, { redact: true })).not.toThrow();
	});

	test("throw mode turns a request to MailPreviewHandler without authorize into a 500", async () => {
		setSecurityWarningMode("throw");
		const handler = new MailPreviewHandler({ previews: {} });

		const response = await handler.request("/");

		expect(response.status).toBe(500);
	});
});
