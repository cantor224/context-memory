// Pre-compaction digest refresh (Claude Code + Codex PreCompact hook,
// Hermes pre_auxiliary_call compression attempt).
//
// Claude Code / Codex fire the hook BEFORE compaction with `transcript_path`
// still on disk. Hermes has no transcript-path hook — its compression attempt
// arrives via pre_auxiliary_call carrying raw `request_messages` in `extra`
// (filtered by aux_task; other aux calls are a cheap no-op). We:
//   1. parse the transcript / request_messages (adapters/core/transcript.mjs),
//   2. build the delta since the digest's Updated stamp (distill.ts buildDelta),
//   3. distill via the agent's headless CLI (adapters/core/llm.mjs) into the
//      shared digest format (digest.ts applyDistill) — same prompts/logic as the
//      OpenCode compaction hook,
//   4. piggyback graph extraction (graph/extract.ts) unless CONTEXT_MEMORY_GRAPH=off,
//   5. write the digest atomically.
//
// stdout contract:
//   claude-code: plain text -> becomes instructions for the compaction summary.
//   codex/hermes: plain stdout ignored -> we emit {} (valid-JSON no-op).
//
// Never exits non-zero: a broken refresh must not block compaction.
// Env: CONTEXT_MEMORY_DISTILL=off skips the LLM call (header bump only),
//      CONTEXT_MEMORY_GRAPH=off skips extraction.

import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { resolveBudget } from "../../budget.ts"
import { newDigest, readDigest, writeDigest, applyDistill, now } from "../../digest.ts"
import { buildDelta, distillDigest } from "../../distill.ts"
import { GraphStore } from "../../graph/store.ts"
import { projectKey, graphRoot } from "../../graph/project-key.ts"
import { extractNodes } from "../../graph/extract.ts"
import { digestPath, agentFromArgs, readStdinJSON } from "./paths.mjs"
import { parseTranscript, messagesFromRequestMessages } from "./transcript.mjs"
import { makeGenerateCtx } from "./llm.mjs"

const MAX_DELTA_CHARS = 60_000

// Hermes fires pre_auxiliary_call for every auxiliary attempt (titling, MoA,
// vision, approval, compression...). Only the compression one carries the
// whole transcript and is worth a distill pass.
export function isCompressionTask(task) {
  return typeof task === "string" && /compress/i.test(task)
}

function parseArgs(argv) {
  const out = {}
  for (let i = 0; i < argv.length; i++) {
    if (argv[i].startsWith("--") && i + 1 < argv.length) out[argv[i].slice(2)] = argv[i + 1] && !argv[i + 1].startsWith("--") ? argv[++i] : ""
    else if (argv[i].startsWith("--")) out[argv[i].slice(2)] = ""
  }
  return out
}

// HOT + INDEX + tail of ARCHIVE — the distill needs recent anchors to avoid duplicates.
// Mirrors viewForPrompt() in index.ts.
function viewForPrompt(digest) {
  const tail = digest.archive.slice(-10)
  const lines = [digest.hot.trim(), "", "## INDEX", ""]
  for (const r of digest.index) lines.push(`| ${r.anchor} | ${r.tag} | ${r.keywords} | ${r.topic} |`)
  lines.push("", "## ARCHIVE (recent entries)")
  for (const e of tail) {
    lines.push(`### ${e.anchor} [${e.tag}] — ${e.date} — ${e.topic}`)
    lines.push(`Context: ${e.context}`)
    lines.push(`Outcome: ${e.outcome}`)
    if (e.files.length) lines.push(`Files: ${e.files.join(", ")}`)
    lines.push(`Detail: ${e.detail}`)
  }
  return lines.join("\n")
}

function emit(agent, digestPathStr, distilled) {
  const note = distilled
    ? `Session memory digest updated at ${digestPathStr}.`
    : `Session memory digest refreshed at ${digestPathStr}.`
  if (agent === "claude-code") {
    // Claude Code: PreCompact stdout becomes instructions for the compaction summary.
    process.stdout.write(
      `${note} The digest (HOT/INDEX/ARCHIVE) is the source of truth for this session's history — ` +
        `the summary should reference it and preserve the pointer, not re-derive state from the transcript.\n`,
    )
  } else {
    // Codex (and anything else): valid-JSON no-op.
    process.stdout.write("{}\n")
  }
}

async function main() {
  const args = parseArgs(process.argv.slice(2))
  const agent = agentFromArgs(process.argv.slice(2))
  const payload = args.session ? {} : await readStdinJSON()
  const sessionID = args.session || payload.session_id || payload.sessionId
  const transcriptPath = args.transcript || payload.transcript_path || payload.transcriptPath
  const cwd = payload.cwd || process.cwd()

  // Hermes shell hooks never get a transcript_path; the compression attempt
  // arrives via pre_auxiliary_call with the raw request_messages. Anything
  // else (titling, vision, approval...) is a cheap no-op.
  const extra = payload.extra ?? {}
  if (!transcriptPath && !args.session && agent === "hermes" && !isCompressionTask(extra.aux_task)) {
    emit(agent, "(non-compression aux call)", false)
    return
  }

  if (!sessionID) {
    emit(agent, "(no session id in hook payload)", false)
    return
  }
  const p = digestPath(agent, sessionID)
  const existing = await readDigest(p)
  const first = !existing
  const digest = existing ?? newDigest(sessionID, path.basename(cwd))
  digest.budget = resolveBudget(undefined, undefined) // adapters get no model-limit feed; 4000 default

  let messages = []
  if (transcriptPath) {
    const text = await fs.readFile(transcriptPath, "utf8").catch(() => "")
    messages = parseTranscript(text)
  } else if (agent === "hermes" && Array.isArray(extra.request_messages)) {
    messages = messagesFromRequestMessages(extra.request_messages)
  }
  const delta = buildDelta(messages, first ? "" : digest.updated, MAX_DELTA_CHARS)

  let distilled = false
  if (process.env.CONTEXT_MEMORY_DISTILL !== "off" && (delta.trim() || first)) {
    const ctx = makeGenerateCtx(agent)
    const d = await distillDigest(
      ctx,
      { model: { providerID: "adapter", id: "headless" }, digestView: viewForPrompt(digest), delta },
      {},
    )
    if (d) {
      applyDistill(digest, d)
      distilled = true
    }
  }
  digest.updated = now()
  await writeDigest(p, digest)

  if (process.env.CONTEXT_MEMORY_GRAPH !== "off" && distilled) {
    try {
      const gKey = projectKey(cwd)
      const gs = GraphStore.open(path.join(graphRoot(), gKey, "graph.db"))
      const ctx = makeGenerateCtx(agent)
      const outcome = await extractNodes(
        ctx,
        { model: { providerID: "adapter", id: "headless" }, digest, store: gs, project: gKey, digestPath: p },
        {},
      )
      if (outcome.nodes > 0 || outcome.edges > 0) {
        console.error(`[context-memory:${agent}] graph: +${outcome.nodes} nodes, ${outcome.edges} edges (${outcome.supersedes} supersedes)`)
      }
    } catch (err) {
      console.error(`[context-memory:${agent}] graph extraction skipped: ${err}`)
    }
  }

  emit(agent, p, distilled)
}

// Entry guard: importable for tests, runnable as the hook command.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[context-memory] refresh failed: ${err}`)
    // Still exit 0: compaction must proceed even if the digest refresh broke.
    try {
      process.stdout.write("{}\n")
    } catch {
      // stdout gone — nothing to do.
    }
  })
}