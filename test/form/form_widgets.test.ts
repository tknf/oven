/**
 * Tests the form rendering parts added for custom screens: `widget: "custom"`
 * fields, replacement renderers (`FormWidgets`), the standalone message and
 * whole-form error parts, automatic `enctype`, and `fieldsFromTable` from
 * `@tknf/oven/form`. Components are called as functions and awaited before
 * `.toString()`, same as `form_field.test.ts`.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import { html } from "hono/html";
import { describe, expect, test } from "vite-plus/test";
import { fieldsFromTable as adminFieldsFromTable } from "../../src/admin/admin_resource.js";
import type { FieldDef } from "../../src/form/form.js";
import { Form } from "../../src/form/form.js";
import {
	FormBaseErrors,
	FormField,
	FormFieldMessages,
	FormView,
	hasFileField,
} from "../../src/form/form_field.js";
import type { FormWidgets } from "../../src/form/form_field.js";
import { fieldsFromTable } from "../../src/form/index.js";
import * as schema from "../test_support/fixtures/schema.js";

const stubSchema: StandardSchemaV1<unknown, Record<string, unknown>> = {
	"~standard": { version: 1, vendor: "oven-test", validate: () => ({ value: {} }) },
};

/** Builds a form over `declarations` whose schema always succeeds. */
const formOf = (declarations: Record<string, FieldDef>) => {
	class TestForm extends Form<StandardSchemaV1<unknown, Record<string, unknown>>> {
		protected schema() {
			return stubSchema;
		}
		protected fields() {
			return declarations;
		}
	}
	return new TestForm();
};

const render = async (element: ReturnType<typeof FormField>): Promise<string> =>
	(await element)?.toString() ?? "";

describe("custom widget", () => {
	const form = formOf({
		publishedOn: { label: "Published on", widget: "custom", type: "datepicker" },
		tags: {
			label: "Tags",
			widget: "custom",
			type: "tag-input",
			multiple: true,
			options: [{ value: "a", label: "A" }],
		},
	});

	test("binds a single value, or every value when multiple", () => {
		const binding = form.bind({ values: { publishedOn: "2026-12-12", tags: ["a", "b"] } });

		expect(binding.field("publishedOn")).toMatchObject({
			widget: "custom",
			type: "datepicker",
			value: "2026-12-12",
			values: [],
			multiple: false,
		});
		expect(binding.field("tags")).toMatchObject({
			type: "tag-input",
			value: "a",
			values: ["a", "b"],
			options: [{ value: "a", label: "A" }],
		});
	});

	test("toInput keeps a multiple custom field as an array", () => {
		expect(form.toInput({ publishedOn: "2026-12-12", tags: ["a"] })).toEqual({
			publishedOn: "2026-12-12",
			tags: ["a"],
		});
	});

	test("renders with the registered renderer, keeping the bound name", async () => {
		const field = form
			.bind({ prefix: "post", values: { "post-publishedOn": "2026-12-12" } })
			.field("publishedOn");

		const out = await render(
			FormField({
				field,
				widgets: {
					custom: {
						datepicker: (f) =>
							html`<date-picker name="${f.name}" value="${f.value}"></date-picker>`,
					},
				},
			}),
		);

		expect(out).toBe('<date-picker name="post-publishedOn" value="2026-12-12"></date-picker>');
	});

	test("falls back to a text input without a registered renderer", async () => {
		const field = form.bind({ values: { publishedOn: "2026-12-12" } }).field("publishedOn");

		const out = await render(FormField({ field }));

		expect(out).toContain(
			'<input type="text" id="publishedOn" name="publishedOn" value="2026-12-12"',
		);
	});
});

describe("FormWidgets", () => {
	test("replaces a built-in widget and leaves the others", async () => {
		const binding = formOf({
			bio: { label: "Bio", widget: "textarea" },
			name: { label: "Name" },
		}).bind({ values: { bio: "<hi>", name: "Ann" } });
		const widgets: FormWidgets = {
			textarea: (f) => html`<rich-text name="${f.name}">${f.value}</rich-text>`,
		};

		const bio = await render(FormField({ field: binding.field("bio"), widgets }));
		const name = await render(FormField({ field: binding.field("name"), widgets }));

		expect(bio).toBe('<rich-text name="bio">&lt;hi&gt;</rich-text>');
		expect(name).toContain('<input type="text" id="name" name="name" value="Ann"');
	});
});

describe("standalone parts", () => {
	test("FormFieldMessages renders the hint and error with their ids", async () => {
		const field = formOf({ name: { label: "Name", hint: "Your name" } })
			.bind({ errors: [{ field: "name", message: "Required" }] })
			.field("name");

		const out = (await FormFieldMessages({ field })).toString();

		expect(out).toBe('<p id="name-hint">Your name</p><p id="name-error" role="alert">Required</p>');
	});

	test("FormBaseErrors renders whole-form errors, or nothing", async () => {
		const form = formOf({ name: { label: "Name" } });

		const withErrors = await FormBaseErrors({
			form: form.bind({ errors: [{ field: "base", message: "Try again" }] }),
		});
		const without = FormBaseErrors({ form: form.bind() });

		expect(withErrors?.toString()).toBe(
			'<div id="form-errors" role="alert"><p>Try again</p></div>',
		);
		expect(without).toBeNull();
	});
});

describe("FormView enctype", () => {
	test("adds multipart/form-data when a field is a file input", async () => {
		const binding = formOf({ cover: { label: "Cover", widget: "file" } }).bind();

		const out = (await FormView({ form: binding, action: "/books", csrfToken: null })).toString();

		expect(hasFileField(binding)).toBe(true);
		expect(out).toContain('<form action="/books" method="post" enctype="multipart/form-data"');
	});

	test("adds it when includesFiles is set, and omits it otherwise", async () => {
		const binding = formOf({ name: { label: "Name" } }).bind();

		const forced = (
			await FormView({ form: binding, action: "/a", csrfToken: null, includesFiles: true })
		).toString();
		const plain = (await FormView({ form: binding, action: "/a", csrfToken: null })).toString();

		expect(forced).toContain('enctype="multipart/form-data"');
		expect(plain).not.toContain("enctype");
	});
});

describe("fieldsFromTable", () => {
	test("is exported from the form module and still from admin", () => {
		expect(adminFieldsFromTable).toBe(fieldsFromTable);
		expect(Object.keys(fieldsFromTable(schema.publishers))).toEqual([
			"name",
			"contactEmail",
			"status",
		]);
	});
});
