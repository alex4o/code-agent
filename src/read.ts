// Read files by glob, compress with tree-sitter for minimal ctx.
// Per-file so we can examine independently.
// Agent can extract specific ranges like src/file.ts#L111-124

import { expandGlob } from "jsr:@std/fs@1/expand-glob";
import { compressFile, extractSymbols } from "./compress.ts";
import type { CompressOptions, SymbolDef } from "./compress.ts";

export type { SymbolDef } from "./compress.ts";

export interface CompressedFile {
	path: string;
	original: string;
	compressed: string;
	symbols: SymbolDef[];
}

/** Map from symbol name → all locations across files. */
export type SymbolIndex = Map<string, Array<{ file: CompressedFile; def: SymbolDef }>>;

/** Build a flat lookup index: symbol name → [{file, def}, ...] */
export function buildSymbolIndex(files: CompressedFile[]): SymbolIndex {
	const index: SymbolIndex = new Map();
	for (const file of files) {
		for (const def of file.symbols) {
			let entries = index.get(def.name);
			if (!entries) {
				entries = [];
				index.set(def.name, entries);
			}
			entries.push({ file, def });
		}
	}
	return index;
}

export interface CodebaseConfig {
	include: string[];
	skip?: string[];
	/** Root directory for glob resolution. Defaults to "." */
	root?: string;
	/** Features to preserve (disable stripping). By default everything is stripped.
	 *  Options: "imports" | "comments" | "types" | "keywords" | "braces" | "jsx" | "hooks" */
	preserve?: string[];
}

/** Load config from a JSON file. Returns null if not found. */
export async function loadConfig(path: string): Promise<CodebaseConfig | null> {
	try {
		const text = await Deno.readTextFile(path);
		return JSON.parse(text) as CodebaseConfig;
	} catch {
		return null;
	}
}

/** Check if a path matches any of the skip globs (simple glob matching). */
function matchesAny(path: string, patterns: string[]): boolean {
	return patterns.some((pattern) => {
		// Convert glob to regex: ** = anything, * = anything except /
		const re = new RegExp(
			"^" + pattern
				.replace(/[.+^${}()|[\]\\]/g, "\\$&")
				.replace(/\*\*/g, "§§")
				.replace(/\*/g, "[^/]*")
				.replace(/§§/g, ".*")
			+ "$"
		);
		return re.test(path);
	});
}

// Always skip these — never useful for LLM context
const BUILTIN_SKIP = [
	/\.d\.ts$/,
	/\.(test|spec)\.(ts|tsx|js|jsx)$/,
];

/** Glob files and compress each one independently. */
export async function readCodebase(
	includeGlobs: string | string[],
	root = ".",
	skipGlobs: string[] = [],
	compressOpts: CompressOptions = {},
): Promise<CompressedFile[]> {
	const globs = Array.isArray(includeGlobs) ? includeGlobs : [includeGlobs];
	const files: CompressedFile[] = [];
	const seen = new Set<string>();

	const entries: string[] = [];
	for (const glob of globs) {
		for await (const entry of expandGlob(glob, { root, includeDirs: false })) {
			if (seen.has(entry.path)) continue;
			seen.add(entry.path);
			if (BUILTIN_SKIP.some((re) => re.test(entry.name))) continue;
			entries.push(entry.path);
		}
	}
	entries.sort();

	const absRoot = Deno.realPathSync(root);

	// Filter and build relative paths
	const toProcess: { absPath: string; relPath: string }[] = [];
	for (const absPath of entries) {
		const relPath = absPath.startsWith(absRoot + "/")
			? absPath.slice(absRoot.length + 1)
			: absPath;
		if (skipGlobs.length > 0 && matchesAny(relPath, skipGlobs)) continue;
		toProcess.push({ absPath, relPath });
	}

	// Read all files in parallel, compress sequentially (tree-sitter is native/single-threaded)
	const BATCH = 64;
	for (let i = 0; i < toProcess.length; i += BATCH) {
		const batch = toProcess.slice(i, i + BATCH);
		const sources = await Promise.all(
			batch.map(({ absPath }) => Deno.readTextFile(absPath).catch(() => null))
		);
		for (let j = 0; j < batch.length; j++) {
			const source = sources[j];
			if (source === null) continue;
			try {
				const relPath = batch[j]!.relPath;
				const compressed = compressFile(source, relPath, compressOpts);
				const symbols = extractSymbols(source, relPath.endsWith(".tsx"));
				files.push({ path: relPath, original: source, compressed, symbols });
			} catch {
				// Skip files that fail to parse
			}
		}
	}

	return files;
}

