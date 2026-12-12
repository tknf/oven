/**
 * Verifies `planProject`, the template behind `oven new`. Installing, checking, and testing
 * each generated combination is the job of the `oven new` CI job.
 */
import { describe, expect, test } from "vite-plus/test";
import {
	isValidPackageName,
	planProject,
	PROJECT_TARGETS,
	type ProjectOptions,
} from "../../src/cli/new_project.js";

const buildOptions = (overrides: Partial<ProjectOptions> = {}): ProjectOptions => ({
	name: "my-app",
	runtime: "node",
	dialect: "sqlite",
	ovenVersion: "^4.2.0",
	...overrides,
});

const fileMap = (options: ProjectOptions): Map<string, string> =>
	new Map(planProject(options).map((file) => [file.path, file.content]));

type PackageJson = {
	name: string;
	scripts: Record<string, string>;
	dependencies: Record<string, string>;
	devDependencies: Record<string, string>;
};

const isPackageJson = (value: unknown): value is PackageJson =>
	typeof value === "object" &&
	value !== null &&
	"name" in value &&
	"scripts" in value &&
	"dependencies" in value &&
	"devDependencies" in value;

const readPackageJson = (files: Map<string, string>): PackageJson => {
	const parsed: unknown = JSON.parse(files.get("package.json") ?? "");
	if (!isPackageJson(parsed)) throw new Error("package.json has an unexpected shape");
	return parsed;
};

describe("planProject", () => {
	test("generates node+sqlite, cloudflare+sqlite, and node+pg", () => {
		expect(PROJECT_TARGETS.map((target) => `${target.runtime}+${target.dialect}`)).toEqual([
			"node+sqlite",
			"cloudflare+sqlite",
			"node+pg",
		]);
		for (const target of PROJECT_TARGETS) {
			const files = fileMap(buildOptions(target));
			expect(files.has("src/main.ts")).toBe(true);
			expect(files.has("src/db/client.ts")).toBe(true);
			expect(files.has("test/domains/posts/routes.test.ts")).toBe(true);
		}
	});

	test("rejects an unsupported combination and an invalid package name", () => {
		expect(() => planProject(buildOptions({ runtime: "cloudflare", dialect: "pg" }))).toThrow(
			"Unsupported combination: cloudflare+pg",
		);
		expect(() => planProject(buildOptions({ name: "My App" }))).toThrow("Invalid package name");
	});

	test("node projects have a server entry, the dev server, and the build script", () => {
		const files = fileMap(buildOptions());
		const pkg = readPackageJson(files);

		expect(files.has("src/server.ts")).toBe(true);
		expect(files.has("wrangler.jsonc")).toBe(false);
		expect(pkg.scripts.build).toBe("vp build");
		expect(pkg.dependencies).toMatchObject({
			"@tknf/oven": "^4.2.0",
			"@hono/node-server": expect.any(String),
			"@libsql/client": expect.any(String),
		});
		expect(pkg.devDependencies).toHaveProperty("vite-plus");
		expect(JSON.parse(files.get("package.json") ?? "")).toHaveProperty(
			"devEngines.packageManager.name",
			"pnpm",
		);
	});

	test("cloudflare projects bind D1 and apply migrations with wrangler", () => {
		const files = fileMap(buildOptions({ runtime: "cloudflare", name: "@acme/site" }));
		const pkg = readPackageJson(files);

		expect(files.has("src/worker.ts")).toBe(true);
		expect(files.get("wrangler.jsonc")).toContain('"name": "site"');
		expect(files.get("src/db/client.ts")).toContain('from "drizzle-orm/d1"');
		expect(pkg.scripts["db:migrate"]).toBe("wrangler d1 migrations apply DB --local");
		expect(pkg.dependencies).not.toHaveProperty("@libsql/client");
		expect(pkg.devDependencies).toHaveProperty("@libsql/client");
	});

	test("pg projects use postgres.js and gate their tests on TEST_DATABASE_URL", () => {
		const files = fileMap(buildOptions({ dialect: "pg" }));

		expect(readPackageJson(files).dependencies).toHaveProperty("postgres");
		expect(files.get("src/db/client.ts")).toContain('from "drizzle-orm/postgres-js"');
		expect(files.get("test/support/app.ts")).toContain("TEST_DATABASE_URL");
	});

	test("every project wires TrustedHost, SecureHeaders, and a redacting logger", () => {
		const files = fileMap(buildOptions());

		expect(files.get("src/main.ts")).toContain("new TrustedHost<AppEnv>(TRUSTED_HOSTS).verify");
		expect(files.get("src/main.ts")).toContain("new SecureHeaders().register");
		expect(files.get("src/lib/logger.ts")).toContain("redact: true");
	});
});

describe("isValidPackageName", () => {
	test("accepts lowercase and scoped names and rejects others", () => {
		expect(isValidPackageName("my-app")).toBe(true);
		expect(isValidPackageName("@acme/my-app")).toBe(true);
		expect(isValidPackageName("My-App")).toBe(false);
		expect(isValidPackageName("my app")).toBe(false);
		expect(isValidPackageName("")).toBe(false);
	});
});
