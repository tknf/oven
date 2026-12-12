/**
 * Module-level helpers of `AdminPanel` (`admin_panel.tsx`), split out by feature. Internal:
 * not exported from `@tknf/oven/admin`.
 */
import type { FormInput } from "../form/form.js";
import { encodeBase64Url } from "../support/base64url.js";

/** Classification of a `POST /resources/<key>` submission shared by the gate and handler. */
export type ResourceIndexPostKind = "create" | "bulk-delete" | "bulk-noop" | "invalid";

/** Classifies a `POST /resources/<key>` body parsed with `{ all: true }`. */
export const classifyResourceIndexPost = (body: FormInput): ResourceIndexPostKind => {
	if (body.action === undefined) return "create";
	if (typeof body.action !== "string") return "invalid";
	return body.action === "delete" ? "bulk-delete" : "bulk-noop";
};

export const JSON_MEDIA_TYPE = "application/json";

export const JSON_CONTENT_TYPE = "application/json; charset=UTF-8";

/**
 * Converts a parsed JSON request body into `FormInput`, the shape the
 * handlers and `Form#validate` read from form data: a string stays, a number
 * becomes its string, `true` becomes `"on"` (a checked checkbox), and an
 * array keeps its string and number elements as strings. `false`, `null`,
 * objects, and a non-object body are dropped, as an unchecked checkbox or a
 * missing field would be.
 */
export const jsonToFormInput = (parsed: unknown): FormInput => {
	const input: FormInput = {};
	if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) return input;
	for (const [key, value] of Object.entries(parsed)) {
		if (typeof value === "string") input[key] = value;
		else if (typeof value === "number") input[key] = String(value);
		else if (value === true) input[key] = "on";
		else if (Array.isArray(value)) {
			input[key] = value.flatMap((item) =>
				typeof item === "string" ? [item] : typeof item === "number" ? [String(item)] : [],
			);
		}
	}
	return input;
};

/** Generates a CSP nonce: 16 random bytes, base64url-encoded. */
export const generateNonce = (): string =>
	encodeBase64Url(crypto.getRandomValues(new Uint8Array(16)));

/**
 * Normalizes a `FormInput` field that may be absent, a single value, or an array
 * (however many checkboxes of a same-named group were checked) into a
 * `string[]`. A `File` entry can never legitimately appear in a checkbox-group
 * field, so it is dropped rather than stringified.
 */
export const multiValueField = (body: FormInput, name: string): string[] => {
	const raw = body[name];
	const values = raw === undefined ? [] : Array.isArray(raw) ? raw : [raw];
	return values.filter((value): value is string => typeof value === "string");
};

/** Normalizes `body._selected_action` (the list screen's bulk-action row-selection checkboxes) via `multiValueField`. */
export const selectedActionIds = (body: FormInput): string[] =>
	multiValueField(body, "_selected_action");

/** Reads a single-value `FormInput` field as a string, or `""` when absent, a `File`, or an array. */
export const stringFormField = (body: FormInput, name: string): string => {
	const value = body[name];
	return typeof value === "string" ? value : "";
};
