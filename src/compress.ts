// Tree-sitter compression — strips compiler-only syntax that LLMs don't need.
// Ported from fast_code_graph/experiments/compress-external.ts, native tree-sitter.

import Parser from "tree-sitter";
// @ts-ignore — no types for grammar package
import TypeScript from "tree-sitter-typescript";

const tsParser = new Parser();
const tsxParser = new Parser();
// @ts-ignore — grammar types don't match exactly but work at runtime
tsParser.setLanguage(TypeScript.typescript);
// @ts-ignore
tsxParser.setLanguage(TypeScript.tsx);

const DELETE_TYPES = new Set(["readonly", "override_modifier", "declare"]);

/** What to preserve (i.e. NOT strip). Default: strip everything. */
export interface CompressOptions {
	preserve?: Set<string>;
}

/** A symbol extracted from the AST — function, class, method, type, etc. */
export interface SymbolDef {
	name: string;
	kind: string; // "function" | "class" | "method" | "interface" | "type" | "enum"
	startLine: number; // 1-indexed
	endLine: number;   // 1-indexed, inclusive
}

// Feature flags checked against preserve set
function strip(opts: CompressOptions, feature: string): boolean {
	return !opts.preserve?.has(feature);
}

const FUNCTION_TYPES = new Set([
	"function_declaration",
	"method_definition",
	"arrow_function",
	"function",
]);

type SyntaxNode = ReturnType<ReturnType<typeof tsParser.parse>["rootNode"]["child"]> & {
	type: string;
	text: string;
	startIndex: number;
	endIndex: number;
	children: SyntaxNode[];
};

// [start, end, replacement] — replacement defaults to "" (deletion)
type Op = [number, number, string?];

