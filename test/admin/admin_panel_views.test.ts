/**
 * Tests `AdminPanelOptions.views`, `css`, and `scripts`: replacing one
 * screen's renderer, the stylesheet, and enabling nonce-based scripts. Also
 * checks that a replaced renderer cannot skip permission checks, CSRF, or
 * validation, since those run in the handler before any renderer.
 */
import type { StandardSchemaV1 } from "@standard-schema/spec";
import type { Env } from "hono";
import { Hono } from "hono";
import { html } from "hono/html";
import { afterEach, beforeEach, describe, expect, test, vi } from "vite-plus/test";
import { ADMIN_DEFAULT_CSP, AdminPanel } from "../../src/admin/admin_panel.js";
import type { AdminPanelOptions } from "../../src/admin/admin_panel.js";
import { AdminResource } from "../../src/admin/admin_resource.js";
import { ADMIN_CSS } from "../../src/admin/admin_styles.js";
import type { AdminResourceFormViewModel } from "../../src/admin/admin_view_models.js";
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

/** Requires a non-empty `name`. */
class PublisherForm extends Form<StandardSchemaV1<unknown, { name: string }>, string> {
	protected schema(): StandardSchemaV1<unknown, { name: string }> {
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
					return { value: { name } };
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

describe("AdminPanel views, css, and scripts", () => {
	let ctx: Awaited<ReturnType<typeof createTestDb<typeof schema>>>;

	beforeEach(async () => {
		ctx = await createTestDb({ schema, migrationsFolder });
		await ctx.db.insert(schema.publishers).values({
			id: "pub-1",
			name: "<b>Acme</b>",
			contactEmail: "a@example.com",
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
				resources: [new PublisherResource(new PublisherModel(ctx.db))],
				...options,
			}),
		);
		return app;
	};

	describe("views", () => {
		test("replaces only the configured screen, escaping interpolated values", async () => {
			const app = buildApp({
				views: {
					resourceList: (vm) =>
						html`<ul id="custom">
							${vm.rows.map((row) => html`<li>${row.values.name}</li>`)}
						</ul>`,
				},
			});

			const list = await app.request("/admin/resources/publishers");
			const show = await app.request("/admin/resources/publishers/pub-1");

			const listHtml = await list.text();
			expect(list.status).toBe(200);
			expect(listHtml).toContain('<ul id="custom">');
			expect(listHtml).toContain("<li>&lt;b&gt;Acme&lt;/b&gt;</li>");
			expect(listHtml).not.toContain("<b>Acme</b>");
			expect(list.headers.get("Content-Security-Policy")).toBe(ADMIN_DEFAULT_CSP);
			expect(await show.text()).toContain('<div class="main" id="main">');
		});

		test("a denied request never reaches the replaced renderer", async () => {
			const resourceList = vi.fn(() => html`<p>custom</p>`);
			const app = buildApp({ authorize: () => false, views: { resourceList } });

			const res = await app.request("/admin/resources/publishers");

			expect(res.status).toBe(403);
			expect(resourceList).not.toHaveBeenCalled();
		});

		test("validation still runs before a replaced form renderer, which receives the errors", async () => {
			const resourceForm = vi.fn((_vm: AdminResourceFormViewModel) => html`<p>custom form</p>`);
			const app = buildApp({ views: { resourceForm } });

			const res = await app.request("/admin/resources/publishers", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams({ name: "" }).toString(),
			});

			expect(res.status).toBe(422);
			const vm = resourceForm.mock.calls[0]?.[0];
			expect(vm?.form.field("name").errors).toEqual(["Name is required"]);
			const rows = await ctx.db.select().from(schema.publishers);
			expect(rows).toHaveLength(1);
		});

		test("CSRF is still verified when the form renderer is replaced", async () => {
			const storage = new InMemorySessionStorage();
			const sessionAccessor = new SessionAccessor<SessionEnv, "session">("session", storage);
			const csrf = new Csrf<SessionEnv>({ session: sessionAccessor.use });
			const resourceForm = vi.fn(() => html`<p>custom form</p>`);
			const app = new Hono<SessionEnv>();
			app.use(sessionAccessor.register);
			app.route(
				"/admin",
				new AdminPanel<SessionEnv>({
					authorize: () => true,
					session: sessionAccessor.use,
					csrf,
					resources: [new PublisherResource(new PublisherModel(ctx.db))],
					views: { resourceForm },
				}),
			);
			const page = await app.request("/admin/resources/publishers/new");
			const cookie = toCookieHeader(page.headers.get("Set-Cookie") ?? "");

			const res = await app.request("/admin/resources/publishers", {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded", Cookie: cookie },
				body: new URLSearchParams({ name: "New" }).toString(),
			});

			expect(res.status).toBe(403);
			expect(resourceForm).toHaveBeenCalledTimes(1);
			const rows = await ctx.db.select().from(schema.publishers);
			expect(rows).toHaveLength(1);
		});
	});

	describe("formWidgets", () => {
		test("renders resource form fields with the replacement widgets", async () => {
			const app = buildApp({
				formWidgets: { input: (field) => html`<x-input name="${field.name}"></x-input>` },
			});

			const body = await (await app.request("/admin/resources/publishers/new")).text();

			expect(body).toContain('<x-input name="name"></x-input>');
			expect(body).toContain('<div class="main" id="main">');
		});
	});

	describe("css", () => {
		test("keeps ADMIN_CSS when not configured", async () => {
			const body = await (await buildApp().request("/admin")).text();

			expect(body).toContain(`<style>${ADMIN_CSS}</style>`);
		});

		test("appends to ADMIN_CSS", async () => {
			const app = buildApp({ css: { append: "#header{color:red}" } });

			const body = await (await app.request("/admin")).text();

			expect(body).toContain(`<style>${ADMIN_CSS}\n#header{color:red}</style>`);
		});

		test("replaces ADMIN_CSS", async () => {
			const app = buildApp({ css: { replace: "body{margin:0}" } });

			const body = await (await app.request("/admin")).text();

			expect(body).toContain("<style>body{margin:0}</style>");
			expect(body).not.toContain(ADMIN_CSS);
		});
	});

	describe("scripts", () => {
		test("adds no script and keeps the default CSP when not configured", async () => {
			const res = await buildApp().request("/admin");

			expect(res.headers.get("Content-Security-Policy")).toBe(ADMIN_DEFAULT_CSP);
			expect(await res.text()).not.toContain("<script");
		});

		test("loads each src with a per-request nonce that the CSP allows", async () => {
			const app = buildApp({ scripts: { src: ["/assets/admin.js"] } });

			const first = await app.request("/admin");
			const second = await app.request("/admin");

			const policy = first.headers.get("Content-Security-Policy") ?? "";
			const nonce = policy.match(/script-src 'nonce-([A-Za-z0-9_-]+)'/)?.[1];
			expect(nonce).toBeDefined();
			expect(policy.startsWith(`${ADMIN_DEFAULT_CSP}; `)).toBe(true);
			expect(await first.text()).toContain(
				`<script src="/assets/admin.js" nonce="${nonce}" defer=""></script>`,
			);
			expect(second.headers.get("Content-Security-Policy")).not.toBe(policy);
		});

		test("gives a replaced renderer the nonce for its inline script", async () => {
			const app = buildApp({
				scripts: {},
				views: {
					dashboard: (vm) =>
						html`<script nonce="${vm.assets.nonce}">
							run();
						</script>`,
				},
			});

			const res = await app.request("/admin");

			const nonce = res.headers.get("Content-Security-Policy")?.match(/'nonce-([^']+)'/)?.[1];
			const body = await res.text();
			expect(nonce).toBeDefined();
			expect(body).toContain(`<script nonce="${nonce}">`);
		});

		test("sends a string contentSecurityPolicy unchanged", async () => {
			const app = buildApp({
				scripts: { src: ["/a.js"] },
				contentSecurityPolicy: "default-src 'self'",
			});

			const res = await app.request("/admin");

			expect(res.headers.get("Content-Security-Policy")).toBe("default-src 'self'");
		});
	});
});
