# Agent adapters — Claude Code · Codex · Hermes

Thin wiring layer that gives the three most-used coding agents the same
session memory the OpenCode plugin provides, without touching the portable
core (`digest.ts`, `budget.ts`, `distill.ts`, `graph/`).

## Architecture

| Module | Role |
|---|---|
| `core/paths.mjs` | Per-agent digest root (`<base>/<agent>/<sessionID>/digest.md`), LLM command defaults, stdin JSON reader |
| `core/transcript.mjs` | Normalizes Claude/Codex JSONL transcripts and Hermes `request_messages` into `buildDelta` messages |
| `core/llm.mjs` | Headless-CLI transport (`claude -p` / `codex exec -` / `hermes chat -q`) shaped as a ctx object for `distillDigest`/`extractNodes` |
| `core/session-start.mjs` | Session-start injector: `hookSpecificOutput.additionalContext` (Claude/Codex) or `{"context": ...}` (`--format hermes`) |
| `core/refresh.mjs` | Pre-compaction digest refresh + graph extraction; per-agent stdout |
| `core/mcp-server.mjs` | Dependency-free stdio MCP server exposing the four memory tools |

Design decisions (confirmed with the user):

- **Per-agent digest dirs** — one base root (`%TEMP%\opencode\session-memory`,
  override `CONTEXT_MEMORY_DIR`), one subdirectory per agent. No collisions
  with the OpenCode plugin's own `<root>/<sessionID>/` digests.
- **Headless CLI transport** — distill/extract call the host agent's own CLI;
  no API keys. Override with `CONTEXT_MEMORY_LLM_CMD`.
- **One MCP server** — all four tools (`memory_lookup`, `context_graph_search`,
  `context_graph_expand`, `context_graph_evidence`) on every host.
- **Never fail the host** — hooks degrade to a short notice, refresh always
  exits 0, Codex/Hermes get `{}` on stdout.

## Verified hook contracts (official docs, 2026-12-31)

| Host | Event | Input | Output |
|---|---|---|---|
| Claude Code | `SessionStart` | stdin JSON: `session_id`, `transcript_path`, `cwd`, `source` | `{"hookSpecificOutput":{"hookEventName":"SessionStart","additionalContext":...}}` |
| Claude Code | `PreCompact` | stdin JSON: same + `trigger`, `custom_instructions` | plain stdout → instructions for the compaction summary (<10k chars) |
| Codex | `SessionStart` | stdin JSON: same field names | same `hookSpecificOutput.additionalContext` shape |
| Codex | `PreCompact` | stdin JSON: same + `turn_id`, `trigger` | plain stdout ignored; JSON supported → `{}` |
| Hermes | `pre_llm_call` | stdin JSON: `session_id`, `cwd`, `extra.{user_message, conversation_history}` — **no transcript_path** | `{"context": ...}` joined into the user message |
| Hermes | `pre_auxiliary_call` | stdin JSON: `extra.{aux_task, request_messages}` (raw; compression sees whole transcript) | observer — return ignored; refresh runs anyway |

Hermes has **no shell-hook event that fires before compaction with a
transcript**. `pre_auxiliary_call` (filtered by `aux_task` matching
`compress`) is the only hook carrying the pre-compression transcript —
`refresh.mjs` uses it. **Needs a live Hermes smoke test to confirm the
`aux_task` value for compression.**

## Wiring

Replace `<ADAPTERS>` below with the absolute path of this folder
(e.g. `E:/_Projects/OpenCode Custom Plugins-Skills/.opencode/plugins/context-memory/adapters`).

### Claude Code

Merge into `.claude/settings.json` (project) or `~/.claude/settings.json` (user):

```json
{
  "hooks": {
    "SessionStart": [
      {
        "matcher": "startup|resume|clear|compact|fork",
        "hooks": [
          {
            "type": "command",
            "command": "node \"<ADAPTERS>/core/session-start.mjs\" --agent claude-code",
            "timeout": 20
          }
        ]
      }
    ],
    "PreCompact": [
      {
        "matcher": "manual|auto",
        "hooks": [
          {
            "type": "command",
            "command": "node \"<ADAPTERS>/core/refresh.mjs\" --agent claude-code",
            "timeout": 300
          }
        ]
      }
    ]
  }
}
```

Register the MCP server (user scope, any project):

```bash
claude mcp add --scope user --env CONTEXT_MEMORY_AGENT=claude-code context-memory -- node "<ADAPTERS>/core/mcp-server.mjs"
```

### Codex

Merge into `~/.codex/config.toml`:

