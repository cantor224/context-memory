// SessionStart / pre_llm_call context injector (Claude Code + Codex + Hermes).
//
// Reads the hook payload from stdin ({session_id, cwd, ...}) and prints the
// digest pointer as context:
//   default (Claude Code, Codex): {"hookSpecificOutput": {"hookEventName": "SessionStart", "additionalContext": ...}}
//   --format hermes:              {"context": ...}
//
// Both hosts parse hookSpecificOutput.additionalContext and spill it into the
// model context; Hermes shell hooks read {"context": ...} from pre_llm_call.
// Never fails the session: any error degrades to a short notice.

import { pathToFileURL } from "node:url"
import { readDigest } from "../../digest.ts"
import { digestPath, agentFromArgs, readStdinJSON } from "./paths.mjs"

const FORMAT_HERMES = process.argv.includes("--format") && process.argv[process.argv.indexOf("--format") + 1] === "hermes"
const AGENT = agentFromArgs(process.argv.slice(2))

function buildText(sessionID) {
  const lines = [
    "## Session memory (context-memory adapter)",
    "",
    `This session keeps an on-disk digest: \`${digestPath(AGENT, sessionID)}\``,
    "Sections: HOT (current state) · INDEX (anchor table) · ARCHIVE (append-only detail).",
    "Use the `memory_lookup` tool (and `context_graph_*` for cross-session facts) instead of re-investigating.",
    "Maintained automatically before compaction; you may also update it directly.",
  ]
  return lines
}

async function main() {
  const payload = await readStdinJSON()
  const sessionID = payload.session_id ?? payload.sessionId
  const out = FORMAT_HERMES
    ? { context: "" }
    : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "" } }

  try {
    const digest = sessionID ? await readDigest(digestPath(AGENT, sessionID)) : undefined
    const lines = buildText(sessionID ?? "(unknown session)")
    if (digest) {
      lines.push("", `Updated: ${digest.updated} | Budget: ${digest.budget.tokens} tok | ARCHIVE: ${digest.archive.length} entries`)
    } else {
      lines.push("", "No digest yet for this session — one is created before compaction.")
    }
    const text = lines.join("\n")
    if (FORMAT_HERMES) out.context = text
    else out.hookSpecificOutput.additionalContext = text
  } catch (err) {
    console.error(`[context-memory] session-start failed: ${err}`)
    if (FORMAT_HERMES) out.context = "Session memory digest unavailable."
    else out.hookSpecificOutput.additionalContext = "Session memory digest unavailable."
  }
  process.stdout.write(JSON.stringify(out) + "\n")
}

// Entry guard: importable for tests, runnable as the hook command.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    // Never fail the host: degrade to a short notice even on unexpected errors.
    console.error(`[context-memory] session-start failed: ${err}`)
    try {
      process.stdout.write(
        JSON.stringify(
          FORMAT_HERMES
            ? { context: "Session memory digest unavailable." }
            : { hookSpecificOutput: { hookEventName: "SessionStart", additionalContext: "Session memory digest unavailable." } },
        ) + "\n",
      )
    } catch {
      // stdout gone — nothing to do.
    }
  })
}