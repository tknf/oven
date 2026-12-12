/**
 * Project template used by `oven new` (pure functions, no side effects). It returns the
 * files of a runnable oven application for one runtime and database combination; writing
 * them is handled by `src/cli/index.ts`.
 */

/** Runtime the generated project targets. */
export type ProjectRuntime = "node" | "cloudflare";

/** Database dialect of the generated project. */
export type ProjectDialect = "sqlite" | "pg";

/** The runtime and dialect combinations `oven new` generates. */
export const PROJECT_TARGETS: readonly { runtime: ProjectRuntime; dialect: ProjectDialect }[] = [
	{ runtime: "node", dialect: "sqlite" },
	{ runtime: "cloudflare", dialect: "sqlite" },
	{ runtime: "node", dialect: "pg" },
];

/** Input to `planProject`. */
export type ProjectOptions = {
	/** Package name written to `package.json`. */
	name: string;
	runtime: ProjectRuntime;
	dialect: ProjectDialect;
	/** Version range of `@tknf/oven` written to `package.json` (e.g. `^4.2.0`). */
	ovenVersion: string;
};

/** One file of the generated project, with a path relative to the project directory. */
export type ProjectFile = { path: string; content: string };

/**
 * Version ranges written to the generated `package.json`. They are checked by the CI job
 * that generates every combination and runs its check and tests.
 */
const VERSIONS = {
	"@cloudflare/workers-types": "^5.20260705.1",
	"@hono/node-server": "^1.19.0",
	"@hono/vite-dev-server": "^0.26.0",
	"@libsql/client": "^0.17.4",
	"@types/node": "^24.0.0",
	"drizzle-kit": "^0.31.10",
	"drizzle-orm": "^0.45.2",
	hono: "^4.12.27",
	postgres: "^3.4.7",
	typescript: "^6.0.3",
	"vite-plus": "^0.2.2",
	wrangler: "^4.106.0",
} as const;

/** pnpm version `vp` installs the generated project with (`devEngines.packageManager`). */
const PNPM_VERSION = "11.9.0";

/** Whether `name` is a valid npm package name (lowercase, URL-safe, optionally scoped). */
export const isValidPackageName = (name: string): boolean =>
	/^(?:@[a-z0-9][a-z0-9._-]*\/)?[a-z0-9][a-z0-9._-]*$/.test(name) && name.length <= 214;

const isSupportedTarget = (runtime: ProjectRuntime, dialect: ProjectDialect): boolean =>
	PROJECT_TARGETS.some((target) => target.runtime === runtime && target.dialect === dialect);

const json = (value: unknown): string => `${JSON.stringify(value, null, "\t")}\n`;

const pick = (names: readonly (keyof typeof VERSIONS)[]): Record<string, string> =>
	Object.fromEntries([...names].sort().map((name) => [name, VERSIONS[name]]));

const sortKeys = (record: Record<string, string>): Record<string, string> =>
	Object.fromEntries(Object.entries(record).sort(([a], [b]) => a.localeCompare(b)));

const packageJson = ({ name, runtime, dialect, ovenVersion }: ProjectOptions): string => {
	const node = runtime === "node";
	const dependencies = sortKeys({
		"@tknf/oven": ovenVersion,
		...pick([
			"drizzle-orm",
			"hono",
			...(node ? (["@hono/node-server"] as const) : []),
			...(node && dialect === "sqlite" ? (["@libsql/client"] as const) : []),
			...(dialect === "pg" ? (["postgres"] as const) : []),
		]),
	});
	const devDependencies = pick([
		"@types/node",
		"drizzle-kit",
		"typescript",
		"vite-plus",
		...(node ? (["@hono/vite-dev-server"] as const) : []),
		...(node ? [] : (["@cloudflare/workers-types", "@libsql/client", "wrangler"] as const)),
	]);
	const scripts = node
		? {
				dev: "vp dev",
				build: "vp build",
				start: "node dist/server.js",
				check: "vp check",
				typecheck: "tsc --noEmit",
				test: "vp test",
				"db:generate": "drizzle-kit generate --config db/config.ts",
				"db:migrate": "drizzle-kit migrate --config db/config.ts",
			}
		: {
				dev: "wrangler dev",
				deploy: "wrangler deploy",
				check: "vp check",
				typecheck: "tsc --noEmit",
				test: "vp test",
				"db:generate": "drizzle-kit generate --config db/config.ts",
				"db:migrate": "wrangler d1 migrations apply DB --local",
			};
	return json({
		name,
		private: true,
		type: "module",
		scripts,
		dependencies,
		devDependencies,
		devEngines: { packageManager: { name: "pnpm", version: PNPM_VERSION, onFail: "download" } },
	});
};