```toml
[[hooks.SessionStart]]
matcher = "^(startup|resume|clear|compact|fork)$"

[[hooks.SessionStart.hooks]]
type = "command"
command = 'node "<ADAPTERS>/core/session-start.mjs" --agent codex'
timeout = 20
statusMessage = "Loading session memory"

[[hooks.PreCompact]]
matcher = "^(manual|auto)$"

[[hooks.PreCompact.hooks]]
type = "command"
command = 'node "<ADAPTERS>/core/refresh.mjs" --agent codex'
timeout = 300
statusMessage = "Refreshing session memory"

[mcp_servers.context-memory]
command = "node"
args = ["<ADAPTERS>/core/mcp-server.mjs"]

[mcp_servers.context-memory.env]
CONTEXT_MEMORY_AGENT = "codex"
```

### Hermes

Merge into `~/.hermes/config.yaml`:

```yaml
hooks:
  pre_llm_call:
    - command: "node <ADAPTERS>/core/session-start.mjs --agent hermes --format hermes"
      timeout: 20
  pre_auxiliary_call:
    - command: "node <ADAPTERS>/core/refresh.mjs --agent hermes"
      timeout: 300

mcp_servers:
  context-memory:
    command: node
    args: ["<ADAPTERS>/core/mcp-server.mjs"]
    env:
      CONTEXT_MEMORY_AGENT: hermes
```

Notes:

- Hermes prompts for consent on first use per `(event, command)` pair — approve
  both hooks when asked.
- Hermes hook timeouts are capped at 300s; the distill LLM call defaults to
  120s (`CONTEXT_MEMORY_LLM_TIMEOUT_MS`), so 300 leaves headroom.
- Hermes shell hooks fail open by default — a crashed refresh never stalls the
  agent loop (matches the adapter's never-fail-the-host rule).

## Environment reference

| Var | Default | Meaning |
|---|---|---|
| `CONTEXT_MEMORY_DIR` | `%TEMP%\opencode\session-memory` | Base root; agents get `<root>/<agent>/` subdirs |
| `CONTEXT_MEMORY_AGENT` | — | Agent identity for MCP server (hooks pass `--agent` instead) |
| `CONTEXT_MEMORY_LLM_CMD` | per-agent headless CLI | Full command; prompt on stdin, answer on stdout |
| `CONTEXT_MEMORY_LLM_TIMEOUT_MS` | `120000` | Headless LLM timeout |
| `CONTEXT_MEMORY_DISTILL` | — | `off` skips the LLM call (header bump only) |
| `CONTEXT_MEMORY_GRAPH` | — | `off` skips graph extraction |
| `CONTEXT_MEMORY_SESSION` | — | Session id override for `memory_lookup` |

## Tests

Adapter logic is covered by the plugin's existing suites (Node ≥ 23, no npm
install needed):

```powershell
node .opencode/plugins/context-memory/test-unit.mjs          # 145 passed (21 adapter tests)
node .opencode/plugins/context-memory/test-integration.mjs   # 44 passed
```

Adapter unit tests cover `normalizeLine`/`parseTranscript`/
`messagesFromRequestMessages`, `llmCmd` defaults + override, per-agent
`agentDir`/`digestPath`, `agentFromArgs` precedence, `makeGenerateCtx` shape,
and `isCompressionTask`. Live smoke tests (MCP round-trip, session-start both
formats, refresh per-agent writes) passed on 2026-12-31.

## Open verification items

- [ ] Live smoke: Hermes `aux_task` value for compression attempts.
- [ ] Live smoke: Codex `config.toml` hooks actually fire (field names
      `session_id`/`transcript_path`/`cwd` confirmed in docs, not in a run).
- [ ] Windows shell quoting for hook `command` strings in each host.

## Changelog

### 2026-12-31

- Initial adapter layer: six modules under `core/` (paths, transcript, llm,
  session-start, refresh, mcp-server) reusing the portable core untouched.
- User-confirmed defaults: **per-agent digest dirs** (`<base>/<agent>/<sessionID>/`),
  **headless-CLI LLM transport**, **one stdio MCP server** for all four tools.
- Hook contracts verified against official docs (Claude Code, Codex, Hermes);
  wiring snippets for `settings.json`, `config.toml`, `config.yaml` added above.
- Hermes refresh anchored on `pre_auxiliary_call` (no transcript-path hook
  exists); non-compression aux tasks are a cheap no-op.
- Fixes found during smoke testing: MCP server exited on stdin end while a
  `tools/call` was in flight (now in-flight-aware); Hermes `request_messages`
  filtering drops system/tool noise before distill.
- Tests: +21 adapter unit tests (145 total), integration suite green (44);
  live smoke passed for MCP, session-start (both formats), and refresh.
- Review pass: cache the MCP graph store (was reopened per call), guard
  `session-start.mjs` main with a catch (never fail the host), drop dead
  `cwd` param, gitignore `.firecrawl/` research artifacts.