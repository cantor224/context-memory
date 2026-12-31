# graph/ — SQLite context graph (Phase 3)

Durable, project-scoped memory across all sessions. The digest (temp, disposable)
records *what was said*; the graph records *what it means* — typed nodes with
provenance pointers, queried by three tools registered in `index.ts`.

```
%LOCALAPPDATA%\opencode-context-graph\<project-key>\graph.db
```

- **project-key** (`project-key.ts`) — sha256-16 of the canonical project directory
  (resolved, forward slashes, no trailing slash, lowercased). Override the root with
  the `graphDir` plugin option; fallback root is `<tmp>/opencode-context-graph`.
- **engine** — `node:sqlite` (`DatabaseSync`), WAL + 5 s busy timeout, one cached
  handle per db path (`GraphStore.open`).

## Schema (`store.ts`)

| Table | Notes |
|---|---|
| `nodes` | `id` (`n-<uuid>`), `project`, `type`, `title`, `title_norm`, `summary`, `status`, `session_id`, `digest_path`, `anchor`, `created`, `updated`. Idempotency key: `(project, type, title_norm)` — re-ingest updates summary/status/evidence (latest wins), preserves id + created. An omitted or invalid status on re-upsert preserves the stored status (no accidental reactivation). |
| `nodes_fts` | External-content FTS5 over `title` + `summary`, synced by `AFTER INSERT` / `AFTER UPDATE OF title,summary` / `AFTER DELETE` triggers. Every schema object created `IF NOT EXISTS`. |
| `edges` | `from`, `to`, `relation`, `created`. Relations: `decided_by`, `supersedes`, `blocked_by`, `resolved_by`, `relates_to`, `mentions`. Unknown endpoint → no-op. `supersede` validates both endpoints and commits status+edge in one transaction. |

Node types: `decision · problem · goal · file · term · constraint · artifact`.
Statuses: `active · superseded · resolved`. Search defaults to `status=active`
(supersedes edges are the anti-rot mechanism — old nodes stay traceable).

`GraphStore` API: `upsertNode`, `getNode`, `addEdge`, `supersede(oldId, newId)`
(the *only* way `supersedes` edges are created — validates both endpoints, then
in one transaction adds the new→old edge and flips the old node's status;
returns whether the edge was inserted), `search` (limit is floored/clamped to
1–50, empty queries match nothing, LIKE fallback escapes `%`/`_`/`\`),
`candidates` (FTS feed for the extractor, any status), `expand`, `stats`, `close`.
Helpers: `ftsQuery` (quote tokens, OR-join), `titleNorm`, `readEvidenceText`
(digest path + `A-###` anchor → entry text).

## Extraction (`extract.ts`)

Mounts in the compaction hook **after** the digest is written (D-019): fresh
ARCHIVE entries (default: stamped within `maxAgeHours`, default 1) go to the LLM
alongside FTS-supplied candidate nodes, and the model returns `{nodes, edges}`
JSON. Rules the prompt enforces:

- one node per durable fact; every node keeps an evidence pointer (`A-###` anchor)
  from an entry actually extracted in this batch (anchors outside the batch are
  rejected — no evidence behind them)
- `supersedes` routed through `store.supersede` when a new entry contradicts an
  existing candidate; other relations via `addEdge` (D-016)
- entry ages are computed from the captured local `YYYY-MM-DD HH:MM` components
  (never `Date.parse` — zoneless stamps, D-015)
- never throws: failures log `[context-memory] graph extraction failed:` and
  return `{nodes:0, edges:0, supersedes:0}`; the digest is the source of truth and
  re-ingests on the next compaction (D-018)

Extraction cost piggybacks the compaction call (same model by default, separate
prompt); override with `extractModel`. Caps: `maxNodes` (30), `maxCandidates` (10).

## Query surface (tools, registered in `index.ts` tool.transform)

| Tool | Args | Renders (`edges.ts`) |
|---|---|---|
| `context_graph_search` | `query, type?, status?, limit?` | ranked nodes + summaries + evidence pointers; empty-result hints |
| `context_graph_expand` | `nodeId, depth?` | node + neighbors with `→`/`←` relation arrows, depth, cap 50 |
| `context_graph_evidence` | `nodeId` | the cited digest entry in full (provenance: node → entry → raw session) |

Renderers are pure (no ctx, no IO) so `.mjs` suites test them under type stripping.

## Files

```
store.ts       — schema, GraphStore, FTS helpers, readEvidenceText
project-key.ts — normalizeDir / projectKey / graphRoot / graphDbPath
extract.ts     — buildPrompt, extractJSON, entryAge, extractNodes
edges.ts       — renderSearch / renderExpand / renderEvidence
```