const tsconfig = (runtime: ProjectRuntime): string => `{
	"compilerOptions": {
		"target": "ES2023",
		"lib": ["ES2023", "DOM"],
		"module": "ESNext",
		"moduleResolution": "Bundler",
		"moduleDetection": "force",
		"isolatedModules": true,
		"verbatimModuleSyntax": true,
		"skipLibCheck": true,
		"noEmit": true,
		"strict": true,
		"noUnusedLocals": true,
		"noUnusedParameters": true,
		"jsx": "react-jsx",
		"jsxImportSource": "hono/jsx",
		"types": [${runtime === "node" ? '"vite-plus/client", "node"' : '"vite-plus/client", "node", "@cloudflare/workers-types"'}]
	},
	"include": ["src", "test", "db", "vite.config.ts"]
}
`;

const viteConfig = (runtime: ProjectRuntime): string =>
	runtime === "node"
		? `import devServer from "@hono/vite-dev-server";
import { defineConfig } from "vite-plus";

export default defineConfig({
	plugins: [devServer({ entry: "src/app.ts" })],
	build: { ssr: "src/server.ts", outDir: "dist" },
	fmt: { printWidth: 100, useTabs: true, ignorePatterns: ["db/migrations/**"] },
	lint: { ignorePatterns: ["db/migrations/**"] },
	test: { include: ["test/**/*.test.ts"] },
});
`
		: `import { defineConfig } from "vite-plus";

export default defineConfig({
	fmt: { printWidth: 100, useTabs: true, ignorePatterns: ["db/migrations/**"] },
	lint: { ignorePatterns: ["db/migrations/**"] },
	test: { include: ["test/**/*.test.ts"] },
});
`;

const gitignore = (runtime: ProjectRuntime): string =>
	[
		"node_modules/",
		"dist/",
		"*.sqlite",
		".env",
		...(runtime === "cloudflare" ? [".wrangler/", ".dev.vars"] : []),
		"",
	].join("\n");

/**
 * pnpm settings (vp installs with pnpm): allow the build scripts the toolchain needs, and
 * replace the vulnerable esbuild that drizzle-kit pulls in (GHSA-67mh-4wv8-2f99).
 */
const pnpmWorkspace = (runtime: ProjectRuntime): string =>
	[
		"allowBuilds:",
		"  esbuild: true",
		...(runtime === "cloudflare" ? ["  sharp: true", "  workerd: true"] : []),
		"overrides:",
		'  esbuild: ">=0.24.3"',
		"",
	].join("\n");

const envExample = (dialect: ProjectDialect): string =>
	dialect === "sqlite"
		? "DATABASE_URL=file:./dev.sqlite\nPORT=3000\n"
		: "DATABASE_URL=postgres://postgres:postgres@localhost:5432/app\nPORT=3000\n";

const wranglerConfig = (name: string): string => `{
	"$schema": "node_modules/wrangler/config-schema.json",
	"name": "${name.replace(/^@[^/]+\//, "")}",
	"main": "src/worker.ts",
	"compatibility_date": "2026-12-01",
	"compatibility_flags": ["nodejs_compat"],
	"d1_databases": [
		{
			"binding": "DB",
			"database_name": "app",
			"database_id": "00000000-0000-0000-0000-000000000000",
			"migrations_dir": "db/migrations",
		},
	],
}
`;

const drizzleConfig = (runtime: ProjectRuntime, dialect: ProjectDialect): string => {
	if (runtime === "cloudflare") {
		return `import { defineConfig } from "drizzle-kit";

/** Migrations are applied with \`wrangler d1 migrations apply\` (the db:migrate script). */
export default defineConfig({
	dialect: "sqlite",
	schema: "./src/db/schema.ts",
	out: "./db/migrations",
});
`;
	}
	return dialect === "sqlite"
		? `import { defineConfig } from "drizzle-kit";

export default defineConfig({
	dialect: "turso",
	schema: "./src/db/schema.ts",
	out: "./db/migrations",
	dbCredentials: { url: process.env.DATABASE_URL ?? "file:./dev.sqlite" },
});
`
		: `import { defineConfig } from "drizzle-kit";

export default defineConfig({
	dialect: "postgresql",
	schema: "./src/db/schema.ts",
	out: "./db/migrations",
	dbCredentials: { url: process.env.DATABASE_URL ?? "" },
});
`;
};

