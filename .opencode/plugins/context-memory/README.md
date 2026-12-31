# context-memory

Session-memory system for V2 OpenCode: a digest is **guaranteed** by hooks (Phase 2)
and durable cross-session facts live in a **persistent project graph** (Phase 3).

| Piece | Job |
|---|---|
| `compaction` hook | **Owns compaction.** Distills the transcript delta into `digest.md`, sets `event.result = { summary: HOT + pointer }` — OpenCode's model re-summarization is skipped. Then extracts fresh ARCHIVE entries into the project graph. |
| `context` hook | Injects the digest pointer into system instructions on every model call; resolves the reserved budget per request against the active model; nudges when the digest goes stale. |
| `memory_lookup` tool | Keyword search over INDEX (then ARCHIVE full-text), size-capped at half the budget. |
| `context_graph_search` tool | FTS5 search over the project's persistent graph (decisions, problems, goals, files, terms, constraints, artifacts across all sessions). |
| `context_graph_expand` tool | Walk the graph around a node: neighbors + edge relations (what decided this, what supersedes it, what it mentions). |
| `context_graph_evidence` tool | Read the digest entry cited by a graph node (provenance: graph node → digest entry → raw session). |
| `session.mjs` | Session-ID resolver (ported from the Phase 1 skill script). |
| `graph/` | Phase 3: SQLite context graph (node:sqlite + FTS5), LLM extraction, query renderers. |

## Storage

```
%TEMP%\opencode\session-memory\<sessionID>\digest.md          (disposable)
%LOCALAPPDATA%\opencode-context-graph\<project-key>\graph.db  (durable)
```

Digests are disposable raw material — the session store is the backup. The graph is
the long-term memory: per-project, persistent, appended at compaction. Project key =
sha256-16 of the canonical project directory. Format contract:
`references/digest-template.md` (HOT / INDEX / ARCHIVE, `A-### [tag]` anchors, `D-###` decisions).

## Status

Code complete: 124 unit + 44 integration checks green (audit pass 2026-12-31). Phase 2 shipped 2026-12-30
(§2.4 pass gate passed twice — 1,100-article session + subagent-probe re-run).
Phase 3 (context graph) shipped same day and passed the §3.7 gate: 5 planted facts,
quiz 5/5 from graph search alone in a fresh session; contradiction leg produced a
`supersedes` edge that flipped the old node to `superseded` and traced back through
evidence to the digest anchor. All three graph tools smoke-tested live.

## Options

Auto-loads from `.opencode/plugins/`. To pass options, use the object form in
`opencode.json(c)`:

```jsonc
{
  "plugins": [
    {
      "package": "./.opencode/plugins/context-memory",
      "options": {
        "reserved": { "percent": "5%", "of": "window" },  // or a plain number (tokens)
        "dir": "C:\\custom\\digest-root",                  // default %TEMP%\\opencode\\session-memory
        "distillModel": { "providerID": "anthropic", "id": "claude-haiku-..." },
        "maxAgeDays": 14,
        // Phase 3 (graph)
        "extractModel": { "providerID": "openai", "id": "gpt-4o-mini" },  // default: distillModel ?? session model
        "graphDir": "C:\\custom\\graph-root",              // default %LOCALAPPDATA%\\opencode-context-graph
        "maxNodes": 30,                                   // max nodes per extraction call
        "maxCandidates": 10,                              // FTS feed size per entry (supersedes candidates)
        "maxAgeHours": 1                                  // only re-ingest entries updated within this window
      }
    }
  ]
}
```

Budget resolution (plan §"Reserved budget"): window = `min(limit.input, limit.context)`,
percent clamped to [2k, 16k], fallback 4k when limits are unknown. The resolved number
is written into the digest header (`Budget: N tok (...)`) for debuggability.

## Behavior notes

- **First compaction** creates the digest (LLM distill over the full transcript).
  **Later compactions** distill only messages newer than the digest's `Updated` stamp.
  `buildDelta` guards invalid `since` dates (NaN → epoch) and truncates a single
  oversized message to the cap instead of always accepting it.
- **Message shapes:** the distill delta tolerates SDK/storage messages (`parts`, `info.parts`)
  and compaction-hook event messages (`content` array or bare string) — 2.6.x manual steer
  compactions deliver the `content` shape (bug fixed 2026-12-30; before that every non-first
  delta was empty).
- **Distill failure** degrades gracefully: header bump + pointer still set; a total
  hook failure leaves `event.result` unset so OpenCode's own summarization runs.
