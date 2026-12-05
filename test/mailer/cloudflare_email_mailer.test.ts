/**
 * Verifies `CloudflareEmailMailer` (the `MailMessage` -> `EmailMessageBuilder`
 * mapping and the header-injection guard). The `SendEmail` binding is mimicked
 * with a minimal structural stub, so this runs under the node test project
 * without workerd.
 */
import { describe, expect, test, vi } from "vite-plus/test";
import { CloudflareEmailMailer } from "../../src/cloudflare/cloudflare_email_mailer.js";
import type { MailMessage } from "../../src/mailer/mailer.js";

/**
 * A single function type wide enough to satisfy both of `SendEmail.send`'s
 * overloads, so `vi.fn` can be assigned directly to `SendEmail`. This adapter
 * only ever calls the `EmailMessageBuilder` overload; callers narrow the
 * captured argument accordingly.
 */
type SendBuilder = (message: EmailMessage | EmailMessageBuilder) => Promise<EmailSendResult>;

/** A minimal stub satisfying `SendEmail`, returning the `send` mock itself (see queue.test.ts for why). */
const buildSendEmailStub = () => {
	const send = vi.fn<SendBuilder>(async () => ({ messageId: "test-id" }));
	const binding: SendEmail = { send };
	return { binding, send };
};

const buildMessage = (): MailMessage => ({
	from: "no-reply@example.com",
	to: "listener@example.com",
	subject: "Test subject",
	textBody: "Body",
});