const envModule = (
	runtime: ProjectRuntime,
): string => `import type { LayoutProps } from "@tknf/oven/view";
import type { Database } from "./db/client.js";

/** Hono environment shared by every route of the application. */
export type AppEnv = {
${runtime === "cloudflare" ? "\tBindings: { DB: D1Database };\n" : ""}\tVariables: { db: Database };
};

declare module "hono" {
	interface ContextRenderer {
		(content: string | Promise<string>, props: LayoutProps): Response | Promise<Response>;
	}
}
`;

const dbClient = (runtime: ProjectRuntime, dialect: ProjectDialect): string => {
	if (runtime === "cloudflare") {
		return `import { DatabaseAccessor } from "@tknf/oven/database";
import { drizzle } from "drizzle-orm/d1";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { AppEnv } from "../env.js";
import * as schema from "./schema.js";

/** The database type routes and models receive (D1 in the Worker, libSQL in tests). */
export type Database = BaseSQLiteDatabase<"async", unknown, typeof schema>;

/** Builds a Drizzle client from the request's D1 binding. */
const accessor = new DatabaseAccessor<AppEnv, "db">("db", {
	create: (c) => drizzle(c.env.DB, { schema }),
});

export const registerDatabase = accessor.register;
export const useDatabase = accessor.use;
`;
	}
	if (dialect === "sqlite") {
		return `import { DatabaseAccessor } from "@tknf/oven/database";
import { drizzle } from "drizzle-orm/libsql";
import type { BaseSQLiteDatabase } from "drizzle-orm/sqlite-core";
import type { AppEnv } from "../env.js";
import * as schema from "./schema.js";

/** The database type routes and models receive. */
export type Database = BaseSQLiteDatabase<"async", unknown, typeof schema>;

/** One libSQL client for the process, created on the first request. */
const accessor = new DatabaseAccessor<AppEnv, "db">("db", {
	create: () => drizzle(process.env.DATABASE_URL ?? "file:./dev.sqlite", { schema }),
	scope: "app",
});

export const registerDatabase = accessor.register;
export const useDatabase = accessor.use;
`;
	}
	return `import { DatabaseAccessor } from "@tknf/oven/database";
import { drizzle } from "drizzle-orm/postgres-js";
import type { PostgresJsDatabase } from "drizzle-orm/postgres-js";
import postgres from "postgres";
import type { AppEnv } from "../env.js";
import * as schema from "./schema.js";

/** The database type routes and models receive. */
export type Database = PostgresJsDatabase<typeof schema>;

/** One connection pool for the process, created on the first request. */
const accessor = new DatabaseAccessor<AppEnv, "db">("db", {
	create: () => {
		const url = process.env.DATABASE_URL;
		if (url === undefined) throw new Error("DATABASE_URL is not set");
		return drizzle(postgres(url), { schema });
	},
	scope: "app",
});

export const registerDatabase = accessor.register;
export const useDatabase = accessor.use;
`;
};

const DB_SCHEMA = `export * from "../domains/posts/schema.js";
`;

const postsSchema = (dialect: ProjectDialect): string =>
	dialect === "sqlite"
		? `import { integer, sqliteTable, text } from "drizzle-orm/sqlite-core";

export const posts = sqliteTable("posts", {
	id: text("id").primaryKey(),
	title: text("title").notNull(),
	createdAt: integer("created_at").notNull(),
	updatedAt: integer("updated_at").notNull(),
});
`
		: `import { bigint, pgTable, text } from "drizzle-orm/pg-core";

export const posts = pgTable("posts", {
	id: text("id").primaryKey(),
	title: text("title").notNull(),
	createdAt: bigint("created_at", { mode: "number" }).notNull(),
	updatedAt: bigint("updated_at", { mode: "number" }).notNull(),
});
`;

const postsModels = (dialect: ProjectDialect): string =>
	dialect === "sqlite"
		? `import { SQLiteModel } from "@tknf/oven/model";
import { posts } from "./schema.js";
import type * as schema from "./schema.js";

export class PostModel extends SQLiteModel<typeof posts, typeof posts.id, typeof schema> {
	protected get table() {
		return posts;
	}
	protected get primaryKey() {
		return posts.id;
	}
}
`
		: `import { PgModel } from "@tknf/oven/model";
import type { PostgresJsQueryResultHKT } from "drizzle-orm/postgres-js";
import { posts } from "./schema.js";
import type * as schema from "./schema.js";

export class PostModel extends PgModel<
	typeof posts,
	typeof posts.id,
	PostgresJsQueryResultHKT,
	typeof schema
> {
	protected get table() {
		return posts;
	}
	protected get primaryKey() {
		return posts.id;
	}
}
`;

