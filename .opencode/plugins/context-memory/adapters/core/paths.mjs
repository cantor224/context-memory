// Shared paths + env for the agent adapters (Claude Code / Codex / Hermes).
//
// Digests live under the same base dir the OpenCode plugin uses
// (TEMP/opencode/session-memory, overridable via CONTEXT_MEMORY_DIR), but each
// agent gets its OWN subdirectory (<base>/<agent>/<sessionID>/digest.md) so
// sessions never collide across hosts. Graph DBs stay project-scoped via
// graph/project-key.ts (shared with the plugin).

import os from "node:os"
import path from "node:path"
import { fileURLToPath } from "node:url"

// adapters/core/ -> adapters/ -> plugin root
export const PLUGIN_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..", "..")

export function rootDir() {
  return (
    process.env.CONTEXT_MEMORY_DIR ??
    path.join(process.env.TEMP ?? os.tmpdir(), "opencode", "session-memory")
  )
}

// Per-agent digest root: one base dir, one subdirectory per agent, so a
// session's memory never collides across hosts (OpenCode keeps <root>/<id>/).
export function agentDir(agent) {
  return path.join(rootDir(), agent || "default")
}

export function digestPath(agent, sessionID) {
  return path.join(agentDir(agent), sessionID, "digest.md")
}

// The agent this process serves: --agent flag wins, then CONTEXT_MEMORY_AGENT.
export function agentFromArgs(argv, fallback = "claude-code") {
  const i = argv.indexOf("--agent")
  if (i >= 0 && argv[i + 1]) return argv[i + 1]
  return process.env.CONTEXT_MEMORY_AGENT || fallback
}

// LLM transport: full command line, prompt arrives on stdin, answer on stdout.
// Defaults per agent (see llm.mjs); CONTEXT_MEMORY_LLM_CMD overrides everywhere.
export function llmCmd(agent) {
  if (process.env.CONTEXT_MEMORY_LLM_CMD) return process.env.CONTEXT_MEMORY_LLM_CMD
  switch (agent) {
    case "codex":
      return "codex exec -"
    case "hermes":
      return "hermes chat -q"
    default:
      return "claude -p"
  }
}

export function llmTimeoutMs() {
  return Number(process.env.CONTEXT_MEMORY_LLM_TIMEOUT_MS ?? 120_000)
}

// Read all of stdin as a string (hooks pipe a JSON payload in).
export async function readStdin() {
  const chunks = []
  for await (const c of process.stdin) chunks.push(c)
  return Buffer.concat(chunks).toString("utf8")
}

export async function readStdinJSON() {
  try {
    return JSON.parse((await readStdin()) || "{}")
  } catch {
    return {}
  }
}