/** Build a single context string from compressed files with file headers. */
export function buildContext(files: CompressedFile[]): string {
	return files
		.map((f) => `// ${f.path}\n${f.compressed}`)
		.join("\n\n");
}

/** Log compression stats to stderr. */
export function logStats(files: CompressedFile[], verbose = false): void {
	const totalOrig = files.reduce((s, f) => s + f.original.length, 0);
	const totalComp = files.reduce((s, f) => s + f.compressed.length, 0);
	const ratio = ((1 - totalComp / totalOrig) * 100).toFixed(1);

	console.error(`  Files:        ${files.length}`);
	console.error(`  Original:     ${totalOrig.toLocaleString()} chars`);
	console.error(`  Compressed:   ${totalComp.toLocaleString()} chars`);
	console.error(`  Saved:        ${(totalOrig - totalComp).toLocaleString()} chars (${ratio}%)`);

	if (verbose) {
		console.error();
		for (const f of files) {
			const pct = f.original.length > 0 ? ((1 - f.compressed.length / f.original.length) * 100).toFixed(0) : "0";
			console.error(`  ${f.path.padEnd(40)} ${f.original.length.toString().padStart(6)} → ${f.compressed.length.toString().padStart(6)}  (${pct}%)`);
		}
	}
	console.error();
}

/** Load config, read codebase, log stats, return files + context. One call does it all. */
export async function loadAndCompress(
	include: string | string[],
	root = ".",
	skip: string[] = [],
	verbose = false,
	preserve: string[] = [],
): Promise<{ files: CompressedFile[]; context: string; symbolIndex: SymbolIndex }> {
	const globs = Array.isArray(include) ? include : [include];
	console.error(`Reading: ${globs.join(", ")}`);
	if (skip.length > 0) console.error(`Skipping: ${skip.join(", ")}`);
	if (preserve.length > 0) console.error(`Preserving: ${preserve.join(", ")}`);

	const compressOpts: CompressOptions = preserve.length > 0 ? { preserve: new Set(preserve) } : {};
	const files = await readCodebase(include, root, skip, compressOpts);
	const context = buildContext(files);
	const symbolIndex = buildSymbolIndex(files);

	const totalSymbols = files.reduce((s, f) => s + f.symbols.length, 0);
	console.error(`  Symbols:      ${totalSymbols.toLocaleString()} (${symbolIndex.size.toLocaleString()} unique names)`);
	logStats(files, verbose);
	return { files, context, symbolIndex };
}

/**
 * Extract a line range from original source.
 * Format: "src/file.ts#L111-124" or "src/file.ts#L42"
 * Returns original (uncompressed) source for that range.
 */
export function extractRange(files: CompressedFile[], ref: string): string | null {
	const match = ref.match(/^(.+?)#L(\d+)(?:-(\d+))?$/);
	if (!match) return null;

	const [, filePath, startStr, endStr] = match;
	const file = files.find((f) => f.path === filePath);
	if (!file) return null;

	const lines = file.original.split("\n");
	const start = parseInt(startStr!, 10) - 1; // 1-indexed to 0-indexed
	const end = endStr ? parseInt(endStr, 10) : start + 1;

	return `// ${ref}\n${lines.slice(start, end).join("\n")}`;
}

// ── Inline smoke test ────────────────────────────────────────────────────
if (import.meta.main) {
	const pattern = Deno.args[0] ?? "src/**/*.ts";
	console.log(`Scanning: ${pattern}\n`);

	const files = await readCodebase(pattern);
	console.log(`Found ${files.length} files\n`);

	for (const f of files) {
		const savedPct = ((1 - f.compressed.length / f.original.length) * 100).toFixed(1);
		console.log(`  ${f.path.padEnd(50)} ${f.original.length.toString().padStart(6)} → ${f.compressed.length.toString().padStart(6)}  (${savedPct}%)`);
	}

	const totalOrig = files.reduce((s, f) => s + f.original.length, 0);
	const totalComp = files.reduce((s, f) => s + f.compressed.length, 0);
	console.log(`\n  Total: ${totalOrig.toLocaleString()} → ${totalComp.toLocaleString()} chars  (${((1 - totalComp / totalOrig) * 100).toFixed(1)}%)`);

	const ctx = buildContext(files);
	console.log(`\n  Context length: ${ctx.length.toLocaleString()} chars`);
}