const POSTS_VIEWS = `type Post = { id: string; title: string };

export const PostsListPage = ({ posts }: { posts: Post[] }) => (
	<main>
		<h1>Posts</h1>
		{posts.length === 0 ? (
			<p>No posts yet.</p>
		) : (
			<ul>
				{posts.map((post) => (
					<li key={post.id}>{post.title}</li>
				))}
			</ul>
		)}
	</main>
);
`;

const POSTS_ROUTES = `import { Hono } from "hono";
import { useDatabase } from "../../db/client.js";
import type { AppEnv } from "../../env.js";
import { PostModel } from "./models.js";
import { PostsListPage } from "./views.js";

export const postsRoutes = new Hono<AppEnv>().get("/", async (c) => {
	const posts = await new PostModel(useDatabase(c)).list();
	return c.render(<PostsListPage posts={posts} />, { title: "Posts" });
});
`;

const BASE_LAYOUT = `import type { LayoutComponent } from "@tknf/oven/view";

export const BaseLayout: LayoutComponent = ({ title, head, children }) => (
	<html lang="en">
		<head>
			<meta charset="utf-8" />
			<meta name="viewport" content="width=device-width, initial-scale=1" />
			<title>{title}</title>
			{head}
		</head>
		<body>{children}</body>
	</html>
);
`;

const LOGGER = `import { ConsoleLogger } from "@tknf/oven/logging";

/** Structured logger with sensitive fields (password, token, secret, ...) masked. */
export const logger = new ConsoleLogger({}, { redact: true });
`;

const MAIN = `import type { MiddlewareHandler } from "hono";
import { Hono } from "hono";
import { HTTPException } from "hono/http-exception";
import { jsxRenderer } from "hono/jsx-renderer";
import { SecureHeaders, TrustedHost } from "@tknf/oven/security";
import { postsRoutes } from "./domains/posts/routes.js";
import type { AppEnv } from "./env.js";
import { BaseLayout } from "./layouts/base_layout.js";
import { logger } from "./lib/logger.js";

/**
 * Hosts this application answers for. Requests with any other \`Host\` header get \`400\`.
 * Add your production host (for example "example.com") before deploying.
 */
const TRUSTED_HOSTS = ["localhost", "127.0.0.1"];

export type AppDependencies = {
	/** Middleware that sets the \`db\` variable (\`registerDatabase\`, or a test database). */
	registerDatabase: MiddlewareHandler<AppEnv>;
};

export const createApp = ({ registerDatabase }: AppDependencies) => {
	const app = new Hono<AppEnv>()
		.use(new TrustedHost<AppEnv>(TRUSTED_HOSTS).verify)
		.use(new SecureHeaders().register)
		.use(registerDatabase)
		.use(jsxRenderer(BaseLayout))
		.get("/", (c) => c.redirect("/posts"))
		.route("/posts", postsRoutes);
	app.onError((error, c) => {
		if (error instanceof HTTPException) return error.getResponse();
		logger.error("unhandled error", { error: String(error) });
		return c.text("Internal Server Error", 500);
	});
	return app;
};

export type AppType = ReturnType<typeof createApp>;
`;

const NODE_APP = `import { registerDatabase } from "./db/client.js";
import { createApp } from "./main.js";

export default createApp({ registerDatabase });
`;

const NODE_SERVER = `import { serve } from "@hono/node-server";
import app from "./app.js";

serve({ fetch: app.fetch, port: Number(process.env.PORT ?? 3000) });
`;

const WORKER = `import { registerDatabase } from "./db/client.js";
import type { AppEnv } from "./env.js";
import { createApp } from "./main.js";

const app = createApp({ registerDatabase });

export default {
	fetch: app.fetch,
} satisfies ExportedHandler<AppEnv["Bindings"]>;
`;

