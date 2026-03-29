# code-agent

Compress a TypeScript/TSX codebase with tree-sitter, query it with an LLM via OpenRouter. The entire codebase fits in a single prompt — the LLM sees all your code and can pull real source via tool calls.

## What it does

1. **Reads** all files matching your globs
2. **Compresses** each file with tree-sitter — strips imports, comments, keywords (`async`/`await`/`const`/`export`), whitespace, optionally types/braces/JSX noise
3. **Builds a symbol index** — every function, class, method, interface, type, and enum with line ranges
4. **Orders files by dependency graph** — topological sort so related code is adjacent in context
5. **Sends it all** to an LLM with a `get_source` tool so the model can pull real uncompressed source by symbol name

Typical compression: **30-40% character reduction**, enough to fit a 300K LOC React codebase into a 1M-2M context model.

## Setup

Requires [Deno](https://deno.land/) and an [OpenRouter](https://openrouter.ai/) API key.

```bash
# Install dependencies (native tree-sitter, needs compilation)
deno install

# Set your API key
echo 'OPENROUTER_API_KEY=sk-or-v1-...' > .env
```

## Usage

### One-shot query

```bash
# Query your own codebase
deno run -A src/main.ts query "src/**/*.ts" "What does this project do?"

# With a config file
deno run -A src/main.ts query dummy "Where is the auth logic?" --config examples/project.json

# Specify model
deno run -A src/main.ts query "src/**/*.ts" "Find bugs" --model anthropic/claude-sonnet-4
```

Default model: `x-ai/grok-4.1-fast` (2M context window).

### MCP server (for Claude Code, etc.)

```bash
# stdio transport (default, for Claude Code)
deno run -A src/main.ts mcp "src/**/*.ts"

# HTTP transport
deno run -A src/main.ts mcp "src/**/*.ts" --http --port 3000

# With config
deno run -A src/main.ts mcp dummy --config examples/project.json
```

#### Claude Code integration

Add to `.mcp.json` in your project root:

```json
{
  "mcpServers": {
    "code-agent": {
      "command": "deno",
      "args": ["run", "-A", "/path/to/code-agent/src/main.ts", "mcp", "--config", "examples/project.json"],
      "env": {
        "OPENROUTER_API_KEY": "sk-or-v1-..."
      }
    }
  }
}
```

## Config file

JSON file with globs, skip patterns, and compression options:

```json
{
  "root": "/path/to/project",
  "include": ["src/**/*.ts", "src/**/*.tsx"],
  "skip": [
    "**/idl.ts",
    "**/constants.ts",
    "**/constants/index.ts",
    "**/*.generated.ts"
  ],
  "preserve": ["types"]
}
```

| Field | Description |
|-------|-------------|
| `root` | Root directory for glob resolution (default: `.`) |
| `include` | Glob patterns for files to include |
| `skip` | Glob patterns to exclude (on top of built-in `.d.ts` and `.test.ts` skips) |
| `preserve` | Features to keep instead of stripping: `imports`, `comments`, `types`, `keywords`, `braces`, `jsx`, `hooks` |

By default everything is stripped for maximum compression. Add items to `preserve` to keep them.

## How it works

### Compression (`src/compress.ts`)

Tree-sitter parses each file into an AST. A single pass collects edit operations (removals and replacements), sorts them, and rebuilds the source. Post-processing collapses all whitespace.

What gets stripped (by default):
- Import statements
- Comments
- `export`, `async`, `await`, `const`, `let`, `var`, `function` keywords
- `public`, `readonly`, `override`, `declare` modifiers
- Type annotations, `as` expressions, `satisfies` expressions
- `{` `}` from function bodies, destructuring patterns
- JSX noise: `className` → `class`, quote stripping, fragment removal, `useCallback`/`useMemo` unwrapping

### Symbol index

During AST traversal, all symbol definitions are extracted with their line ranges:
- Functions (declarations and arrow functions assigned to variables)
- Classes, methods (`ClassName.method` format supported)
- Interfaces, type aliases, enums

The LLM gets a `get_source` tool to look up any symbol and retrieve the original uncompressed source.

### Dependency ordering

Import statements are parsed from each file to build a dependency graph. Files are topologically sorted so dependencies appear before dependents — the LLM sees utility functions before the components that use them.

### Query flow

```
files → compress + extract symbols + extract imports
      → topo sort → build context string
      → send to LLM with get_source tool
      → model calls get_source as needed → returns answer
```

## Output

All diagnostics go to stderr, the LLM answer goes to stdout:

```
Reading: src/**/*.ts, src/**/*.tsx              ← stderr
Skipping: **/idl.ts, **/constants.ts
Preserving: types
  Symbols:      5,535 (4,338 unique names)
  Files:        2221
  Original:     6,131,174 chars
  Compressed:   3,775,026 chars
  Saved:        2,356,148 chars (38.4%)

  Load+compress: 22.2s
  get_source: "useSwapForm" → 1 match(es), 798 lines
  get_source: "useBorrowForm" → 1 match(es), 187 lines
  LLM query:     213.9s

The useSwapForm hook is located in...                ← stdout
```

## Architecture

```
src/
  compress.ts   — tree-sitter compression + symbol/import extraction
  read.ts       — glob files, compress, build symbol index, topo sort
  query.ts      — OpenRouter callModel with get_source tool
  mcp.ts        — MCP server (stdio/http) with query_codebase tool
  main.ts       — CLI entry point
```