describe("CloudflareEmailMailer", () => {
	test("maps from/to/subject/textBody onto the builder and calls binding.send once", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send(buildMessage());

		expect(send).toHaveBeenCalledTimes(1);
		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		expect(builder.from).toBe("no-reply@example.com");
		expect(builder.to).toEqual(["listener@example.com"]);
		expect(builder.subject).toBe("Test subject");
		expect(builder.text).toBe("Body");
	});

	test("htmlBody is mapped to builder.html when present", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send({ ...buildMessage(), htmlBody: "<p>Body</p>" });

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		expect(builder.html).toBe("<p>Body</p>");
	});

	test("builder.html is undefined when htmlBody is omitted", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send(buildMessage());

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		expect(builder.html).toBeUndefined();
	});

	test("a single string to/cc/bcc is normalized into a one-element array", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send({
			...buildMessage(),
			cc: "cc@example.com",
			bcc: "bcc@example.com",
		});

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		expect(builder.to).toEqual(["listener@example.com"]);
		expect(builder.cc).toEqual(["cc@example.com"]);
		expect(builder.bcc).toEqual(["bcc@example.com"]);
	});

	test("an array to/cc/bcc is passed through as-is", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send({
			...buildMessage(),
			to: ["listener1@example.com", "listener2@example.com"],
			cc: ["cc1@example.com", "cc2@example.com"],
			bcc: ["bcc1@example.com", "bcc2@example.com"],
		});

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		expect(builder.to).toEqual(["listener1@example.com", "listener2@example.com"]);
		expect(builder.cc).toEqual(["cc1@example.com", "cc2@example.com"]);
		expect(builder.bcc).toEqual(["bcc1@example.com", "bcc2@example.com"]);
	});

	test("cc/bcc are omitted from the builder when not specified", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send(buildMessage());

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		expect(builder.cc).toBeUndefined();
		expect(builder.bcc).toBeUndefined();
	});

	test("an attachment with default (utf8) encoding is passed as Uint8Array bytes with type and disposition set", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send({
			...buildMessage(),
			attachments: [{ filename: "note.txt", content: "hello", contentType: "text/plain" }],
		});

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		const content = builder.attachments?.[0]?.content;
		expect(content).toBeInstanceOf(Uint8Array);
		expect(builder.attachments).toEqual([
			{
				disposition: "attachment",
				filename: "note.txt",
				type: "text/plain",
				content: new TextEncoder().encode("hello"),
			},
		]);
	});

	test("an attachment with explicit encoding: utf8 is passed as Uint8Array bytes", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send({
			...buildMessage(),
			attachments: [
				{
					filename: "note.txt",
					content: "hello",
					encoding: "utf8",
					contentType: "text/plain",
				},
			],
		});

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		const content = builder.attachments?.[0]?.content;
		expect(content).toBeInstanceOf(Uint8Array);
		if (!(content instanceof Uint8Array)) {
			throw new Error("expected Uint8Array attachment content");
		}
		expect(content).toEqual(new TextEncoder().encode("hello"));
	});

	test("an attachment with encoding: base64 is decoded into Uint8Array bytes rather than passed as a string", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send({
			...buildMessage(),
			attachments: [
				{
					filename: "note.txt",
					content: "aGVsbG8=",
					encoding: "base64",
					contentType: "text/plain",
				},
			],
		});

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		const content = builder.attachments?.[0]?.content;
		expect(content).toBeInstanceOf(Uint8Array);
		expect(content).not.toBe("aGVsbG8=");
		if (!(content instanceof Uint8Array)) {
			throw new Error("expected Uint8Array attachment content");
		}
		expect(content).toEqual(new TextEncoder().encode("hello"));
	});

	test("an attachment with encoding: base64 preserves arbitrary binary bytes including NUL and high bytes", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);
		const rawBytes = new Uint8Array([
			0x25, 0x50, 0x44, 0x46, 0x2d, 0x31, 0x2e, 0x37, 0x0a, 0x00, 0x80, 0xff,
		]);
		let binary = "";
		for (const byte of rawBytes) binary += String.fromCharCode(byte);

		await mailer.send({
			...buildMessage(),
			attachments: [
				{
					filename: "invoice.pdf",
					content: btoa(binary),
					encoding: "base64",
					contentType: "application/pdf",
				},
			],
		});

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		const content = builder.attachments?.[0]?.content;
		expect(content).toBeInstanceOf(Uint8Array);
		if (!(content instanceof Uint8Array)) {
			throw new Error("expected Uint8Array attachment content");
		}
		expect(content).toEqual(rawBytes);
	});

	test("non-ASCII utf8 attachment content encodes to UTF-8 Uint8Array bytes without throwing", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send({
			...buildMessage(),
			attachments: [{ filename: "note.txt", content: "こんにちは", contentType: "text/plain" }],
		});

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		const content = builder.attachments?.[0]?.content;
		expect(content).toBeInstanceOf(Uint8Array);
		if (!(content instanceof Uint8Array)) {
			throw new Error("expected Uint8Array attachment content");
		}
		expect(content).toEqual(new TextEncoder().encode("こんにちは"));
		expect(new TextDecoder().decode(content)).toBe("こんにちは");
	});

	test("empty attachment content produces an empty Uint8Array for both default and base64 encodings", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await mailer.send({
			...buildMessage(),
			attachments: [
				{ filename: "empty-utf8.txt", content: "", contentType: "text/plain" },
				{
					filename: "empty-base64.bin",
					content: "",
					encoding: "base64",
					contentType: "application/octet-stream",
				},
			],
		});

		const builder = send.mock.calls[0]?.[0] as EmailMessageBuilder;
		expect(builder.attachments).toHaveLength(2);
		for (const attachment of builder.attachments ?? []) {
			expect(attachment.content).toBeInstanceOf(Uint8Array);
			if (!(attachment.content instanceof Uint8Array)) {
				throw new Error("expected Uint8Array attachment content");
			}
			expect(attachment.content).toEqual(new Uint8Array(0));
		}
	});

	test("invalid base64 attachment content rejects without calling binding.send", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await expect(
			mailer.send({
				...buildMessage(),
				attachments: [
					{
						filename: "broken.bin",
						content: "not-valid-base64!",
						encoding: "base64",
						contentType: "application/octet-stream",
					},
				],
			}),
		).rejects.toThrow(/invalid base64 content.*"broken\.bin"/);
		expect(send).not.toHaveBeenCalled();
	});

	test("a CRLF in from throws without calling binding.send", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await expect(
			mailer.send({ ...buildMessage(), from: "attacker@example.com\r\nBcc: victim@example.com" }),
		).rejects.toThrow(/from.*line break/);
		expect(send).not.toHaveBeenCalled();
	});

	test("a CRLF in to throws without calling binding.send", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await expect(
			mailer.send({ ...buildMessage(), to: "listener@example.com\r\nBcc: victim@example.com" }),
		).rejects.toThrow(/to.*line break/);
		expect(send).not.toHaveBeenCalled();
	});

	test("a CRLF in subject throws without calling binding.send", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await expect(
			mailer.send({ ...buildMessage(), subject: "Test subject\r\nBcc: victim@example.com" }),
		).rejects.toThrow(/subject.*line break/);
		expect(send).not.toHaveBeenCalled();
	});

	test("an empty to array after normalization throws without calling binding.send", async () => {
		const { binding, send } = buildSendEmailStub();
		const mailer = new CloudflareEmailMailer(binding);

		await expect(mailer.send({ ...buildMessage(), to: [] })).rejects.toThrow(
			/at least one recipient \(to\)/,
		);
		expect(send).not.toHaveBeenCalled();
	});

	test("a binding.send rejection propagates from mailer.send", async () => {
		const send = vi.fn<SendBuilder>(async () => {
			throw new Error("quota exceeded");
		});
		const binding: SendEmail = { send };
		const mailer = new CloudflareEmailMailer(binding);

		await expect(mailer.send(buildMessage())).rejects.toThrow(/quota exceeded/);
	});
});
