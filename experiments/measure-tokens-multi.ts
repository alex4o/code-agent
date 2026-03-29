// Compare token counts across tokenizers: GPT (cl100k_base) vs Anthropic (Claude)
// Usage: deno run -A experiments/measure-tokens-multi.ts --config examples/project.json --root /path/to/project

import { encode as gptEncode } from "npm:gpt-tokenizer@2.8.1";
import { countTokens as claudeCount } from "npm:@anthropic-ai/tokenizer@0.0.4";
import { loadConfig, loadAndCompress } from "../src/read.ts";

const args = Deno.args;
const configIdx = args.indexOf("--config");
const rootIdx = args.indexOf("--root");

let include: string[];
let skip: string[];
let preserve: string[];
let root: string;

if (configIdx >= 0) {
	const config = await loadConfig(args[configIdx + 1]!);
	if (!config) { console.error("Failed to load config"); Deno.exit(1); }
	include = config.include;
	skip = config.skip ?? [];
	preserve = config.preserve ?? [];
	root = rootIdx >= 0 ? args[rootIdx + 1]! : ".";
} else {
	include = [args[0] ?? "src/**/*.ts"];
	root = args[1] ?? ".";
	skip = [];
	preserve = [];
}

const { files } = await loadAndCompress(include, root, skip, false, preserve);

let gptOrig = 0, gptComp = 0;
let claudeOrig = 0, claudeComp = 0;

for (const f of files) {
	gptOrig += gptEncode(f.original).length;
	gptComp += gptEncode(f.compressed).length;
	claudeOrig += claudeCount(f.original);
	claudeComp += claudeCount(f.compressed);
}

console.log(`\n${"═".repeat(80)}`);
console.log(`  FILES: ${files.length}`);
console.log();
console.log(`  GPT (cl100k_base):`);
console.log(`    Original:   ${gptOrig.toLocaleString()} tokens`);
console.log(`    Compressed: ${gptComp.toLocaleString()} tokens`);
console.log(`    Saved:      ${(gptOrig - gptComp).toLocaleString()} tokens (${((1 - gptComp / gptOrig) * 100).toFixed(1)}%)`);
console.log();
console.log(`  Claude (Anthropic):`);
console.log(`    Original:   ${claudeOrig.toLocaleString()} tokens`);
console.log(`    Compressed: ${claudeComp.toLocaleString()} tokens`);
console.log(`    Saved:      ${(claudeOrig - claudeComp).toLocaleString()} tokens (${((1 - claudeComp / claudeOrig) * 100).toFixed(1)}%)`);
console.log();
console.log(`  Difference: Claude uses ${((claudeComp / gptComp - 1) * 100).toFixed(1)}% ${claudeComp > gptComp ? "more" : "fewer"} tokens than GPT`);
console.log(`${"═".repeat(80)}`);
