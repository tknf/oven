/**
 * Cloudflare Email Sending adapter for `Mailer`. Takes a `SendEmail` binding
 * (a global type resolved by the host's `wrangler types` output, the same
 * pattern as `CloudflareKVStore` taking `KVNamespace`) via constructor
 * injection.
 *
 * `SendEmail.send()` has two overloads: one that takes a raw MIME
 * `EmailMessage` built via the `cloudflare:email` module, and one that takes
 * an `EmailMessageBuilder` of plain fields (`to`/`from`/`subject`/`text`/
 * `html`/`attachments`/...) and lets the binding compose the MIME itself.
 * This adapter always uses the latter (the builder form, which is
 * Cloudflare's documented, non-deprecated way to compose a message from
 * scratch). It avoids introducing raw MIME composition — new,
 * security-sensitive code this project doesn't otherwise need — and it keeps
 * this adapter importing nothing from `cloudflare:email`, so it can be
 * exercised by ordinary Node-based tests instead of requiring workerd.
 *
 * Cloudflare's `SendEmail` binding Base64-encodes `EmailAttachment.content` when
 * composing MIME (treating a plain `string` as raw content rather than
 * pre-encoded Base64, which would double-encode attachments). Therefore,
 * `CloudflareEmailMailer` always passes raw bytes (`Uint8Array`, satisfying
 * `ArrayBufferView`): `"base64"` attachments are decoded to bytes, and default
 * `"utf8"` attachments are encoded with `TextEncoder`. Every attachment is sent
 * with `disposition: "attachment"`, since `MailMessage` has no vocabulary for
 * inline attachments.
 */
import {
	assertNoMailHeaderInjection,
	Mailer,
	type MailAttachment,
	type MailMessage,
	normalizeMailAddresses,
} from "../mailer/mailer.js";

/** Decodes a standard Base64 string into raw bytes. */
const decodeBase64 = (value: string, filename: string): Uint8Array<ArrayBuffer> => {
	let binary: string;
	try {
		binary = atob(value);
	} catch (error) {
		throw new Error(`CloudflareEmailMailer: invalid base64 content for attachment "${filename}"`, {
			cause: error,
		});
	}
	const bytes = new Uint8Array(binary.length);
	for (let i = 0; i < binary.length; i += 1) {
		bytes[i] = binary.charCodeAt(i);
	}
	return bytes;
};

/**
 * Converts a `MailAttachment`'s `content` into raw bytes (`Uint8Array`) for
 * the binding. `"base64"`-encoded content is decoded into bytes; otherwise
 * (default `"utf8"`) the text is UTF-8 encoded via `TextEncoder`.
 */
const toAttachmentBytes = (attachment: MailAttachment): Uint8Array<ArrayBuffer> =>
	attachment.encoding === "base64"
		? decodeBase64(attachment.content, attachment.filename)
		: new TextEncoder().encode(attachment.content);

/** Converts `MailMessage.attachments` into the binding's `EmailAttachment[]` shape. */
const buildAttachments = (
	attachments: MailAttachment[] | undefined,
): EmailAttachment[] | undefined => {
	if (!attachments || attachments.length === 0) return undefined;

	return attachments.map((attachment) => ({
		disposition: "attachment",
		filename: attachment.filename,
		type: attachment.contentType,
		content: toAttachmentBytes(attachment),
	}));
};

/** `Mailer` implementation backed by a Cloudflare Email Sending (`SendEmail`) binding. */
export class CloudflareEmailMailer extends Mailer {
	constructor(private readonly binding: SendEmail) {
		super();
	}

	async send(message: MailMessage): Promise<void> {
		assertNoMailHeaderInjection(message);

		const cc = normalizeMailAddresses(message.cc);
		const bcc = normalizeMailAddresses(message.bcc);

		const builder: EmailMessageBuilder = {
			from: message.from,
			to: normalizeMailAddresses(message.to),
			...(cc.length > 0 ? { cc } : {}),
			...(bcc.length > 0 ? { bcc } : {}),
			subject: message.subject,
			text: message.textBody,
			...(message.htmlBody !== undefined ? { html: message.htmlBody } : {}),
			...(message.attachments !== undefined
				? { attachments: buildAttachments(message.attachments) }
				: {}),
		};

		await this.binding.send(builder);
	}
}
