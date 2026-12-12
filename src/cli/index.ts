#!/usr/bin/env node
/**
 * Entry point of the `oven` CLI. This is a scaffolding tool that only runs on a developer's
 * machine and is never imported from `@tknf/oven` itself (the runtime core), so it may use
 * `node:fs`/`node:path`/`node:process` directly (the backend-agnostic principle applies only
 * to the runtime core). It does not use an external CLI framework (e.g. commander) and parses
 * argv by hand.
 */
import { createRequire } from "node:module";
import { existsSync, mkdirSync, readdirSync, writeFileSync } from "node:fs";
import { basename, dirname, join, resolve } from "node:path";
import process from "node:process";
import type { GenerateType, ModelDialect } from "./generate.js";
import { GENERATE_TYPES, planGeneration } from "./generate.js";
import type { ProjectDialect, ProjectRuntime } from "./new_project.js";
import { planProject, PROJECT_TARGETS } from "./new_project.js";

const USAGE = `Usage:
  oven new <dir> [--runtime node|cloudflare] [--dialect sqlite|pg] [--name <package-name>]
  oven generate <type> <domain> [name] [--dir <path>] [--dialect sqlite|pg|mysql] [--force]
  oven g <type> <domain> [name] ...   # alias for generate

  <type>:   ${GENERATE_TYPES.join(" | ")}
  <domain>: directory under src/domains/ (e.g. books)
  [name]:   entity name for class/table names (defaults to <domain>);
            required for view and job

new:
  <dir>              Directory to create (must not exist or be empty)
  --runtime <name>   node | cloudflare (default: node)
  --dialect <name>   sqlite | pg (default: sqlite); supported: ${PROJECT_TARGETS.map((target) => `${target.runtime}+${target.dialect}`).join(", ")}
  --name <name>      package.json name (defaults to the directory name)

generate options:
  --dir <path>       Output directory (defaults to src/domains/<domain>)
  --dialect <name>   schema and model only (error for every other type). sqlite | pg | mysql (default: sqlite)
  --force            Overwrite an existing file

  oven --help         Show this help
  oven --version       Show the version`;

/** Reads package.json (as seen from dist/cli/index.js) and returns its version field. */
const readVersion = (): string => {
	const require = createRequire(import.meta.url);
	const pkg = require("../../package.json") as { version: string };
	return pkg.version;
};

/** Reads the value of a `--flag value` style argument. Returns `undefined` if not present. */
const readOption = (args: string[], flag: string): string | undefined => {
	const index = args.indexOf(flag);
	if (index === -1) return undefined;
	return args[index + 1];
};

/** Checks whether `args` contains any `--` argument that is not one of the known flags. */
const findUnknownFlag = (args: string[], known: string[]): string | undefined => {
	for (let i = 0; i < args.length; i += 1) {
		const arg = args[i];
		if (!arg?.startsWith("--")) continue;
		if (!known.includes(arg)) return arg;
		if (arg !== "--force") i += 1;
	}
	return undefined;
};

const isGenerateType = (value: string): value is GenerateType =>
	(GENERATE_TYPES as readonly string[]).includes(value);

const isModelDialect = (value: string): value is ModelDialect =>
	value === "sqlite" || value === "pg" || value === "mysql";

