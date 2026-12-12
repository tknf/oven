/**
 * Checks that `llms.txt`, the index shipped in the npm package, lists every
 * guide under `docs/` and links only to files that exist and are packed.
 */
import { existsSync, readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, test } from "vite-plus/test";

const root = new URL("../..", import.meta.url).pathname;

type PackageJson = { files: string[] };

const isPackageJson = (value: unknown): value is PackageJson =>
	typeof value === "object" &&
	value !== null &&
	"files" in value &&
	Array.isArray(value.files) &&
	value.files.every((entry) => typeof entry === "string");

const llmsTxt = readFileSync(join(root, "llms.txt"), "utf8");
const links = [...llmsTxt.matchAll(/\]\(([^)#]+)(?:#[^)]*)?\)/g)].map(([, path = ""]) => path);

describe("llms.txt", () => {
	test("lists every guide under docs/", () => {
		const guides = readdirSync(join(root, "docs"))
			.filter((name) => name.endsWith(".md"))
			.map((name) => `docs/${name}`);
		expect(guides.filter((guide) => !links.includes(guide))).toEqual([]);
	});

	test("links only to files that exist and are in package.json#files", () => {
		const pkg: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
		if (!isPackageJson(pkg)) throw new Error("package.json has no files list");
		const packed = (path: string): boolean =>
			pkg.files.some((entry) => path === entry || path.startsWith(`${entry}/`));
		expect(links.length).toBeGreaterThan(0);
		expect(links.filter((path) => !existsSync(join(root, path)))).toEqual([]);
		expect(links.filter((path) => !packed(path))).toEqual([]);
		expect(packed("llms.txt")).toBe(true);
	});
});