- **Renderer contract:** only HOT + INDEX are ever loaded into context; ARCHIVE is
  paged on demand. Field values are escaped on render (`\` → `\\`, newline → `\n`,
  CR → `\r`), so multiline values containing `Outcome:` or `###` round-trip safely.
- **Atomic writes:** `writeDigest` writes a UUID-named temp file and renames it
  over the target (same directory), so readers never see a torn file. The context
  hook re-reads under the per-session lock before writing the budget header,
  preventing lost updates from concurrent compaction writes.
- **Sweep:** digest dirs older than `maxAgeDays` are deleted at plugin load.
- **HOT roll-down:** `rollDown` moves oldest decisions (then threads) to ARCHIVE
  when over budget, and truncates the longest non-rollable line (current task /
  active files) by the excess as a safety valve, so HOT always fits the cap.
- **Graph extraction** (Phase 3): after distill writes `digest.md`, the compaction hook
  ingests fresh ARCHIVE entries (default: updated within the last hour) into the project
  graph via a second LLM call (piggybacks the compaction model — same cost, different prompt).
  Extraction failure logs and returns `{nodes:0}`; the digest is the source of truth and
  re-ingests on the next compaction. Idempotent upserts keyed on `(project, type, title_norm)`
  survive re-compaction; `supersedes` edges are the anti-rot mechanism. `supersede`
  validates both endpoints and commits status+edge in one transaction, so a failure
  between the two can never leave a half-applied state; a status-omitting re-upsert
  preserves the stored status instead of resurrecting a superseded/resolved node.

## Files

```
index.ts     — plugin definition: hooks + tools + sweep
digest.ts    — format: parse / render / roll-down / merge / lookup / file IO
budget.ts    — reserved-budget resolver
distill.ts   — LLM distill call (transcript delta -> JSON digest update)
session.mjs  — session-ID resolver (CLI + import)
references/digest-template.md — human-facing format contract (the executable contract is digest.ts)
graph/
  store.ts       — SQLite store: schema, upsert, edges, FTS search, expand, evidence
  project-key.ts — project key + graph root resolution
  extract.ts     — LLM extraction: digest entries -> nodes + edges
  edges.ts       — query surface: render search/expand/evidence results as text
```

## History: the Phase 1 skill

The digest format started life as a skill-only PoC (`.opencode/skills/session-memory/`, built
2026-12-29, audited live on the Audi MMI session: pass on creation, fail on maintenance — the
digest went stale and survived 3 compactions untouched). That failure mode is exactly what this
plugin eliminates, so once Phase 2 was built the skill was removed: its pointer role is now the
context hook (structural, every model call), its maintenance workflow is the compaction hook, its
recall protocol is the pointer block + `memory_lookup` description, its script was ported to
`session.mjs`, and its format template lives in `references/` here.

## Testing

Node ≥ 23 strips TS types natively, so both suites run with plain `node`:

```powershell
# Pure logic: budget resolver, digest parse/render/roll/merge/lookup, distill helpers (incl. multiline escaping, atomic supersede, cap/date guards)
node .opencode/plugins/context-memory/test-unit.mjs          # 124 checks

# Full wiring under a fake ctx: hooks, tool, distill, budget write-through.
# Creates a temporary @opencode/plugin stub and removes it afterwards.
node .opencode/plugins/context-memory/test-integration.mjs   # 44 checks
```

Pass gate (plan §2.4): **PASSED 2026-12-30** on test session `ses_d39f01168ffd`
(1,100-article Wikipedia corpus) — quiz 1: 18/18 fact probes verified in digest;
quiz 2: 47/47 answered from the digest alone (0 web fetches, 0 discipline
failures); 3 compactions all produced plugin-shaped summaries; `memory_lookup`
registered and exercised 21× live. Re-passed same day after the content-shape
fix (subagent probes, 4/4 recall) — see plan §2.4 for the full evidence trail.

Pass gate (plan §3.7): **PASSED 2026-12-30** on three fresh gate sessions in this
project. Plant: `ses_d399f2b5affetYhP3LxZ1onpxM` planted 5 facts → `session.compact`
→ live extraction wrote 6 nodes. Quiz: `ses_d399e2ab7ffeFJ7vE8XEvktktP` answered
5/5 (threshold ≥80%) using `context_graph_search` only. Contradiction:
`ses_d399a2540ffeC6utV6GGEgBFTM` planted a rescission → compaction → new base64url
decision node got a `supersedes` edge to the base85 node, the old node flipped to
`superseded` (default search hides it, `status=all` reveals it), and
`context_graph_evidence` traced both nodes back to their digest A-### entries.