const sqliteTestSupport = (): string => `import { createTestDb } from "@tknf/oven/test";
import { createMiddleware } from "hono/factory";
import * as schema from "../../src/db/schema.js";
import type { AppEnv } from "../../src/env.js";
import { createApp } from "../../src/main.js";

/** Builds the app against a temporary, migrated SQLite database. Call \`close\` after the test. */
export const createTestApp = async () => {
	const { db, client } = await createTestDb({ schema, migrationsFolder: "db/migrations" });
	const app = createApp({
		registerDatabase: createMiddleware<AppEnv>(async (c, next) => {
			c.set("db", db);
			await next();
		}),
	});
	return { app, db, close: () => client.close() };
};
`;

const PG_TEST_SUPPORT = `import { sql } from "drizzle-orm";
import { drizzle } from "drizzle-orm/postgres-js";
import { migrate } from "drizzle-orm/postgres-js/migrator";
import { createMiddleware } from "hono/factory";
import postgres from "postgres";
import * as schema from "../../src/db/schema.js";
import type { AppEnv } from "../../src/env.js";
import { createApp } from "../../src/main.js";

/** Tests that need PostgreSQL run only when TEST_DATABASE_URL is set. */
export const testDatabaseUrl = process.env.TEST_DATABASE_URL;

/** Builds the app against the migrated, emptied TEST_DATABASE_URL database. Call \`close\` after the test. */
export const createTestApp = async (url: string) => {
	const client = postgres(url, { max: 1, onnotice: () => undefined });
	const db = drizzle(client, { schema });
	await migrate(db, { migrationsFolder: "db/migrations" });
	await db.execute(sql\`truncate table \${schema.posts}\`);
	const app = createApp({
		registerDatabase: createMiddleware<AppEnv>(async (c, next) => {
			c.set("db", db);
			await next();
		}),
	});
	return { app, db, close: () => client.end() };
};
`;

const sqliteRoutesTest =
	(): string => `import { afterEach, describe, expect, test } from "vite-plus/test";
import { PostModel } from "../../../src/domains/posts/models.js";
import { createTestApp } from "../../support/app.js";

let close: (() => unknown) | undefined;

afterEach(async () => {
	await close?.();
	close = undefined;
});

describe("posts routes", () => {
	test("GET /posts lists the posts", async () => {
		const testApp = await createTestApp();
		close = testApp.close;
		await new PostModel(testApp.db).create({ title: "Hello, oven" });

		const response = await testApp.app.request("/posts", { headers: { Host: "localhost" } });

		expect(response.status).toBe(200);
		expect(await response.text()).toContain("Hello, oven");
	});

	test("rejects a request for an untrusted host", async () => {
		const testApp = await createTestApp();
		close = testApp.close;

		const response = await testApp.app.request("/posts", { headers: { Host: "evil.example" } });

		expect(response.status).toBe(400);
	});
});
`;

const PG_ROUTES_TEST = `import { afterEach, describe, expect, test } from "vite-plus/test";
import { PostModel } from "../../../src/domains/posts/models.js";
import { createTestApp, testDatabaseUrl } from "../../support/app.js";

let close: (() => unknown) | undefined;

afterEach(async () => {
	await close?.();
	close = undefined;
});

describe.skipIf(testDatabaseUrl === undefined)("posts routes", () => {
	test("GET /posts lists the posts", async () => {
		const testApp = await createTestApp(testDatabaseUrl ?? "");
		close = testApp.close;
		await new PostModel(testApp.db).create({ title: "Hello, oven" });

		const response = await testApp.app.request("/posts", { headers: { Host: "localhost" } });

		expect(response.status).toBe(200);
		expect(await response.text()).toContain("Hello, oven");
	});

	test("rejects a request for an untrusted host", async () => {
		const testApp = await createTestApp(testDatabaseUrl ?? "");
		close = testApp.close;

		const response = await testApp.app.request("/posts", { headers: { Host: "evil.example" } });

		expect(response.status).toBe(400);
	});
});
`;