/** Walk the AST, collect edit operations (removals + replacements). */
function collectOps(
	source: string,
	node: SyntaxNode,
	parent: SyntaxNode | null,
	ops: Op[],
	opts: CompressOptions,
): void {
	// ── "imports" — nuke import statements ──────────────────────────────
	if (strip(opts, "imports") && node.type === "import_statement") {
		let end = node.endIndex;
		if (source[end] === "\n") end++;
		ops.push([node.startIndex, end]);
		return;
	}

	// ── "comments" — nuke comments ──────────────────────────────────────
	if (strip(opts, "comments") && node.type === "comment") {
		let end = node.endIndex;
		if (source[end] === "\n") end++;
		ops.push([node.startIndex, end]);
		return;
	}

	// ── "keywords" — strip export, async, await, const/let/var, etc. ───
	if (strip(opts, "keywords")) {
		if (node.type === "export_statement") {
			const kw = node.children.find((c: SyntaxNode) => c.type === "export");
			if (kw) ops.push([kw.startIndex, kw.endIndex + 1]);
		}

		if (FUNCTION_TYPES.has(node.type)) {
			const asyncKw = node.children.find((c: SyntaxNode) => c.type === "async");
			if (asyncKw) ops.push([asyncKw.startIndex, asyncKw.endIndex + 1]);
		}

		if (node.type === "await_expression") {
			const kw = node.children.find((c: SyntaxNode) => c.type === "await");
			if (kw) ops.push([kw.startIndex, kw.endIndex + 1]);
		}

		if (node.type === "lexical_declaration") {
			const kw = node.children.find((c: SyntaxNode) =>
				c.type === "const" || c.type === "let" || c.type === "var"
			);
			if (kw) ops.push([kw.startIndex, kw.endIndex + 1]);
		}

		if (DELETE_TYPES.has(node.type)) {
			let end = node.endIndex;
			if (source[end] === " ") end++;
			ops.push([node.startIndex, end]);
		}

		if (node.type === "accessibility_modifier" && node.text === "public") {
			let end = node.endIndex;
			if (source[end] === " ") end++;
			ops.push([node.startIndex, end]);
		}

		// Strip `function` keyword from declarations
		if (node.type === "function_declaration") {
			const kw = node.children.find((c: SyntaxNode) => c.type === "function");
			if (kw) ops.push([kw.startIndex, kw.endIndex + 1]);
		}
	}

	// ── "types" — strip type annotations, as/satisfies, return types ───
	if (strip(opts, "types")) {
		if (FUNCTION_TYPES.has(node.type)) {
			const ta = node.children.find((c: SyntaxNode) => c.type === "type_annotation");
			if (ta) ops.push([ta.startIndex, ta.endIndex]);
		}

		if (node.type === "variable_declarator" || node.type === "required_parameter") {
			const ta = node.children.find((c: SyntaxNode) => c.type === "type_annotation");
			if (ta) ops.push([ta.startIndex, ta.endIndex]);
		}

		if (node.type === "as_expression") {
			const idx = node.children.findIndex((c: SyntaxNode) => c.type === "as");
			if (idx >= 0) ops.push([node.children[idx]!.startIndex - 1, node.endIndex]);
		}

		if (node.type === "satisfies_expression") {
			const idx = node.children.findIndex((c: SyntaxNode) => c.type === "satisfies");
			if (idx >= 0) ops.push([node.children[idx]!.startIndex - 1, node.endIndex]);
		}
	}

	// ── "braces" — strip { } from function bodies, ( ) from params ─────
	if (strip(opts, "braces")) {
		// Strip { } from statement blocks inside functions
		if (node.type === "statement_block") {
			if (parent && FUNCTION_TYPES.has(parent.type)) {
				const open = node.children.find((c: SyntaxNode) => c.type === "{");
				const close = node.children.findLast((c: SyntaxNode) => c.type === "}");
				if (open) ops.push([open.startIndex, open.endIndex]);
				if (close) ops.push([close.startIndex, close.endIndex]);
			}
		}

		// Strip { } and commas from object destructuring: { a, b, ...rest } → a b ...rest
		if (node.type === "object_pattern") {
			for (const c of node.children) {
				if (c.type === "{" || c.type === "}") ops.push([c.startIndex, c.endIndex]);
				if (c.type === ",") ops.push([c.startIndex, c.endIndex]);
			}
		}

		// Strip [ ] and commas from array destructuring: [a, b] → a b
		if (node.type === "array_pattern") {
			for (const c of node.children) {
				if (c.type === "[" || c.type === "]") ops.push([c.startIndex, c.endIndex]);
				if (c.type === ",") ops.push([c.startIndex, c.endIndex]);
			}
		}

		// Keep ( ) on formal_parameters — functions without parens is too confusing.
		// But still strip commas between params.
		if (node.type === "formal_parameters") {
			for (const c of node.children) {
				if (c.type === ",") ops.push([c.startIndex, c.endIndex]);
			}
		}
	}

	// ── "hooks" — unwrap useCallback/useMemo ────────────────────────────
	if (strip(opts, "hooks") && node.type === "call_expression" && node.children.length === 2) {
		const callee = node.children[0]!;
		if (callee.type === "identifier" && (callee.text === "useCallback" || callee.text === "useMemo")) {
			const args = node.children[1]!;
			const arrowFn = args.children.find((c: SyntaxNode) =>
				c.type === "arrow_function" || c.type === "function"
			);
			if (arrowFn) {
				ops.push([node.startIndex, arrowFn.startIndex]);
				ops.push([arrowFn.endIndex, node.endIndex]);
			}
		}
	}

	// ── "jsx" — className→class, strip quotes/braces, unwrap parens ────
	if (strip(opts, "jsx")) {
		if (node.type === "property_identifier" && node.text === "className") {
			ops.push([node.startIndex, node.endIndex, "class"]);
		}

		if (node.type === "string" && node.children.length >= 2) {
			if (parent?.type === "jsx_attribute") {
				const first = node.children[0]!;
				const last = node.children[node.children.length - 1]!;
				if (first.type === "\"" || first.type === "'") ops.push([first.startIndex, first.endIndex]);
				if (last.type === "\"" || last.type === "'") ops.push([last.startIndex, last.endIndex]);
			}
		}

		if (node.type === "jsx_expression" && node.children.length === 3) {
			if (parent?.type === "jsx_attribute") {
				const inner = node.children[1]!;
				const simple = inner.type === "number" || inner.type === "identifier"
					|| inner.type === "true" || inner.type === "false"
					|| inner.type === "null" || inner.type === "undefined";
				if (simple) {
					ops.push([node.children[0]!.startIndex, node.children[0]!.endIndex]);
					ops.push([node.children[2]!.startIndex, node.children[2]!.endIndex]);
				}
			}
		}

		if (node.type === "parenthesized_expression" && node.children.length === 3) {
			const inner = node.children[1]!;
			if (inner.type.startsWith("jsx_")) {
				ops.push([node.children[0]!.startIndex, node.children[0]!.endIndex]);
				ops.push([node.children[2]!.startIndex, node.children[2]!.endIndex]);
			}
		}

		// Strip React fragments: <> ... </> → just the children
		if (node.type === "jsx_opening_element" && node.children.length === 2) {
			const first = node.children[0]!;
			const last = node.children[1]!;
			if (first.type === "<" && last.type === ">") {
				ops.push([node.startIndex, node.endIndex]);
			}
		}
		if (node.type === "jsx_closing_element" && node.children.length === 2) {
			const first = node.children[0]!;
			const last = node.children[1]!;
			if (first.type === "</" && last.type === ">") {
				ops.push([node.startIndex, node.endIndex]);
			}
		}

		if (node.type === "template_string") {
			const hasInterpolation = node.children.some((c: SyntaxNode) => c.type === "template_substitution");
			if (!hasInterpolation) {
				const first = node.children[0]!;
				const last = node.children[node.children.length - 1]!;
				if (first.type === "`") ops.push([first.startIndex, first.endIndex]);
				if (last.type === "`") ops.push([last.startIndex, last.endIndex]);
			}
		}
	}

	// Recurse into children
	for (const child of node.children) {
		collectOps(source, child as SyntaxNode, node, ops, opts);
	}
}

