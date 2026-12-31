# AGENTS.md — Context Memory plugin

> **For agents.** A human pointed you at this repo and asked you to install the
> **Context Memory** plugin for them. Follow this file. It is written to be
> executed, not admired — every step is a shell command or a file copy.

## What this is

Context Memory is an [OpenCode](https://opencode.ai) V2 plugin that gives long
sessions durable memory:

- the `compaction` hook distills the transcript into a `digest.md` and owns the
  compaction summary (OpenCode's own summarization is skipped);
- the `context` hook injects the digest pointer into every model call;
- after each compaction an LLM extraction pass writes durable facts into a
  per-project SQLite graph (`node:sqlite` + FTS5);
- four tools become available: `memory_lookup`, `context_graph_search`,
  `context_graph_expand`, `context_graph_evidence`.

## Requirements (check before installing)

| Requirement | Why | How to check |
|---|---|---|
| OpenCode ≥ 2.6 with plugin support | the plugin API (`Plugin.define`, session hooks, `tool.transform`) | `opencode --version`; any 2.6.x+ build is fine |
| Write access to the target `.opencode/plugins/` dir | install target | trivial |
| **NOT required:** npm / dependencies | `@opencode/plugin` is embedded in the OpenCode binary; TS is transpiled at load | — |
| **NOT required:** Node ≥ 23 at runtime | only the *test suites* need Node ≥ 23 (type stripping) | `node --version` — skip tests if older |

## Scope decision

Ask the human (or infer): **project scope** (this project only) or **global**
(every project for this user)?

- Project scope → `<project>/.opencode/plugins/context-memory/`
- Global scope → `~/.opencode/plugins/context-memory/`
  (`%USERPROFILE%\.opencode\plugins\` on Windows)

## Install

### 1. Get the code

Prefer the repo clone; fall back to a ZIP download if git is unavailable.

```powershell
# PowerShell — project scope example (swap TARGET for the chosen .opencode dir)
$repo = "$env:TEMP\context-memory-repo"
git clone --depth 1 https://github.com/cantor224/context-memory $repo
New-Item -ItemType Directory -Force "$TARGET\.opencode\plugins" | Out-Null
Copy-Item -Recurse -Force "$repo\.opencode\plugins\context-memory" "$TARGET\.opencode\plugins\"
```

```bash
# bash — same thing
git clone --depth 1 https://github.com/cantor224/context-memory /tmp/context-memory-repo
mkdir -p "$TARGET/.opencode/plugins"
cp -r /tmp/context-memory-repo/.opencode/plugins/context-memory "$TARGET/.opencode/plugins/"
```

**If the repo is already on disk** (the human cloned it, or you're working inside
it), skip the clone — the plugin lives at `<repo>/.opencode/plugins/context-memory/`.
Copy that folder. Do **not** copy `node_modules` if one exists (there shouldn't be one).

> The GitHub URL above is the canonical handle. If the human gave you a different
> repo URL (fork/mirror), use theirs — the layout inside the repo is identical.

### 2. Do NOT run `npm install`

There are no dependencies to install. `package.json` declares
`"@opencode/plugin": "latest"` only so the OpenCode loader can identify the
package; the real module resolves from OpenCode's internal bundle. A stray
`node_modules/@opencode/plugin` in the target project would actually **shadow**
the bundle resolution — if the human mentions one, delete it.

### 3. Verify

Three levels, in increasing order of confidence:

1. **Files landed:** `<target>/.opencode/plugins/context-memory/index.ts` exists
   (plus `digest.ts`, `budget.ts`, `distill.ts`, `session.mjs`, `graph/`).
2. **Plugin loads:** start/restart `opencode` in the target project. The plugin
   hot-reloads without restart if the session was already running. Look for a
   `[context-memory] loaded` line in the logs, or check that the tool catalog now
   lists `memory_lookup` + the three `context_graph_*` tools.
3. **Full smoke (optional, needs Node ≥ 23):** run the suites from the repo root:

   ```powershell
   node .opencode/plugins/context-memory/test-unit.mjs          # expect: 124 passed
   node .opencode/plugins/context-memory/test-integration.mjs   # expect: 44 passed
   ```

   The integration suite briefly creates a `node_modules/@opencode/plugin` stub
   and removes it again — that's by design; don't panic-clean it mid-run.

### 4. Optional configuration

Everything works with defaults. Options go in `opencode.json(c)` under the
object form (see the README table). The two most likely to matter:

```jsonc
{
  "plugins": [
    {
      "package": "./.opencode/plugins/context-memory",
      "options": {
        "reserved": { "percent": "5%", "of": "window" }  // bigger pointer budget
      }
    }
  ]
}
```

## Where the data lives

| Path | What |
|---|---|
| `%TEMP%\opencode\session-memory\<sessionID>\digest.md` | per-session digest (disposable; swept after 14 days) |
| `%LOCALAPPDATA%\opencode-context-graph\<project-key>\graph.db` | durable per-project graph |

If the human wants to inspect the graph: it's SQLite (WAL mode) —
`node:sqlite`'s `DatabaseSync` reads it, or any SQLite browser. A stray
`<project-key>` directory with 0 nodes is test residue, not data.

## Troubleshooting

| Symptom | Fix |
|---|---|
| Tools missing from catalog | Plugin didn't load: check the folder is directly under `plugins/` (not double-nested `plugins/context-memory/context-memory/`), check `package.json` has `name` + `exports` |
| `ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX` on import | An OpenCode build too old to transpile TS at load — update OpenCode |
| Graph tools return nothing after first compaction | Normal: extraction only ingests digest entries updated in the last hour (`maxAgeHours`). Compaction must have actually run |
| Digest write looks torn / budget header reverts | Fixed in audit pass: atomic temp+rename writes + context hook re-reads under the per-session lock before writing |
| `0 nodes` after compaction | Entries are older than `maxAgeHours` (e.g. back-filled digest) — raise `maxAgeHours` in options |
| Stray `node_modules/@opencode/plugin` shadows the bundle | Delete it (see step 2) |
| Windows path oddities in the graph | Project key normalizes to forward slashes + lowercase — that's intentional, not a bug |

## Reporting back to the human

Done means: folder copied → OpenCode lists the four tools → (optionally) suites
green (124 unit + 44 integration). Tell them the tool names and where the data
lives; everything else is in the README.

---

*Human-readable docs: [README.md](README.md) · Plugin internals:
[.opencode/plugins/context-memory/README.md](.opencode/plugins/context-memory/README.md) ·
Graph store internals: [graph/README.md](.opencode/plugins/context-memory/graph/README.md)*