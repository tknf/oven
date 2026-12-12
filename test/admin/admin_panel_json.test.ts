/**
 * Tests `AdminPanelOptions.json`: view models served as JSON for requests that
 * accept `application/json`, JSON request bodies, and the JSON shapes of
 * redirects, validation failures, permission denial, CSRF failure, and login.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Env } from "hono";
import { Hono } from "hono";
import { afterEach, beforeEach, describe, expect, test } from "vite-plus/test";
import { AdminPanel } from "../../src/admin/admin_panel.js";
import type { AdminPanelOptions } from "../../src/admin/admin_panel.js";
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

const JSON_HEADERS = { Accept: "application/json", "Content-Type": "application/json" };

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

type PublisherInput = {
	id: string;
	name: string;
	contactEmail: string;
	createdAt: number;
	updatedAt: number;
};

/** Requires a non-empty `name`; fills the other columns. */
class PublisherForm extends Form<StandardSchemaV1<unknown, PublisherInput>, string> {
	protected schema(): StandardSchemaV1<unknown, PublisherInput> {
		return {
			"~standard": {
				version: 1,
				vendor: "oven-test",
				validate: (value) => {
					const name =
						typeof value === "object" && value !== null && "name" in value ? value.name : "";
					if (typeof name !== "string" || name === "") {
						return { issues: [{ message: "Name is required", path: ["name"] }] };
					}
					return {
						value: {
							id: `pub-${name}`,
							name,
							contactEmail: "x@example.com",
							createdAt: 1,
							updatedAt: 1,
						},
					};
				},
			},
		};
	}
	protected fields(): Record<string, FieldDef> {
		return { name: { label: "Name", widget: "input" } };
	}
}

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

const isRecord = (value: unknown): value is Record<string, unknown> =>
	typeof value === "object" && value !== null && !Array.isArray(value);

const readJson = async (res: Response): Promise<Record<string, unknown>> => {
	const body: unknown = await res.json();
	if (!isRecord(body)) throw new Error("response body is not a JSON object");
	return body;
};

const toCookieHeader = (setCookieValue: string): string => {
	const [pair] = setCookieValue.split(";");
	if (!pair) throw new Error("Set-Cookie value is empty");
	return pair;
};