// ── Symbol extraction ───────────────────────────────────────────────────

const SYMBOL_DECL_TYPES = new Set([
	"function_declaration",
	"class_declaration",
	"interface_declaration",
	"type_alias_declaration",
	"enum_declaration",
]);

function getChildByType(node: SyntaxNode, type: string): SyntaxNode | undefined {
	return node.children.find((c: SyntaxNode) => c.type === type);
}

/** Walk AST, collect symbol definitions with line ranges. */
function collectSymbols(node: SyntaxNode, parent: SyntaxNode | null, grandparent: SyntaxNode | null, symbols: SymbolDef[]): void {
	// function, class, interface, type alias, enum — name is first identifier child
	if (SYMBOL_DECL_TYPES.has(node.type)) {
		const nameNode = getChildByType(node, "identifier") || getChildByType(node, "type_identifier");
		if (nameNode) {
			const kind = node.type === "function_declaration" ? "function"
				: node.type === "class_declaration" ? "class"
				: node.type === "interface_declaration" ? "interface"
				: node.type === "type_alias_declaration" ? "type"
				: "enum";
			symbols.push({
				name: nameNode.text,
				kind,
				startLine: node.startPosition.row + 1,
				endLine: node.endPosition.row + 1,
			});
		}
	}

	// method_definition — indexed as both methodName and ClassName.methodName
	if (node.type === "method_definition") {
		const nameNode = getChildByType(node, "property_identifier");
		if (nameNode) {
			symbols.push({
				name: nameNode.text,
				kind: "method",
				startLine: node.startPosition.row + 1,
				endLine: node.endPosition.row + 1,
			});
			// Also add ClassName.method if inside a class body
			if (parent?.type === "class_body" && grandparent?.type === "class_declaration") {
				const className = getChildByType(grandparent, "identifier");
				if (className) {
					symbols.push({
						name: `${className.text}.${nameNode.text}`,
						kind: "method",
						startLine: node.startPosition.row + 1,
						endLine: node.endPosition.row + 1,
					});
				}
			}
		}
	}

	// Arrow function / function expression assigned to a variable:
	// const foo = () => { ... }  or  const foo = function() { ... }
	if (node.type === "variable_declarator") {
		const nameNode = getChildByType(node, "identifier");
		const value = node.children[node.children.length - 1];
		if (nameNode && value && (value.type === "arrow_function" || value.type === "function")) {
			symbols.push({
				name: nameNode.text,
				kind: "function",
				startLine: node.startPosition.row + 1,
				endLine: node.endPosition.row + 1,
			});
		}
	}

	for (const child of node.children) {
		collectSymbols(child as SyntaxNode, node, parent, symbols);
	}
}