/** Runs the `oven generate`/`oven g` subcommand. */
const runGenerate = (args: string[]): void => {
	const known = ["--dir", "--dialect", "--force"];
	const unknownFlag = findUnknownFlag(args, known);
	if (unknownFlag) {
		console.error(`Unknown option: ${unknownFlag}\n\n${USAGE}`);
		process.exit(1);
	}

	const positionals = args.filter((arg, index) => {
		if (arg.startsWith("--")) return false;
		const prev = args[index - 1];
		return !(prev === "--dir" || prev === "--dialect");
	});
	const [type, domain, name] = positionals;

	if (!type || !domain) {
		console.error(`Please specify a type and a domain.\n\n${USAGE}`);
		process.exit(1);
	}
	if (!isGenerateType(type)) {
		console.error(`Unknown type: ${type}\n\n${USAGE}`);
		process.exit(1);
	}

	const dir = readOption(args, "--dir");
	const dialectInput = readOption(args, "--dialect");
	if (dialectInput !== undefined && type !== "schema" && type !== "model") {
		console.error(
			`--dialect only applies to the schema and model templates, not "${type}"\n\n${USAGE}`,
		);
		process.exit(1);
	}
	if ((type === "view" || type === "job") && !name) {
		console.error(`The ${type} template requires a name.\n\n${USAGE}`);
		process.exit(1);
	}
	if (dialectInput !== undefined && !isModelDialect(dialectInput)) {
		console.error(`Unknown dialect: ${dialectInput} (must be one of sqlite | pg | mysql)`);
		process.exit(1);
	}
	const force = args.includes("--force");

	const plan = planGeneration({
		type,
		domain,
		name,
		dir,
		dialect: dialectInput,
	});

	if (existsSync(plan.filePath) && !force) {
		console.error(`File already exists: ${plan.filePath} (use --force to overwrite)`);
		process.exit(1);
	}

	mkdirSync(dirname(plan.filePath), { recursive: true });
	writeFileSync(plan.filePath, plan.content);
	console.log(`Generated: ${plan.filePath}`);
};

const isProjectRuntime = (value: string): value is ProjectRuntime =>
	value === "node" || value === "cloudflare";

const isProjectDialect = (value: string): value is ProjectDialect =>
	value === "sqlite" || value === "pg";

/** Runs the `oven new` subcommand: writes a runnable project into a new or empty directory. */
const runNew = (args: string[]): void => {
	const unknownFlag = findUnknownFlag(args, ["--runtime", "--dialect", "--name"]);
	if (unknownFlag) {
		console.error(`Unknown option: ${unknownFlag}\n\n${USAGE}`);
		process.exit(1);
	}
	const positionals = args.filter((arg, index) => {
		if (arg.startsWith("--")) return false;
		const prev = args[index - 1];
		return !(prev === "--runtime" || prev === "--dialect" || prev === "--name");
	});
	const [dir] = positionals;
	if (!dir) {
		console.error(`Please specify a directory.\n\n${USAGE}`);
		process.exit(1);
	}
	const runtime = readOption(args, "--runtime") ?? "node";
	const dialect = readOption(args, "--dialect") ?? "sqlite";
	if (!isProjectRuntime(runtime)) {
		console.error(`Unknown runtime: ${runtime} (must be node or cloudflare)`);
		process.exit(1);
	}
	if (!isProjectDialect(dialect)) {
		console.error(`Unknown dialect: ${dialect} (must be sqlite or pg)`);
		process.exit(1);
	}
	const target = resolve(dir);
	if (existsSync(target) && readdirSync(target).length > 0) {
		console.error(`Directory is not empty: ${target}`);
		process.exit(1);
	}

	let files;
	try {
		files = planProject({
			name: readOption(args, "--name") ?? basename(target),
			runtime,
			dialect,
			ovenVersion: `^${readVersion()}`,
		});
	} catch (error) {
		console.error(error instanceof Error ? error.message : String(error));
		process.exit(1);
	}
	for (const file of files) {
		const path = join(target, file.path);
		mkdirSync(dirname(path), { recursive: true });
		writeFileSync(path, file.content);
	}
	console.log(
		`Created ${runtime}+${dialect} project in ${target}\n\nNext steps:\n  cd ${dir}\n  vp install\n  vp run db:generate\n  (see README.md)`,
	);
};

/** Main entry point of the CLI. Parses argv and dispatches to a subcommand. */
const main = (): void => {
	const [, , command, ...rest] = process.argv;

	if (command === "--version" || command === "-v") {
		console.log(readVersion());
		return;
	}
	if (!command || command === "--help" || command === "-h") {
		console.log(USAGE);
		return;
	}
	if (command === "new") {
		if (rest[0] === "--help" || rest[0] === "-h") {
			console.log(USAGE);
			return;
		}
		runNew(rest);
		return;
	}
	if (command === "generate" || command === "g") {
		if (rest[0] === "--help" || rest[0] === "-h") {
			console.log(USAGE);
			return;
		}
		runGenerate(rest);
		return;
	}

	console.error(`Unknown command: ${command}\n\n${USAGE}`);
	process.exit(1);
};

main();
