// MCP server — single tool: query_codebase(question)
// Compresses codebase on startup, queries OpenRouter on each call.
// Supports stdio (default, for mcp-cli/Claude Code) and HTTP transport.

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { loadAndCompress } from "./read.ts";
import { queryCodebase } from "./query.ts";

export async function startMcpServer(
	include: string | string[],
	transport: "stdio" | "http" = "stdio",
	port = 3000,
	skip: string[] = [],
	preserve: string[] = [],
	root = ".",
) {
	const { files, context } = await loadAndCompress(include, root, skip, true, preserve);

	const server = new McpServer({
		name: "code-agent",
		version: "0.1.0",
	});

	server.tool(
		"query_codebase",
		`Ask a question about the codebase. The entire codebase (${files.length} files, ${context.length.toLocaleString()} chars) is compressed and sent as context to an LLM. The LLM sees all source files with types/imports/comments stripped for token efficiency. Ask anything about architecture, functions, data flow, bugs, etc.`,
		{
			question: z.string().describe("Your question about the codebase"),
			model: z.string().optional().describe("OpenRouter model (default: anthropic/claude-sonnet-4)"),
		},
		async ({ question, model }) => {
			const answer = await queryCodebase(context, question, model);
			return {
				content: [{ type: "text" as const, text: answer }],
			};
		},
	);

	if (transport === "stdio") {
		const t = new StdioServerTransport();
		await server.connect(t);
		console.error("MCP server running on stdio");
	} else {
		const { WebStandardStreamableHTTPServerTransport } = await import(
			"@modelcontextprotocol/sdk/server/webStandardStreamableHttp.js"
		);
		const t = new WebStandardStreamableHTTPServerTransport({
			sessionIdGenerator: () => crypto.randomUUID(),
		});
		await server.connect(t);
		Deno.serve({ port }, (req: Request) => {
			const url = new URL(req.url);
			if (url.pathname === "/mcp" && req.method === "POST") {
				return t.handleRequest(req);
			}
			return new Response("code-agent MCP server. POST /mcp to interact.", { status: 200 });
		});
		console.error(`MCP server listening on http://localhost:${port}/mcp`);
	}
}