/** Extract all symbol definitions from source. */
export function extractSymbols(source: string, isTsx = false): SymbolDef[] {
	const parser = isTsx ? tsxParser : tsParser;
	const tree = parser.parse(source);
	const root = tree.rootNode as unknown as SyntaxNode;
	const symbols: SymbolDef[] = [];
	collectSymbols(root, null, null, symbols);
	return symbols;
}

// ── Import extraction ───────────────────────────────────────────────────

/** Extract raw import paths from source (e.g. "./compress.ts", "react", "@std/fs"). */
export function extractImports(source: string, isTsx = false): string[] {
	const parser = isTsx ? tsxParser : tsParser;
	const tree = parser.parse(source);
	const root = tree.rootNode as unknown as SyntaxNode;
	const imports: string[] = [];

	// Imports are always top-level children
	for (const child of root.children) {
		if (child.type !== "import_statement") continue;
		// Find the string node → string_fragment child has the raw path
		const strNode = child.children.find((c: SyntaxNode) => c.type === "string");
		if (!strNode) continue;
		const frag = strNode.children.find((c: SyntaxNode) => c.type === "string_fragment");
		if (frag) imports.push(frag.text);
	}
	return imports;
}

/** Compress TypeScript/TSX source by removing compiler-only syntax. */
export function compressSource(source: string, isTsx = false, opts: CompressOptions = {}): string {
	const parser = isTsx ? tsxParser : tsParser;
	const tree = parser.parse(source);
	const root = tree.rootNode as unknown as SyntaxNode;
	const ops: Op[] = [];
	collectOps(source, root, null, ops, opts);

	// Sort ascending by start position for single-pass building
	ops.sort((a, b) => a[0] - b[0]);

	// Single-pass: walk forward through source, copy gaps between ops
	const parts: string[] = [];
	let cursor = 0;
	for (const [start, end, replacement] of ops) {
		if (start < cursor) continue; // overlapping op, skip
		if (start > cursor) parts.push(source.slice(cursor, start));
		if (replacement) parts.push(replacement);
		cursor = end;
	}
	if (cursor < source.length) parts.push(source.slice(cursor));

	// Collapse all whitespace — semicolons are the delimiters now
	return parts.join("").replace(/\s+/g, " ").trim();
}

/** Compress a file, detecting TSX from extension. */
export function compressFile(source: string, filePath: string, opts: CompressOptions = {}): string {
	return compressSource(source, filePath.endsWith(".tsx"), opts);
}

// ── Inline smoke test ────────────────────────────────────────────────────
if (import.meta.main) {
	const file = Deno.args[0] ?? "src/compress.ts";
	const source = await Deno.readTextFile(file);
	const compressed = compressFile(source, file);
	const symbols = extractSymbols(source, file.endsWith(".tsx"));

	const savedPct = ((1 - compressed.length / source.length) * 100).toFixed(1);
	console.log(`═${"═".repeat(68)}═`);
	console.log(`  File: ${file}`);
	console.log(`  Original:   ${source.length.toLocaleString()} chars  (${source.split("\n").length} lines)`);
	console.log(`  Compressed: ${compressed.length.toLocaleString()} chars  (${compressed.split("\n").length} lines)`);
	console.log(`  Saved:      ${(source.length - compressed.length).toLocaleString()} chars  (${savedPct}%)`);
	console.log(`  Symbols:    ${symbols.length}`);
	console.log(`═${"═".repeat(68)}═`);
	console.log();
	for (const s of symbols) {
		console.log(`  ${s.kind.padEnd(10)} ${s.name.padEnd(30)} L${s.startLine}-${s.endLine}`);
	}
}
