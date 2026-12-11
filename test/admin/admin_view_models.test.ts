/**
 * Tests that the view models `AdminPanel` hands to its renderers
 * (`admin_view_models.ts`) are safe to serialize as a whole: a resource row
 * carries only its display columns and primary key, and an operator-account
 * row never carries `passwordHash` or an extended table's extra columns.
 * Each test spies on one built-in renderer (`adminDefaultViews`) to capture
 * the view model it receives, then checks `JSON.stringify` of it.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Env } from "hono";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { adminDefaultViews } from "../../src/admin/admin_default_views.js";
import { AdminPanel } from "../../src/admin/admin_panel.js";
import { AdminResource } from "../../src/admin/admin_resource.js";
import { SQLiteAdminAccounts } from "../../src/admin/sqlite_admin_accounts.js";
import { Form } from "../../src/form/form.js";
import type { FieldDef } from "../../src/form/form.js";
import { SQLiteModel } from "../../src/model/sqlite_model.js";
import { Csrf } from "../../src/security/csrf.js";
import { InMemorySessionStorage } from "../../src/session/in_memory_session_storage.js";
import { SessionAccessor } from "../../src/session/session_accessor.js";
import type { Session } from "../../src/session/session.js";
import { createTestDb } from "../../src/test/db.js";
import * as schema from "../test_support/fixtures/schema.js";

const migrationsFolder = new URL("../test_support/fixtures/migrations", import.meta.url).pathname;

type SessionEnv = Env & { Variables: { session: Session } };

const SECRET_EMAIL = "hidden-contact@example.com";
const SECRET_TOTP = "JBSWY3DPEHPK3PXPSECRET";

class PublisherModel extends SQLiteModel<
	typeof schema.publishers,
	typeof schema.publishers.id,
	typeof schema
> {
	protected get table() {
		return schema.publishers;
	}
	protected get primaryKey() {
		return schema.publishers.id;
	}
}

/** Accepts only `name`, so the edit form never binds `contactEmail`. */
class PublisherForm extends Form<StandardSchemaV1<unknown, { name: string }>, string> {
	protected schema(): StandardSchemaV1<unknown, { name: string }> {
		return {
			"~standard": {
				version: 1,
				vendor: "oven-test",
				validate: (value) => {
					const name =
						typeof value === "object" && value !== null && "name" in value ? value.name : "";
					return { value: { name: typeof name === "string" ? name : "" } };
				},
			},
		};
	}
	protected fields(): Record<string, FieldDef> {
		return { name: { label: "Name", widget: "input" } };
	}
}

/** Writable `publishers` resource that hides `contactEmail` from display with `exclude()`. */
class PublisherResource extends AdminResource {
	constructor(private readonly publisherModel: PublisherModel) {
		super();
	}
	get key() {
		return "publishers";
	}
	get label() {
		return "Publisher";
	}
	get model() {
		return this.publisherModel;
	}
	get table() {
		return schema.publishers;
	}
	get primaryKey() {
		return "id";
	}
	exclude() {
		return ["contactEmail"];
	}
	form() {
		return new PublisherForm();
	}
}

/** Extracts only the cookie name=value pair from a `Set-Cookie` header value. */
const toCookieHeader = (setCookieValue: string): string => {
	const [pair] = setCookieValue.split(";");
	if (!pair) throw new Error("Set-Cookie value is empty");
	return pair;
};

/** Extracts the CSRF hidden input value from the response HTML. Throws if not found. */
const extractCsrfToken = (html: string): string => {
	const match = html.match(/name="csrf_token" value="([^"]+)"/);
	if (!match?.[1]) throw new Error("csrf_token hidden input not found");
	return match[1];
};

