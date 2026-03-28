// Query compressed codebase via OpenRouter.
// Uses callModel with get_source tool so the LLM can pull real source code.

import { OpenRouter, tool, stepCountIs } from "@openrouter/sdk";
import { z } from "zod/v4";
import type { SymbolIndex } from "./read.ts";

const client = new OpenRouter({
	apiKey: Deno.env.get("OPENROUTER_API_KEY"),
});

const SYSTEM_PROMPT = `You are a senior code analysis assistant. You will receive a compressed codebase followed by a question.

Compression format:
- Import statements removed (you have all the code)
- async/await, const/let/var, export keywords stripped
- Semicolons kept as statement delimiters, whitespace collapsed
- Comments removed, indentation flattened
- Type annotations MAY be preserved depending on config

The code logic is fully intact. Answer thoroughly. Reference files by their // path headers. Be specific — name files, functions, patterns.

You have a tool "get_source" that retrieves the original uncompressed source code for any symbol (function, class, type, etc.). ALWAYS use it when you want to show, cite, or analyze real code. The compressed code you see is for understanding the big picture — use get_source to pull the actual formatted source whenever you reference specific functions or code snippets.`;

/** Create a get_source tool bound to a symbol index. */
function makeGetSourceTool(symbolIndex: SymbolIndex) {
	return tool({
		name: "get_source",
		description: "Get original uncompressed source code for a symbol (function, class, type, interface, enum, method). Same symbol can exist in multiple files — pass file to disambiguate. For class methods use 'ClassName.method'.",
		inputSchema: z.object({
			symbol: z.string().describe("Symbol name to look up. For class methods: 'ClassName.method'"),
			file: z.string().optional().describe("File path substring to filter results (e.g. 'hooks/useDeposit')"),
		}),
		outputSchema: z.string(),
		execute: async ({ symbol, file }) => {
			const fileHint = file ? ` (file: ${file})` : "";
			const entries = symbolIndex.get(symbol);
			if (!entries || entries.length === 0) {
				console.error(`  get_source: "${symbol}"${fileHint} → not found`);
				return `Symbol "${symbol}" not found in index.`;
			}

			// Filter by file path substring if provided
			const filtered = file
				? entries.filter((e) => e.file.path.includes(file))
				: entries;

			if (filtered.length === 0) {
				const available = entries.map((e) => e.file.path).join(", ");
				console.error(`  get_source: "${symbol}"${fileHint} → no match (available: ${available})`);
				return `Symbol "${symbol}" not found in files matching "${file}". Available in: ${available}`;
			}

			// Extract original source for each match
			const parts: string[] = [];
			for (const { file: f, def } of filtered) {
				const lines = f.original.split("\n");
				const slice = lines.slice(def.startLine - 1, def.endLine).join("\n");
				parts.push(`// ${f.path}:${def.startLine}-${def.endLine} (${def.kind})\n${slice}`);
			}
			const totalLines = filtered.reduce((s, e) => s + (e.def.endLine - e.def.startLine + 1), 0);
			console.error(`  get_source: "${symbol}"${fileHint} → ${filtered.length} match(es), ${totalLines} lines`);
			return parts.join("\n\n");
		},
	});
}

/** Send compressed codebase + question to OpenRouter, return answer.
 *  If symbolIndex is provided, the LLM gets a get_source tool to pull real code. */
export async function queryCodebase(
	context: string,
	question: string,
	model = "x-ai/grok-4.1-fast",
	symbolIndex?: SymbolIndex,
): Promise<string> {
	// Without symbol index, fall back to simple chat.send (supports cacheControl)
	if (!symbolIndex || symbolIndex.size === 0) {
		const response = await client.chat.send({
			chatGenerationParams: {
				model,
				messages: [
					{
						role: "system",
						content: [
							{ type: "text" as const, text: SYSTEM_PROMPT },
							{
								type: "text" as const,
								text: `<code>\n${context}\n</code>`,
								cacheControl: { type: "ephemeral" as const },
							},
						],
					},
					{ role: "user", content: question },
				],
			},
		});
		// @ts-ignore — response type varies
		return response.choices?.[0]?.message?.content ?? "No response from model.";
	}

	// With symbol index: use callModel with get_source tool + agentic loop
	const getSourceTool = makeGetSourceTool(symbolIndex);

	const result = client.callModel({
		model,
		instructions: SYSTEM_PROMPT,
		input: [
			{ role: "system", content: `<code>\n${context}\n</code>` },
			{ role: "user", content: question },
		],
		tools: [getSourceTool],
		parallelToolCalls: true,
		stopWhen: stepCountIs(5),
		// Stable key so OpenRouter can cache the prompt across calls.
		// The codebase blob doesn't change between queries.
		promptCacheKey: "codebase-context",
	});

	return await result.getText() ?? "No response from model.";
}

// ── Inline smoke test ────────────────────────────────────────────────────
if (import.meta.main) {
	const { readCodebase, buildContext, buildSymbolIndex } = await import("./read.ts");

	const glob = Deno.args[0] ?? "src/**/*.ts";
	const question = Deno.args[1] ?? "What does this project do? Be concise.";

	console.log(`Reading codebase: ${glob}`);
	const files = await readCodebase(glob);
	const context = buildContext(files);
	const symbolIndex = buildSymbolIndex(files);
	console.log(`Context: ${context.length.toLocaleString()} chars from ${files.length} files`);
	console.log(`Symbols: ${symbolIndex.size} unique names\n`);

	console.log(`Question: ${question}\n`);
	const answer = await queryCodebase(context, question, undefined, symbolIndex);
	console.log(`Answer:\n${answer}`);
}