const readme = ({ name, runtime, dialect }: ProjectOptions): string => {
	const setup =
		runtime === "cloudflare"
			? `vp install
vp run db:generate   # write the first migration from src/db/schema.ts
vp run db:migrate    # apply it to the local D1 database
vp run dev           # wrangler dev`
			: `vp install
cp .env.example .env
vp run db:generate   # write the first migration from src/db/schema.ts
vp run db:migrate    # apply it to DATABASE_URL
vp run dev           # http://localhost:5173/posts`;
	const testNote =
		dialect === "pg"
			? "\nThe route tests need PostgreSQL: set `TEST_DATABASE_URL` to a database they may empty. Without it they are skipped.\n"
			: "";
	const deploy =
		runtime === "cloudflare"
			? "Create the D1 database (`wrangler d1 create app`), put its id in `wrangler.jsonc`, apply the migrations with `wrangler d1 migrations apply DB --remote`, and run `vp run deploy`."
			: "Run `vp run build`, then `vp run start` with `DATABASE_URL` and `PORT` set.";
	return `# ${name}

Requires Node.js 22.12 or later. An [oven](https://github.com/tknf/oven) application for ${runtime === "node" ? "Node.js" : "Cloudflare Workers"} with ${dialect === "sqlite" ? (runtime === "node" ? "SQLite (libSQL)" : "D1") : "PostgreSQL (postgres.js)"}.

## Setup

\`\`\`sh
${setup}
\`\`\`

## Commands

\`\`\`sh
vp check            # format and lint
vp run typecheck    # type check
vp test             # run the tests
\`\`\`
${testNote}
## Layout

- \`src/main.ts\` composes the app: \`TrustedHost\`, \`SecureHeaders\`, the database, the layout, and each domain's routes.
- \`src/domains/posts/\` is an example domain (schema, model, routes, and views). Add domains with \`oven generate\`.
- \`src/db/client.ts\` creates the Drizzle client; \`src/db/schema.ts\` re-exports every domain's tables.
- \`db/config.ts\` configures drizzle-kit; migrations go to \`db/migrations/\`.

Add your production host to \`TRUSTED_HOSTS\` in \`src/main.ts\`. To add sessions, CSRF protection, and authentication, see the oven guides in \`node_modules/@tknf/oven/docs/\` (sessions.md, security.md, auth.md).

## Deploy

${deploy}
`;
};

/**
 * Returns every file of a new project for the given runtime and dialect. Throws for a
 * combination outside `PROJECT_TARGETS` or an invalid package name.
 */
export const planProject = (options: ProjectOptions): ProjectFile[] => {
	const { name, runtime, dialect } = options;
	if (!isValidPackageName(name)) {
		throw new Error(`Invalid package name: ${name} (use lowercase letters, digits, "-", "_", ".")`);
	}
	if (!isSupportedTarget(runtime, dialect)) {
		const supported = PROJECT_TARGETS.map((target) => `${target.runtime}+${target.dialect}`);
		throw new Error(
			`Unsupported combination: ${runtime}+${dialect} (supported: ${supported.join(", ")})`,
		);
	}
	const node = runtime === "node";
	const files: ProjectFile[] = [
		{ path: "package.json", content: packageJson(options) },
		{ path: "tsconfig.json", content: tsconfig(runtime) },
		{ path: "vite.config.ts", content: viteConfig(runtime) },
		{ path: ".gitignore", content: gitignore(runtime) },
		{ path: "pnpm-workspace.yaml", content: pnpmWorkspace(runtime) },
		{ path: "README.md", content: readme(options) },
		{ path: "db/config.ts", content: drizzleConfig(runtime, dialect) },
		{ path: "src/env.ts", content: envModule(runtime) },
		{ path: "src/main.ts", content: MAIN },
		{ path: "src/db/client.ts", content: dbClient(runtime, dialect) },
		{ path: "src/db/schema.ts", content: DB_SCHEMA },
		{ path: "src/layouts/base_layout.tsx", content: BASE_LAYOUT },
		{ path: "src/lib/logger.ts", content: LOGGER },
		{ path: "src/domains/posts/schema.ts", content: postsSchema(dialect) },
		{ path: "src/domains/posts/models.ts", content: postsModels(dialect) },
		{ path: "src/domains/posts/routes.tsx", content: POSTS_ROUTES },
		{ path: "src/domains/posts/views.tsx", content: POSTS_VIEWS },
		{
			path: "test/support/app.ts",
			content: dialect === "pg" ? PG_TEST_SUPPORT : sqliteTestSupport(),
		},
		{
			path: "test/domains/posts/routes.test.ts",
			content: dialect === "pg" ? PG_ROUTES_TEST : sqliteRoutesTest(),
		},
	];
	if (node) {
		files.push(
			{ path: ".env.example", content: envExample(dialect) },
			{ path: "src/app.ts", content: NODE_APP },
			{ path: "src/server.ts", content: NODE_SERVER },
		);
	} else {
		files.push(
			{ path: "wrangler.jsonc", content: wranglerConfig(name) },
			{ path: "src/worker.ts", content: WORKER },
		);
	}
	return files;
};
