<div align="center">

# Context Memory

**Durable, cross-session memory and a project knowledge graph for
[OpenCode](https://opencode.ai) and other coding agents** — zero-dependency,
anti-rot, queryable: reduces context overhead through structured digests and
selective retrieval.

[![Ko-Fi](https://ko-fi.com/img/githubbutton_sm.svg)](https://ko-fi.com/cantor224)

</div>

---

## What it does

Long OpenCode sessions compact away their history. **Context Memory** makes sure
nothing durable is lost:

- **🗜️ Owns compaction** — the `compaction` hook distills the transcript delta into a
  structured `digest.md` and returns it as the compaction summary. OpenCode's own
  re-summarization is skipped entirely; same model call, better output.
- **📌 Injects the pointer** — a `context` hook adds the digest pointer to system
  instructions on *every* model call, with a per-model reserved token budget and a
  stale-digest nudge.
- **🧠 Builds a knowledge graph** — after each compaction, fresh digest entries are
  extracted by an LLM pass into typed nodes (decisions, problems, goals, files,
  terms, constraints, artifacts) in a per-project SQLite graph with FTS5 search.
- **🔎 Three query tools** — `context_graph_search`, `context_graph_expand`, and
  `context_graph_evidence` let any future session resume with O(queries), not
  O(tokens). Every node traces back to the digest entry — and the raw session —
  that produced it.
- **🔁 Anti-rot** — idempotent upserts survive re-compaction; when a new decision
  contradicts an old one, a `supersedes` edge links them and the old node flips to
  `superseded`. Supersede is atomic (endpoint-validated, single transaction) and
  re-upserts never resurrect a superseded node on an omitted/invalid status.
- **🔍 Keyword recall** — `memory_lookup` pages the digest's INDEX / ARCHIVE on
  demand.
- **🛡️ Durable writes** — every digest write is atomic (UUID temp file + rename)
  and the context hook re-reads under the per-session lock before writing the
  budget, so concurrent compaction writes can't clobber each other. Multiline
  field values are escaped on render, so embedded `Outcome:` / `###` lines
  can't be mistaken for new fields or ARCHIVE headings.

## Pipeline

```mermaid
flowchart LR
    T[Session transcript] -->|compaction hook| D[distill.md digest<br/>HOT · INDEX · ARCHIVE]
    D -->|event.result| S[Compaction summary<br/>HOT + pointer]
    D -->|extractNodes| G[(Project graph<br/>SQLite + FTS5)]
    G -->|context_graph_*| R[Future sessions<br/>search · expand · evidence]
    R -->|evidence hop| D
```

## Storage

| Path | Lifetime |
|---|---|
| `%TEMP%\opencode\session-memory\<sessionID>\digest.md` | disposable raw material |
| `%LOCALAPPDATA%\opencode-context-graph\<project-key>\graph.db` | durable, per project |

Project key = first 16 hex chars of `sha256(normalize(projectDir))`.

## Install

**Zero dependencies.** The plugin is plain TypeScript loaded natively by OpenCode —
`@opencode/plugin` resolves from the OpenCode binary itself, so there is no
`npm install` step anywhere.

### Manual

Copy the plugin folder into your project (or your global config):

```
your-project/
└── .opencode/
    └── plugins/
        └── context-memory/   ← copy this folder here
```

```powershell
# project scope (from the repo root)
Copy-Item -Recurse .opencode\plugins\context-memory "$env:USERPROFILE\your-project\.opencode\plugins\"
```

It auto-loads on the next `opencode` run. Verify with the tool catalog
(`memory_lookup`, `context_graph_search`, …) or the `[context-memory] loaded` log line.

### 🤖 With an agent

Point your agent (Claude Code, Codex, OpenCode, …) at this repo's page and say
*"install the plugin from here"*. The repo ships an [AGENTS.md](AGENTS.md) with
machine-readable setup instructions: requirements, install steps for project and
global scope, verification, and troubleshooting. The agent does the rest.

### Options

Auto-loads with sane defaults. To override, use the object form in `opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "./.opencode/plugins/context-memory",
      "options": {
        "reserved": { "percent": "5%", "of": "window" },
        "distillModel": { "providerID": "anthropic", "id": "claude-haiku-..." },
        "maxAgeDays": 14,
        "extractModel": { "providerID": "openai", "id": "gpt-4o-mini" },
        "graphDir": "C:\\custom\\graph-root",
        "maxNodes": 30,
        "maxCandidates": 10,
        "maxAgeHours": 1
      }
    }
  ]
}
```

| Option | Default | Meaning |
|---|---|---|
| `reserved` | `4000` | Reserved context budget for the pointer — flat number or `{ percent, of: "window" \| "output" }` (clamped 2k–16k) |
| `dir` | `%TEMP%\opencode\session-memory` | Digest root |
| `distillModel` | session model | Model for the distill call |
| `maxAgeDays` | `14` | Digest dirs older than this are swept at load |
| `extractModel` | `distillModel ?? session` | Model for graph extraction |
| `graphDir` | `%LOCALAPPDATA%\opencode-context-graph` | Graph root |
| `maxNodes` | `30` | Max nodes per extraction call |
| `maxCandidates` | `10` | FTS candidate feed size per entry |
| `maxAgeHours` | `1` | Only ingest digest entries updated within this window |

## The tools

| Tool | What it answers |
|---|---|
| `memory_lookup` | *What did this session's digest record about X?* |
| `context_graph_search` | *What has this project decided / hit / built about X?* |
| `context_graph_expand` | *What decided this? What supersedes it? What does it touch?* |
| `context_graph_evidence` | *Show me the exact digest entry behind this node.* |

## Compatibility with other agents

The OpenCode-specific surface is exactly one file — `index.ts` (hooks, tool
registration, `ctx.experimental.generate.text`). Everything else is pure Node
(ESM + `node:sqlite`) with no adapter assumptions:

| File | Portable? |
|---|---|
| `digest.ts`, `budget.ts`, `graph/*` | ✅ pure Node — lift as-is |
| `distill.ts`, `session.mjs` | ✅ almost — only the `ctx.experimental.generate.text` call needs an agent-specific LLM call |
| `index.ts` | 🔶 the adapter — rewrite per agent |

| Agent | Verdict | Port path |
|---|---|---|
| **OpenCode** | ✅ native, full | — |
| **OpenCode-family agents** sharing the V2 plugin API | ✅ works as-is | copy the folder |
| **Claude Code** | ✅ adapter shipped | `PreCompact` hook → distill; `SessionStart` hook → pointer injection; tools via the stdio MCP server. See [adapters/README.md](.opencode/plugins/context-memory/adapters/README.md). |
| **Codex CLI** | ✅ adapter shipped | Same hook protocol as Claude Code (`PreCompact` stdout differs → `{}`); MCP server via `config.toml`. |
| **Hermes** | ✅ adapter shipped | `pre_llm_call` → `{"context": ...}` injection; refresh anchored on `pre_auxiliary_call` (compression attempts); MCP via `config.yaml`. |

## Repo layout

```
.opencode/plugins/context-memory/
├── index.ts              # plugin: hooks + tools + sweep  (the only OpenCode-specific file)
├── digest.ts             # digest format: parse / render / roll-down / merge / lookup
├── budget.ts             # reserved-budget resolver
├── distill.ts            # LLM distill call (transcript delta → digest update)
├── session.mjs           # session-ID resolver
├── references/
│   └── digest-template.md
├── graph/
│   ├── store.ts          # SQLite store: schema, upsert, edges, FTS5 search, expand
│   ├── project-key.ts    # project key + graph root resolution
│   ├── extract.ts        # LLM extraction: digest entries → nodes + edges
│   └── edges.ts          # query renderers for the three graph tools
├── adapters/             # Claude Code / Codex / Hermes wiring (hooks + MCP)
│   ├── README.md         # per-agent wiring snippets, contracts, changelog
│   └── core/             # paths, transcript, llm, session-start, refresh, mcp-server
├── test-unit.mjs         # 145 checks
└── test-integration.mjs  # 44 checks (fake ctx)
```

The repo root keeps the plugin at `.opencode/plugins/context-memory/` so the repo
*is* the install layout: clone, copy one folder, done.

---

## 🗺️ Code Graph

The repo root's `Graphify/` folder holds a navigable knowledge graph of this codebase, built with [Graphify](https://github.com/safishamsi/graphify) at commit `1a02b39` — 338 nodes, 650 edges, 10 communities (0 tokens spent; pure AST extraction):

| File | Purpose |
|---|---|
| `Graphify/graph.html` | Interactive graph — open in any browser, no server needed |
| `Graphify/graph.json` | Raw graph data |
| `Graphify/GRAPH_REPORT.md` | Audit report: god nodes, surprising connections, suggested questions |

Quick lookups with the [Graphify CLI](https://docs.graphify.com) (run from the repo root):

```bash
graphify def GraphStore --graph Graphify\graph.json        # where is it defined?
graphify callers extractNodes --graph Graphify\graph.json  # who calls it?
graphify query "how does supersede flip a node?" --graph Graphify\graph.json
```

After code changes, refresh with `graphify update .` and copy the three files from `graphify-out/` back into `Graphify/`.

---

## Tests

Node ≥ 23 strips TypeScript types natively, so the suites run with plain `node`:

```powershell
node .opencode/plugins/context-memory/test-unit.mjs          # 145 passed
node .opencode/plugins/context-memory/test-integration.mjs   # 44 passed
```

Both suites and the plugin were verified end-to-end on live sessions: a plant →
quiz → contradiction gate where 5 planted facts were recalled **5/5** from the
graph alone in a fresh session, and a re-decided fact produced a verified
`supersedes` edge with a full evidence trace back to the source digest entry.

## License

[MIT](LICENSE)

---

<div align="center">

## ☕ Support

If Context Memory saved your session's memory — or your tokens — consider tipping:

[![Support me on Ko-Fi](https://cdn.ko-fi.com/cdn/kofi3.png?v=3)](https://ko-fi.com/cantor224)

**[ko-fi.com/cantor224](https://ko-fi.com/cantor224)**

</div>