// Measure actual token savings from compression — not chars, TOKENS.
// Usage: deno run -A experiments/measure-tokens.ts --config examples/project.json --root /path/to/project

import { encode } from "npm:gpt-tokenizer@2.8.1";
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

let totalOrigChars = 0;
let totalOrigTokens = 0;
let totalCompChars = 0;
let totalCompTokens = 0;

const perFile: { path: string; origTokens: number; compTokens: number; savedTokens: number; savedPct: string }[] = [];

for (const f of files) {
	const origTokens = encode(f.original).length;
	const compTokens = encode(f.compressed).length;
	const saved = origTokens - compTokens;
	const savedPct = origTokens > 0 ? ((saved / origTokens) * 100).toFixed(1) : "0";

	totalOrigChars += f.original.length;
	totalOrigTokens += origTokens;
	totalCompChars += f.compressed.length;
	totalCompTokens += compTokens;

	perFile.push({ path: f.path, origTokens, compTokens, savedTokens: saved, savedPct });
}

perFile.sort((a, b) => b.savedTokens - a.savedTokens);

console.log(`\n${"═".repeat(80)}`);
console.log(`  FILES: ${files.length}`);
console.log(`  CHARS:  ${totalOrigChars.toLocaleString()} → ${totalCompChars.toLocaleString()}  (${((1 - totalCompChars / totalOrigChars) * 100).toFixed(1)}% saved)`);
console.log(`  TOKENS: ${totalOrigTokens.toLocaleString()} → ${totalCompTokens.toLocaleString()}  (${((1 - totalCompTokens / totalOrigTokens) * 100).toFixed(1)}% saved)`);
console.log(`  CHARS/TOKEN ratio: ${(totalOrigChars / totalOrigTokens).toFixed(2)} orig → ${(totalCompChars / totalCompTokens).toFixed(2)} compressed`);
console.log(`${"═".repeat(80)}\n`);

console.log("Top 20 files by token savings:");
for (const f of perFile.slice(0, 20)) {
	console.log(`  ${f.path.padEnd(60)} ${f.origTokens.toString().padStart(6)} → ${f.compTokens.toString().padStart(6)}  (${f.savedPct}%)`);
}
