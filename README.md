# ollama-sdk-starter

A runnable starter for [`@nemesis-oss/ollama-sdk`](https://www.npmjs.com/package/@nemesis-oss/ollama-sdk) — the production-grade TypeScript SDK for Ollama. Nine focused demos covering the patterns developers reach for first:

| Demo | What it shows | SDK features |
|---|---|---|
| `src/01-structured-output.ts` | Unstructured support ticket → typed, validated data | `chatWithSchema` + Zod, `formatTelemetry` |
| `src/02-tool-calling-agent.ts` | Autonomous loop that chains two tools across turns | `Agent`, `defineTool`, `ToolRegistry`, guardrails (`maxIterations`, `maxToolCalls`, cycle detection), loop hooks |
| `src/03-streaming-reasoning.ts` | Token-by-token answers with visible chain-of-thought | streaming `thinking`/`token` events, `think: true`, `stream.finalResult` |
| `src/04-rag-embed-batch.ts` | Full RAG loop: embed corpus → rank → answer from context | `embedBatch` (bounded batches + progress), `embed`, cosine retrieval, context injection |
| `src/05-mcp-tools.ts` | MCP tools discovered and executed inside an Agent | `loadMcpTools`, paginated discovery, JSON-Schema argument validation, `structuredContent` results |
| `src/06-filesystem-mcp.ts` | **Real** filesystem MCP server over stdio (never mocked) | `connectStdioMcpClient`, `@modelcontextprotocol/server-filesystem`, real tool execution |
| `src/07-multi-agent-router.ts` | Autonomous routing pipeline dispatching to specialist models | Multi-model orchestration, prompt classification, tool execution |
| `src/08-kv-cache-session.ts` | Multi-turn sessions with prompt-prefix reuse and in-place compaction | `client.session`, `ConversationSession`, `cacheStats`, `session.compact` |
| `src/09-opencode-multi-agent.ts` | Multi-agent Studio (`Plan → Build → Verify → Review → Revise`) across dynamically discovered free OpenCode Go models with ANSI TUI, streaming, syntax highlighting, `tsc` verification, and JSONL traces | `OpenCodeGoClient`, `listModels`, `usage`, `session.chatStream`, `onLifecycleEvent`, `logger` |

## Quick start (zero daemon required)

```bash
npm install
npm run demo        # runs demos 1–6
npm run demo:all    # runs all 8 demos
```

With no environment variables set, the starter runs in **DEMO mode**: it boots the SDK's own in-memory mock server (`@nemesis-oss/ollama-sdk/testing`) with scripted routes, so every demo executes end-to-end with **no network, no Ollama daemon, no GPU**. The route registrations in each demo file are themselves working examples of how to script the mock server in your own tests.

## Live mode (OpenCode Go free tier)

When `OPENCODE_API_KEY` is set (in `.env` or your shell) and `OLLAMA_PROVIDER` is not set to `ollama`, chat/streaming/agent demos automatically boot a local loopback bridge (`src/support/opencode-bridge.ts`, bound to `127.0.0.1:0`) backed by `OpenCodeGoClient`:

- **Dynamic free-model discovery** (`src/support/opencode-models.ts`): queries `GET /v1/models` at startup and selects zero-cost chat models dynamically (no hardcoded model IDs). Override with `OPENCODE_MODEL`, `OPENCODE_PLANNER_MODEL`, `OPENCODE_BUILDER_MODEL`, or `OPENCODE_REVIEWER_MODEL`.
- **Embeddings (`demo:rag`):** OpenCode Go has no free embedding model; set `OLLAMA_BASE_URL` alongside `OPENCODE_API_KEY` to proxy `/api/embed` to a local Ollama daemon.
- **Privacy:** Check the startup privacy summary printed from live catalog metadata (contributor tier models typically report `training=true, zdr=false` — avoid sensitive prompts).
- **Allowance guard:** Kept off for zero-cost models so they remain usable even when the monthly Go allowance window is at `100%`.

Copy `.env.example` to `.env` for a quick template of all supported variables.

```bash
export OPENCODE_API_KEY=oc_sk_...

npm run demo:structured
npm run demo:agent
npm run demo:streaming
npm run demo:opencode-multi-agent
npm run demo:opencode-multi-agent -- --show-thinking --task "Write a TypeScript LRU cache"
```

Demo 9 flags:

- `--lang ts|ruby` — target language (default: `ts`; runs `tsc --strict` or `ruby -w -c` during Verify)
- `--preset default|oop` — task & prompt preset (`oop` adds single-responsibility/composition guidance)
- `--show-thinking` — stream dimmed reasoning deltas live instead of the compact ticker
- `--task "..."` (or positional args) — override the default task
- `--max-tokens N` — override per-stage token limit (default: `8192`)
- `--no-verify` — skip the `tsc --noEmit --strict` / `ruby -w -c` verification stage
- `--no-log` — skip writing the redacted JSONL trace under `logs/`

Demo 9 also renders fenced TypeScript/JavaScript/JSON/Ruby code blocks with zero-dependency streaming ANSI syntax highlighting, line numbers, inline prose formatting, and `VERDICT` badges (`src/support/code-highlight.ts`, disabled automatically on non-TTY stdout), and logs structured `http.*`, `span.*`, `usage.*`, and `verify.code` events to `logs/opencode-multi-agent-<runId>.jsonl` (gitignored).

## Live mode (real Ollama)

```bash
export OLLAMA_PROVIDER=ollama       # required only if OPENCODE_API_KEY is also set
export OLLAMA_BASE_URL=http://localhost:11434
export OLLAMA_MODEL=qwen3:8b        # default: llama3.2

npm run demo
```

Notes for live mode:

- Demo 3 passes `think: true` — use a reasoning model (`qwen3:8b`, `deepseek-r1:8b`, …) to see thinking deltas; non-reasoning models simply skip them.
- Demo 1's schema works on any model that supports `format` (structured output).
- Demo 2 and 5 need any tools-capable model; the agent auto-validates that via `/api/show` before starting.
- Demo 4 needs an embedding model — set `OLLAMA_EMBED_MODEL` (default: `nomic-embed-text`).
- Demo 6's MCP side is **always real**: it spawns the official filesystem MCP server over stdio (requires only Node — the two `@modelcontextprotocol/*` packages are already dependencies). In live mode a real model decides which filesystem tools to call; in demo mode the scripted chat still executes real tools against `mcp-workspace/`. Swap in any other stdio MCP server by changing `command`/`args` in `connectStdioMcpClient`.
- Demo 5's in-memory MCP server can be swapped for a real one via `@nemesis-oss/ollama-sdk/mcp/stdio` or `/mcp/http` — demo 6 shows exactly how.
- Ollama Cloud: point `OLLAMA_BASE_URL` at the cloud host and set `OLLAMA_API_KEY` instead.

## One-at-a-time

```bash
npm run demo:structured
npm run demo:agent
npm run demo:streaming
npm run demo:rag
npm run demo:mcp
npm run demo:filesystem
npm run demo:router
npm run demo:cache
npm run demo:opencode-multi-agent
```

## Where to go next

Each demo file is ~100 lines of commented, copy-pasteable code. From there, the SDK's own docs-site (in the repo's `docs-site/`) has dedicated guides for every feature surface: agents, streaming, structured output, failover, MCP integration, testing, and the OpenAI/Anthropic compatibility bridges. The repo's `examples/` directory covers ~20 more scenarios (vision, embeddings, custom GGUF publishing, speculative decoding, sessions with KV-cache stats…), and `lab/` is a runnable tour of everything.

## Requirements

- Node.js >= 20
- Ruby (optional — only needed for `--lang ruby` `ruby -w -c` verification in Demo 9)
- No other services — unless you opt into live mode
