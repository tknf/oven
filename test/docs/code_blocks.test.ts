/**
 * Type-checks the documentation code blocks marked as self-contained. A fenced
 * block whose info string is `ts check` or `tsx check` in `docs/`,
 * `skills/oven/`, or `README.md` is compiled as its own module against `src/`
 * (with `@tknf/oven` and its subpaths mapped to the `src/**\/index.ts` entries),
 * with the repository's `tsconfig.json` options. Blocks without the marker are
 * fragments that rely on surrounding prose and are not compiled.
 */
import { readdirSync, readFileSync, statSync } from "node:fs";
import { join, relative } from "node:path";
import ts from "typescript";
import { describe, expect, test } from "vite-plus/test";

const root = new URL("../..", import.meta.url).pathname;

const listMarkdown = (dir: string): string[] =>
	readdirSync(dir).flatMap((name) => {
		const path = join(dir, name);
		if (statSync(path).isDirectory()) return listMarkdown(path);
		return name.endsWith(".md") ? [path] : [];
	});

type CodeBlock = { source: string; line: number; fileName: string; code: string };

const BLOCK_PATTERN = /^```(tsx?) check[ \t]*\n([\s\S]*?)^```[ \t]*$/gm;

/** Every marked block in the documentation, with a virtual file name under `root`. */
const collectBlocks = (): CodeBlock[] =>
	[
		...listMarkdown(join(root, "docs")),
		...listMarkdown(join(root, "skills/oven")),
		join(root, "README.md"),
	].flatMap((path) => {
		const text = readFileSync(path, "utf8");
		const source = relative(root, path);
		return [...text.matchAll(BLOCK_PATTERN)].map((match, index) => {
			const [, extension = "ts", code = ""] = match;
			const line = text.slice(0, match.index).split("\n").length;
			const fileName = join(
				root,
				".doc-blocks",
				`${source.replaceAll(/[/.]/g, "_")}_${index}.${extension}`,
			);
			return { source, line, fileName, code };
		});
	});

/** Compiles every block in one program and returns the diagnostics of each, keyed by file name. */
const typeCheck = (blocks: CodeBlock[]): Map<string, string[]> => {
	const config = ts.readConfigFile(join(root, "tsconfig.json"), (path) => ts.sys.readFile(path));
	const { options } = ts.parseJsonConfigFileContent(config.config, ts.sys, root);
	const compilerOptions: ts.CompilerOptions = {
		...options,
		noUnusedLocals: false,
		noUnusedParameters: false,
		baseUrl: root,
		paths: { "@tknf/oven": ["src/index.ts"], "@tknf/oven/*": ["src/*/index.ts"] },
	};
	const virtual = new Map(blocks.map((block) => [block.fileName, block.code]));
	const host = ts.createCompilerHost(compilerOptions);
	const getSourceFile = host.getSourceFile.bind(host);
	host.getSourceFile = (fileName, languageVersion, ...rest) => {
		const code = virtual.get(fileName);
		return code === undefined
			? getSourceFile(fileName, languageVersion, ...rest)
			: ts.createSourceFile(fileName, code, languageVersion, true);
	};
	const fileExists = host.fileExists.bind(host);
	host.fileExists = (fileName) => virtual.has(fileName) || fileExists(fileName);
	const readFile = host.readFile.bind(host);
	host.readFile = (fileName) => virtual.get(fileName) ?? readFile(fileName);

	const program = ts.createProgram([...virtual.keys()], compilerOptions, host);
	const result = new Map<string, string[]>();
	for (const block of blocks) {
		const sourceFile = program.getSourceFile(block.fileName);
		if (sourceFile === undefined) throw new Error(`cannot load ${block.fileName}`);
		const diagnostics = [
			...program.getSyntacticDiagnostics(sourceFile),
			...program.getSemanticDiagnostics(sourceFile),
		];
		result.set(
			block.fileName,
			diagnostics.map((diagnostic) => {
				const position =
					diagnostic.start === undefined
						? ""
						: `${sourceFile.getLineAndCharacterOfPosition(diagnostic.start).line + 1}: `;
				return `${position}${ts.flattenDiagnosticMessageText(diagnostic.messageText, "\n")}`;
			}),
		);
	}
	return result;
};

describe("documentation code blocks marked `ts check`", () => {
	const blocks = collectBlocks();

	test("the documentation has marked blocks", () => {
		expect(blocks.length).toBeGreaterThan(0);
	});

	test("every marked block type-checks against src", () => {
		const diagnostics = typeCheck(blocks);
		const failures = blocks.flatMap((block) =>
			(diagnostics.get(block.fileName) ?? []).map(
				(message) => `${block.source}:${block.line}, block line ${message}`,
			),
		);
		expect(failures).toEqual([]);
	});
});
