/**
 * Development mail preview.
 * A `Hono` subclass that takes an explicit table of "preview name →
 * factory returning a `MailMessage`" and exposes routes for listing and
 * viewing individual previews in the browser.
 *
 * The handler has no environment detection of its own: gate it with
 * `authorize` (a denied request gets `404`), and preferably also skip mounting
 * it in production. Example:
 * ```ts
 * app.route(
 *   "/dev/mails",
 *   new MailPreviewHandler({
 *     authorize: () => import.meta.env.DEV,
 *     previews: {
 *       welcome: () => ({ from: "no-reply@example.com", to: "test@example.com", subject: "Welcome", textBody: "..." }),
 *     },
 *   }),
 * );
 * ```
 * It only builds and returns a `MailMessage` and doesn't depend on any
 * particular mail implementation (`Mailer`/`MailTemplate`), so `deliver`
 * (actual sending) never happens here.
 */
import type { Context } from "hono";
import { Hono } from "hono";
import { reportSecurityWarning } from "../security/security_warning.js";
import type { MailMessage } from "./mailer.js";
import { normalizeMailAddresses } from "./mailer.js";

/** Factory producing the `MailMessage` for a single preview name. May be async (`Promise`). */
export type MailPreviewFactory = () => MailMessage | Promise<MailMessage>;

/** Constructor options for `MailPreviewHandler`. */
export type MailPreviewHandlerOptions = {
	/** Table of preview name → `MailMessage` factory. Keys become the URL path segments as-is. */
	previews: Record<string, MailPreviewFactory>;
	/**
	 * Decides whether a request may see the previews; a denied request gets
	 * `404 Not Found`, so the route does not reveal that it exists. Use it to
	 * enable the handler only in development (`() => import.meta.env.DEV`) or for
	 * authorized staff. Omitting it is deprecated: the handler then logs a
	 * one-time `console.warn`, and a future major release will require it.
	 */
	authorize?: (c: Context) => boolean | Promise<boolean>;
};

/** Escapes text embedded in a text node (only `&`, `<`, `>`; not for use in attribute values). */
const escapeHtmlText = (value: string): string =>
	value.replace(/&/g, "&amp;").replace(/</g, "&lt;").replace(/>/g, "&gt;");

/** Formats `to` (`string | string[]`) into a comma-separated string for display. */
const formatAddresses = (value: string | string[] | undefined): string =>
	normalizeMailAddresses(value).join(", ");

/** Simple subject/recipient meta info block prepended to the HTML preview body. */
const htmlMetaBlock = (message: MailMessage): string =>
	`<div style="border-bottom:1px solid #ccc;margin-bottom:1em;padding-bottom:0.5em">` +
	`<p>Subject: ${escapeHtmlText(message.subject)}</p>` +
	`<p>To: ${escapeHtmlText(formatAddresses(message.to))}</p>` +
	`</div>`;

/** Simple subject/recipient meta info line prepended to the text preview body. */
const textMetaBlock = (message: MailMessage): string =>
	`Subject: ${message.subject}\nTo: ${formatAddresses(message.to)}\n\n`;

/** `Hono` sub-app that exposes a listing and detail view for developer mail previews. */
export class MailPreviewHandler extends Hono {
	private readonly previews: Record<string, MailPreviewFactory>;
	private readonly authorize: MailPreviewHandlerOptions["authorize"];
	private authorizeMissingWarned = false;

	constructor(options: MailPreviewHandlerOptions) {
		super();
		this.previews = options.previews;
		this.authorize = options.authorize;
		this.register();
	}

	private register(): void {
		this.use(async (c, next) => {
			if (this.authorize === undefined) {
				if (
					reportSecurityWarning(
						"mail-preview-authorize-missing",
						"MailPreviewHandler has no authorize option, so anyone who can reach it sees the previews. Pass authorize (for example () => import.meta.env.DEV). A future major release will require it.",
						this.authorizeMissingWarned,
					)
				) {
					this.authorizeMissingWarned = true;
				}
				return next();
			}
			if (!(await this.authorize(c))) return c.notFound();
			return next();
		});

		this.get("/", (c) => {
			const names = Object.keys(this.previews);
			const items = names
				.map((name) => `<li><a href="${encodeURIComponent(name)}">${escapeHtmlText(name)}</a></li>`)
				.join("");

			return c.html(
				`<!doctype html><html><head><meta charset="utf-8"><title>Mail Previews</title></head>` +
					`<body><h1>Mail Previews</h1><ul>${items}</ul></body></html>`,
			);
		});

		this.get("/:name", async (c) => {
			const previews = this.previews;
			const name = c.req.param("name");
			if (!Object.hasOwn(previews, name)) return c.notFound();
			const factory = previews[name];

			const message = await factory();
			const showText = c.req.query("part") === "text";

			if (!showText && message.htmlBody) {
				return c.html(`${htmlMetaBlock(message)}${message.htmlBody}`);
			}

			return c.text(`${textMetaBlock(message)}${message.textBody}`);
		});
	}
}
