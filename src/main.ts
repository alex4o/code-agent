// code-agent — compress a codebase, query it with an LLM.
// Subcommands: query (one-shot), mcp (stdio/http server)

import { loadConfig, loadAndCompress } from "./read.ts";
import { queryCodebase } from "./query.ts";
import { startMcpServer } from "./mcp.ts";

function usage(): never {
	console.error(`Usage:
  code-agent query <glob> <question> [--model <model>] [--config <path>]
  code-agent mcp   <glob> [--http] [--port <port>] [--config <path>]

Config file (JSON):
  { "include": ["src/**/*.ts", "src/**/*.tsx"],
    "skip": ["**/idl.ts", "**/tokenInfo.ts", "**/vertical-line/**"] }`);
	Deno.exit(1);
}

function getArg(args: string[], flag: string): string | undefined {
	const idx = args.indexOf(flag);
	return idx >= 0 ? args[idx + 1] : undefined;
}

async function resolveConfig(args: string[], globArg?: string) {
	const configPath = getArg(args, "--config");
	const config = configPath ? await loadConfig(configPath) : null;

	const include = config?.include ?? (globArg ? [globArg] : null);
	if (!include) usage();

	const skip = config?.skip ?? [];
	const preserve = config?.preserve ?? [];
	const root = getArg(args, "--root") ?? config?.root ?? ".";
	return { include, skip, preserve, root };
}

function elapsed(t0: number): string {
	const ms = performance.now() - t0;
	return ms < 1000 ? `${ms.toFixed(0)}ms` : `${(ms / 1000).toFixed(1)}s`;
}

async function queryCommand(args: string[]) {
	const glob = args[0];
	const question = args[1];
	if (!question) usage();

	const model = getArg(args, "--model");
	const { include, skip, preserve, root } = await resolveConfig(args, glob);

	let t0 = performance.now();
	const { context, symbolIndex } = await loadAndCompress(include, root, skip, false, preserve);
	console.error(`  Load+compress: ${elapsed(t0)}`);

	t0 = performance.now();
	const answer = await queryCodebase(context, question, model, symbolIndex);
	console.error(`  LLM query:     ${elapsed(t0)}`);

	console.log(answer);
}

async function mcpCommand(args: string[]) {
	const glob = args[0];
	const { include, skip, preserve, root } = await resolveConfig(args, glob);

	const transport = args.includes("--http") ? "http" as const : "stdio" as const;
	const port = getArg(args, "--port") ? parseInt(getArg(args, "--port")!, 10) : 3000;

	await startMcpServer(include, transport, port, skip, preserve, root);
}

if (import.meta.main) {
	const [subcommand, ...rest] = Deno.args;

	switch (subcommand) {
		case "query":
			await queryCommand(rest);
			break;
		case "mcp":
			await mcpCommand(rest);
			break;
		default:
			usage();
	}
}
