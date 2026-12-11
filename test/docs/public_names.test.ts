/**
 * Checks that the public names the documentation promises exist. Every named
 * import from `@tknf/oven` or a subpath in `docs/`, `skills/oven/`, and
 * `README.md`, and every name in the export table of
 * `skills/oven/references/subpaths.md` (outside parenthesized notes), must be
 * exported by that entry point (types included). The export lists come from the TypeScript checker over
 * the `src/**\/index.ts` files that `package.json#exports` maps to.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vite-plus/test";

const root = new URL("../..", import.meta.url).pathname;

type PackageJson = { exports: Record<string, unknown> };

const isPackageJson = (value: unknown): value is PackageJson =>
	typeof value === "object" &&
	value !== null &&
	"exports" in value &&
	typeof value.exports === "object" &&
	value.exports !== null;

/** Maps each import specifier (`@tknf/oven`, `@tknf/oven/form`, ...) to the names its entry exports. */
const loadExports = (): Map<string, Set<string>> => {
	const pkg: unknown = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
	if (!isPackageJson(pkg)) throw new Error("package.json has no exports map");
	const entries = Object.keys(pkg.exports).map((key) => {
		const subpath = key === "." ? "" : key.slice(2);
		return {
			specifier: subpath === "" ? "@tknf/oven" : `@tknf/oven/${subpath}`,
			file: join(root, "src", subpath, "index.ts"),
		};
	});
	const config = ts.readConfigFile(join(root, "tsconfig.json"), (path) => ts.sys.readFile(path));
	const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
	const program = ts.createProgram(
		entries.map(({ file }) => file),
		options,
	);
	const checker = program.getTypeChecker();
	const exports = new Map<string, Set<string>>();
	for (const { specifier, file } of entries) {
		const sourceFile = program.getSourceFile(file);
		const moduleSymbol = sourceFile && checker.getSymbolAtLocation(sourceFile);
		if (moduleSymbol === undefined) throw new Error(`cannot resolve ${file}`);
		exports.set(
			specifier,
			new Set(checker.getExportsOfModule(moduleSymbol).map(({ name }) => name)),
		);
	}
	return exports;
};

const listMarkdown = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return listMarkdown(path);
		return name.endsWith(".md") ? [path] : [];
	});

const IMPORT_PATTERN = /import\s+(?:type\s+)?\{([^}]*)\}\s*from\s*"(@tknf\/oven(?:\/[\w-]+)?)"/g;

/** Every `{ a, type b, c as d }` named import from an oven entry in `text`. */
const namedImports = (text: string): { specifier: string; name: string }[] =>
	[...text.matchAll(IMPORT_PATTERN)].flatMap(([, list = "", specifier = ""]) =>
		list
			.split(",")
			.map((part) =>
				part
					.trim()
					.replace(/^type\s+/, "")
					.split(/\s+as\s+/)[0]
					?.trim(),
			)
			.filter((name): name is string => name !== undefined && name !== "")
			.map((name) => ({ specifier, name })),
	);

/**
 * Expands one backticked name from the subpaths table: `{A,B}C` becomes `AC`
 * and `BC`; a leading `*` keeps the token as a suffix pattern.
 */
const expandTableName = (token: string): string[] => {
	const brace = /^\{([^}]+)\}(.*)$/.exec(token);
	if (brace) {
		const [, alternatives = "", rest = ""] = brace;
		return alternatives.split(",").map((alternative) => `${alternative}${rest}`);
	}
	return [token];
};

/** Removes parenthesized prose, which mentions related names that other entries export. */
const stripParentheses = (text: string): string => {
	let depth = 0;
	let result = "";
	for (const char of text) {
		if (char === "(") depth += 1;
		else if (char === ")") depth = Math.max(0, depth - 1);
		else if (depth === 0) result += char;
	}
	return result;
};

const exportsMatch = (names: Set<string>, token: string): boolean =>
	token.startsWith("*")
		? [...names].some((name) => name.endsWith(token.slice(1)))
		: names.has(token);

const exportsBySpecifier = loadExports();

describe("documented public names", () => {
	const files = [
		...listMarkdown(join(root, "docs")),
		...listMarkdown(join(root, "skills/oven")),
		join(root, "README.md"),
	];

	test("named imports from oven entry points in the docs and skill exist", () => {
		const imports = files.flatMap((file) =>
			namedImports(readFileSync(file, "utf8")).map((entry) => ({ ...entry, file })),
		);
		const missing = imports
			.filter(({ specifier, name }) => !exportsBySpecifier.get(specifier)?.has(name))
			.map(({ file, specifier, name }) => `${relative(root, file)}: ${name} from ${specifier}`);
		expect(imports.length).toBeGreaterThan(100);
		expect(missing).toEqual([]);
	});

	test("every name in the subpaths table is exported by its subpath", () => {
		const table = readFileSync(join(root, "skills/oven/references/subpaths.md"), "utf8");
		const rows = table.split("\n").filter((line) => line.startsWith("| `@tknf/oven"));
		expect(rows.length).toBeGreaterThan(0);
		const missing = rows.flatMap((row) => {
			const [, specifierCell = "", namesCell = ""] = row.split("|").map((cell) => cell.trim());
			const specifier = specifierCell.replaceAll("`", "");
			const names = exportsBySpecifier.get(specifier);
			if (names === undefined) return [`unknown subpath ${specifier}`];
			return [...stripParentheses(namesCell).matchAll(/`([^`]+)`/g)]
				.flatMap(([, token = ""]) => expandTableName(token))
				.filter((token) => !exportsMatch(names, token))
				.map((token) => `${token} from ${specifier}`);
		});
		expect(missing).toEqual([]);
	});
});