describe("AdminPanel view models", () => {
	let ctx: Awaited<ReturnType<typeof createTestDb<typeof schema>>>;

	beforeEach(async () => {
		ctx = await createTestDb({ schema, migrationsFolder });
	});

	afterEach(() => {
		vi.restoreAllMocks();
		ctx.client.close();
	});

	describe("resource screens", () => {
		const buildApp = async () => {
			await ctx.db.insert(schema.publishers).values({
				id: "pub-1",
				name: "Acme",
				contactEmail: SECRET_EMAIL,
				status: "active",
				createdAt: 1,
				updatedAt: 1,
			});
			const app = new Hono();
			app.route(
				"/admin",
				new AdminPanel({
					authorize: () => true,
					resources: [new PublisherResource(new PublisherModel(ctx.db))],
				}),
			);
			return app;
		};

		test("the list view model holds only the display columns and the primary key", async () => {
			const app = await buildApp();
			const spy = vi.spyOn(adminDefaultViews, "resourceList");

			const res = await app.request("/admin/resources/publishers");

			expect(res.status).toBe(200);
			const vm = spy.mock.calls[0]?.[0];
			expect(vm?.rows).toEqual([
				{
					id: "pub-1",
					values: { id: "pub-1", name: "Acme", status: "active", createdAt: 1, updatedAt: 1 },
				},
			]);
			const json = JSON.stringify(vm);
			expect(json).not.toContain(SECRET_EMAIL);
			expect(json).not.toContain("contactEmail");
		});

		test("the show and delete view models omit excluded columns", async () => {
			const app = await buildApp();
			const showSpy = vi.spyOn(adminDefaultViews, "resourceShow");
			const deleteSpy = vi.spyOn(adminDefaultViews, "resourceDelete");

			await app.request("/admin/resources/publishers/pub-1");
			await app.request("/admin/resources/publishers/pub-1/delete");

			const show = showSpy.mock.calls[0]?.[0];
			const del = deleteSpy.mock.calls[0]?.[0];
			expect(show?.row.id).toBe("pub-1");
			expect(del?.row.id).toBe("pub-1");
			expect(JSON.stringify(show)).not.toContain(SECRET_EMAIL);
			expect(JSON.stringify(del)).not.toContain(SECRET_EMAIL);
		});

		test("the form view model serializes its binding as bound fields only", async () => {
			const app = await buildApp();
			const spy = vi.spyOn(adminDefaultViews, "resourceForm");

			await app.request("/admin/resources/publishers/pub-1/edit");

			const vm = spy.mock.calls[0]?.[0];
			const parsed: unknown = JSON.parse(JSON.stringify(vm));
			expect(parsed).toMatchObject({
				screen: "resourceForm",
				mode: "edit",
				form: { fields: [{ name: "name", value: "Acme" }], baseErrors: [] },
			});
			expect(JSON.stringify(vm)).not.toContain(SECRET_EMAIL);
		});

		test("rendering through the view model keeps the built-in HTML", async () => {
			const app = await buildApp();

			const html = await (await app.request("/admin/resources/publishers")).text();

			expect(html).toContain("Acme");
			expect(html).not.toContain(SECRET_EMAIL);
		});
	});

	describe("accounts screens", () => {
		test("the users list view model has no password hash or TOTP secret", async () => {
			const storage = new InMemorySessionStorage();
			const sessionAccessor = new SessionAccessor<SessionEnv, "session">("session", storage);
			const csrf = new Csrf<SessionEnv>({ session: sessionAccessor.use });
			const users = new SQLiteAdminAccounts(ctx.db, schema.adminTotpUsers);
			const app = new Hono<SessionEnv>();
			app.use(sessionAccessor.register);
			app.route(
				"/admin",
				new AdminPanel<SessionEnv>({ session: sessionAccessor.use, csrf, accounts: { users } }),
			);
			const root = await users.createUser({
				username: "root",
				password: "password-1",
				isSuperuser: true,
			});
			await ctx.db.update(schema.adminTotpUsers).set({ totpSecret: SECRET_TOTP });

			const pageRes = await app.request("/admin/login");
			const pageCookie = toCookieHeader(pageRes.headers.get("Set-Cookie") ?? "");
			const loginRes = await app.request("/admin/login", {
				method: "POST",
				headers: {
					"content-type": "application/x-www-form-urlencoded",
					Cookie: pageCookie,
				},
				body: new URLSearchParams({
					username: "root",
					password: "password-1",
					csrf_token: extractCsrfToken(await pageRes.text()),
				}).toString(),
			});
			const cookie = toCookieHeader(loginRes.headers.get("Set-Cookie") ?? pageCookie);
			const spy = vi.spyOn(adminDefaultViews, "accountsUsersList");

			const res = await app.request("/admin/accounts/users", { headers: { Cookie: cookie } });

			expect(res.status).toBe(200);
			const vm = spy.mock.calls[0]?.[0];
			expect(vm?.rows.map((row) => Object.keys(row).sort())).toEqual([
				["id", "isActive", "isSuperuser", "label", "lastLoginAt", "username"],
			]);
			const json = JSON.stringify(vm);
			expect(json).not.toContain(root.passwordHash);
			expect(json).not.toContain("passwordHash");
			expect(json).not.toContain(SECRET_TOTP);
			expect(json).not.toContain("totpSecret");
		});
	});
});