describe("AdminPanel JSON responses", () => {
	let ctx: Awaited<ReturnType<typeof createTestDb<typeof schema>>>;

	beforeEach(async () => {
		ctx = await createTestDb({ schema, migrationsFolder });
		await ctx.db.insert(schema.publishers).values({
			id: "pub-1",
			name: "Acme",
			contactEmail: "hidden@example.com",
			status: "active",
			createdAt: 1,
			updatedAt: 1,
		});
	});

	afterEach(() => {
		ctx.client.close();
	});

	const buildApp = (options: Partial<AdminPanelOptions> = {}) => {
		const app = new Hono();
		app.route(
			"/admin",
			new AdminPanel({
				authorize: () => true,
				json: true,
				resources: [new PublisherResource(new PublisherModel(ctx.db))],
				...options,
			}),
		);
		return app;
	};

	test("serves HTML when json is not enabled", async () => {
		const res = await buildApp({ json: undefined }).request("/admin/resources/publishers", {
			headers: { Accept: "application/json" },
		});

		expect(res.headers.get("Content-Type")).toContain("text/html");
	});

	test("serves HTML to a request that does not accept JSON", async () => {
		const res = await buildApp().request("/admin/resources/publishers");

		expect(res.headers.get("Content-Type")).toContain("text/html");
		expect(res.headers.get("Vary")).toContain("Accept");
	});

	test("serves the view model without t, assets, or hidden columns", async () => {
		const res = await buildApp().request("/admin/resources/publishers", {
			headers: { Accept: "application/json" },
		});

		expect(res.status).toBe(200);
		expect(res.headers.get("Content-Type")).toContain("application/json");
		const body = await readJson(res);
		expect(body.screen).toBe("resourceList");
		expect(body.rows).toEqual([
			{
				id: "pub-1",
				values: { id: "pub-1", name: "Acme", status: "active", createdAt: 1, updatedAt: 1 },
			},
		]);
		expect(body).not.toHaveProperty("t");
		expect(body).not.toHaveProperty("assets");
		expect(JSON.stringify(body)).not.toContain("hidden@example.com");
	});

	test("a validation failure is 422 with the errors in form", async () => {
		const res = await buildApp().request("/admin/resources/publishers", {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({ name: "" }),
		});

		expect(res.status).toBe(422);
		const body = await readJson(res);
		expect(body).toMatchObject({
			screen: "resourceForm",
			form: { fields: [{ name: "name", errors: ["Name is required"] }], baseErrors: [] },
		});
	});

	test("a completed action is 200 with redirect and messages", async () => {
		const res = await buildApp().request("/admin/resources/publishers", {
			method: "POST",
			headers: JSON_HEADERS,
			body: JSON.stringify({ name: "Beta" }),
		});

		expect(res.status).toBe(200);
		expect(await readJson(res)).toEqual({
			redirect: "/admin/resources/publishers",
			messages: [{ level: "success", text: expect.stringContaining("Publisher") }],
		});
		const rows = await ctx.db.select().from(schema.publishers);
		expect(rows.map((row) => row.name).sort()).toEqual(["Acme", "Beta"]);
	});

	test("a denied request is its status with an error", async () => {
		const res = await buildApp({ authorize: () => false }).request("/admin/resources/publishers", {
			headers: { Accept: "application/json" },
		});

		expect(res.status).toBe(403);
		expect(await readJson(res)).toEqual({ error: "Forbidden" });
	});

	describe("with session, CSRF, and accounts", () => {
		const buildAccountsApp = async () => {
			const storage = new InMemorySessionStorage();
			const sessionAccessor = new SessionAccessor<SessionEnv, "session">("session", storage);
			const csrf = new Csrf<SessionEnv>({ session: sessionAccessor.use });
			const users = new SQLiteAdminAccounts(ctx.db, schema.adminUsers);
			await users.createUser({ username: "root", password: "password-1", isSuperuser: true });
			const app = new Hono<SessionEnv>();
			app.use(sessionAccessor.register);
			app.route(
				"/admin",
				new AdminPanel<SessionEnv>({
					session: sessionAccessor.use,
					csrf,
					accounts: { users },
					json: true,
					resources: [new PublisherResource(new PublisherModel(ctx.db))],
				}),
			);
			return app;
		};

		/** Opens the login screen as JSON and returns its cookie and CSRF token. */
		const openLogin = async (app: Hono<SessionEnv>) => {
			const res = await app.request("/admin/login", { headers: { Accept: "application/json" } });
			const body = await readJson(res);
			const token = body.csrfToken;
			if (typeof token !== "string") throw new Error("csrfToken missing");
			return { cookie: toCookieHeader(res.headers.get("Set-Cookie") ?? ""), token, body };
		};

		test("a request that is not logged in is 401 with the login redirect", async () => {
			const app = await buildAccountsApp();

			const res = await app.request("/admin/resources/publishers", {
				headers: { Accept: "application/json" },
			});

			expect(res.status).toBe(401);
			expect(await readJson(res)).toEqual({
				error: "Unauthorized",
				redirect: "/admin/login?next=%2Fadmin%2Fresources%2Fpublishers",
			});
		});

		test("logs in with a JSON body and the token in X-CSRF-Token", async () => {
			const app = await buildAccountsApp();
			const { cookie, token, body } = await openLogin(app);
			expect(body.screen).toBe("login");

			const missing = await app.request("/admin/login", {
				method: "POST",
				headers: { ...JSON_HEADERS, Cookie: cookie },
				body: JSON.stringify({ username: "root", password: "password-1" }),
			});
			const wrong = await app.request("/admin/login", {
				method: "POST",
				headers: { ...JSON_HEADERS, Cookie: cookie, "X-CSRF-Token": token },
				body: JSON.stringify({ username: "root", password: "wrong-password" }),
			});
			const ok = await app.request("/admin/login", {
				method: "POST",
				headers: { ...JSON_HEADERS, Cookie: cookie, "X-CSRF-Token": token },
				body: JSON.stringify({ username: "root", password: "password-1" }),
			});

			expect(missing.status).toBe(403);
			expect(missing.headers.get("Content-Type")).toContain("application/json");
			expect(wrong.status).toBe(401);
			const wrongBody = await readJson(wrong);
			expect(wrongBody).toMatchObject({ screen: "login", error: "invalid", username: "root" });
			expect(JSON.stringify(wrongBody)).not.toContain("wrong-password");
			expect(ok.status).toBe(200);
			expect(await readJson(ok)).toEqual({ redirect: "/admin", messages: [] });
		});
	});
});
