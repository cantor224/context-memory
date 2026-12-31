// context-memory — V2 OpenCode plugin.
//
// Phase 2 of the context-memory system (plan: ~/.opencode/plan/context-memory-plan.md).
// Makes the session digest guaranteed instead of hoped-for:
//
//   compaction hook  — owns compaction entirely: distills the transcript delta into
//                      digest.md, sets event.result = { summary: HOT + pointer },
//                      so OpenCode's model summarization is skipped.
//   context hook     — injects the digest pointer into system instructions on every
//                      model call; resolves the reserved budget per request against
//                      the active model and writes it into the digest header.
//   memory_lookup    — keyword search over INDEX (then ARCHIVE full-text), size-capped.
//   stale nudge      — counts messages since the digest update; nudges when stale.
//
// Storage: <dir>/<sessionID>/digest.md, default %TEMP%\opencode\session-memory\.
//
// Options (opencode.json plugins entry, object form):
//   reserved: number | { percent: "5%", of?: "window"|"output" }   default 4000
//   dir: string                                                     default <TEMP>/opencode/session-memory
//   distillModel: { providerID, id }                                default: the session's model
//   maxAgeDays: number                                              default 14 (digest sweep)

import { Plugin } from "@opencode/plugin"
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

import { resolveBudget, type BudgetOption } from "./budget.ts"
import {
  type Digest,
  newDigest,
  readDigest,
  writeDigest,
  renderPointer,
  applyDistill,
  lookupDigest,
  now,
} from "./digest.ts"
import { buildDelta, distillDigest, type DistillModel } from "./distill.ts"
import { GraphStore, readEvidenceText, type NodeType, type NodeStatus } from "./graph/store.ts"
import { projectKey, graphRoot } from "./graph/project-key.ts"
import { extractNodes, type ExtractOptions } from "./graph/extract.ts"
import { renderSearch, renderExpand, renderEvidence } from "./graph/edges.ts"

interface PluginOptions {
  reserved?: BudgetOption
  dir?: string
  distillModel?: DistillModel
  maxAgeDays?: number
  maxDeltaChars?: number
  // Phase 3 (graph)
  extractModel?: DistillModel // default: distillModel ?? the session's model
  graphDir?: string // default graphRoot() — test escape hatch
  maxNodes?: number // default 30
  maxCandidates?: number // default 10
  maxAgeHours?: number // default 1 — extraction freshness window
}

const STALE_MESSAGES = 30
const STALE_MINUTES = 20

export default Plugin.define({
  id: "context-memory",
  async setup(ctx) {
    const options: PluginOptions = (ctx.options ?? {}) as PluginOptions
    const canonicalDir = ctx.location?.project?.canonical ?? ctx.location?.directory ?? process.cwd()
    const project = path.basename(canonicalDir)
    const gKey = projectKey(canonicalDir)

    // Phase 3: project graph store, opened lazily (first compaction or first
    // graph tool call). One cached handle per db path inside GraphStore.
    let graphStore: GraphStore | undefined
    function graph(): GraphStore | undefined {
      try {
        graphStore ??= GraphStore.open(path.join(options.graphDir ?? graphRoot(), gKey, "graph.db"))
        return graphStore
      } catch (err) {
        console.error("[context-memory] graph store open failed:", err)
        return undefined
      }
    }

    // Per-session write lock: the context and compaction hooks can race on digest.md.
    const locks = new Map<string, Promise<unknown>>()
    function withLock<T>(key: string, fn: () => Promise<T>): Promise<T> {
      const prev = locks.get(key) ?? Promise.resolve()
      const next = prev.then(fn, fn)
      locks.set(key, next.catch(() => undefined))
      return next
    }

    function rootDir(): string {
      return options.dir ?? path.join(process.env.TEMP ?? os.tmpdir(), "opencode", "session-memory")
    }
    function digestPath(sessionID: string): string {
      return path.join(rootDir(), sessionID, "digest.md")
    }

    async function limitsFor(model: { providerID: string; id: string }) {
      try {
        const models = await ctx.model.list()
        const m = models.find((x) => x.providerID === model.providerID && x.id === model.id)
        return m?.limit
      } catch {
        return undefined
      }
    }

    // ---------------------------------------------------------------- compaction hook

    await ctx.session.hook("compaction", async (event) => {
      const sessionID = event.sessionID
      const p = digestPath(sessionID)
      try {
        await withLock(sessionID, async () => {
          const budget = resolveBudget(options.reserved, await limitsFor(event.model))
          const existing = await readDigest(p)
          const first = !existing
          let digest = existing ?? newDigest(sessionID, project)
          digest.budget = budget

          // Distill: existing digest + messages since last update -> JSON update.
          // First compaction: newDigest stamps updated=now(), which would filter out
          // every message — pass "" so the delta is the full transcript.
          const digestView = viewForPrompt(digest)
          const delta = buildDelta(event.messages, first ? "" : digest.updated, options.maxDeltaChars ?? 60_000)
          const model = options.distillModel ?? { providerID: event.model.providerID, id: event.model.id }
          const distill = await distillDigest(ctx, { model, digestView, delta }, options)
          if (distill) applyDistill(digest, distill)
          digest.updated = now()
          await writeDigest(p, digest)
        })
        const digest = await readDigest(p)
        if (digest) {
          // Plugin owns the compaction: HOT + pointer line, no model re-summarization.
          event.result = { summary: renderPointer(digest, p) }

          // Phase 3: extract durable facts from the fresh ARCHIVE entries into the
          // project graph. Piggybacks the compaction call — no extra round-trip
          // beyond the extraction prompt itself. extractNodes never throws (D-018);
          // the digest stays the source of truth and re-ingests on next compaction.
          const gs = graph()
          if (gs) {
            const outcome = await extractNodes(
              ctx,
              {
                model: options.extractModel ?? { providerID: event.model.providerID, id: event.model.id },
                digest,
                store: gs,
                project: gKey,
                digestPath: p,
              },
              options,
            )
            if (outcome.nodes > 0 || outcome.edges > 0) {
              console.error(
                `[context-memory] graph: +${outcome.nodes} nodes, ${outcome.edges} edges (${outcome.supersedes} supersedes)`,
              )
            }
          }
        }
      } catch (err) {
        console.error("[context-memory] compaction hook failed:", err)
        // No event.result -> OpenCode's own summarization runs (graceful degradation).
      }
    })

    // ---------------------------------------------------------------- context hook

    await ctx.session.hook("context", async (event) => {
      try {
        const sessionID = event.sessionID
        const p = digestPath(sessionID)
        const budget = resolveBudget(options.reserved, await limitsFor(event.model))
        const digest = await readDigest(p)

        const lines: string[] = [
          "## Session memory (context-memory plugin)",
          "",
          `This session keeps an on-disk digest: \`${p}\``,
          "Sections: HOT (current state) · INDEX (anchor table) · ARCHIVE (append-only detail).",
          "Recall earlier decisions/files/findings with the `memory_lookup` tool instead of re-investigating.",
          "Maintained automatically at compaction; you may also update it directly.",
        ]
        if (digest) {
          lines.push("", `Updated: ${digest.updated} | Budget: ${budget.tokens} tok | ARCHIVE: ${digest.archive.length} entries`)
          const fresh = countSince(digest.updated, event.messages)
          if (fresh > STALE_MESSAGES && ageMinutes(digest.updated) > STALE_MINUTES) {
            lines.push(`Stale check: ~${fresh} messages since the last digest update — consider refreshing it.`)
          }
        } else {
          lines.push("", "No digest yet for this session — one is created at compaction.")
        }
        event.system.push({ type: "text", text: lines.join("\n") })

        // Transparency rule: keep the resolved budget visible in the digest header.
        // Re-read under the per-session lock so a concurrent compaction write is
        // never clobbered by a stale read (atomic rename prevents torn files,
        // but only the lock prevents lost updates).
        if (digest && digest.budget.tokens !== budget.tokens) {
          await withLock(sessionID, async () => {
            const fresh = await readDigest(p)
            if (!fresh) return
            if (fresh.budget.tokens === budget.tokens) return
            fresh.budget = budget
            await writeDigest(p, fresh)
          })
        }
      } catch (err) {
        console.error("[context-memory] context hook failed:", err)
      }
    })

    // ---------------------------------------------------------------- memory_lookup tool

    await ctx.tool.transform((editor) => {
      editor.add({
        name: "memory_lookup",
        description:
          "Search this session's memory digest for earlier decisions, files, problems, and findings. " +
          "Use it before re-investigating something done earlier, or to answer 'what did we decide about X'. " +
          "Recall beats re-reading history: at most 2 lookups before acting on best current knowledge.",
        input: {
          type: "object",
          properties: {
            query: {
              type: "string",
              description: "Space-separated keywords to search for (matched against INDEX, then ARCHIVE full text).",
            },
            section: {
              type: "string",
              enum: ["hot", "index", "archive"],
              description: "Restrict to a digest section instead of searching (index lists all anchors).",
            },
            anchor: {
              type: "string",
              description: "Return one specific ARCHIVE entry in full, e.g. A-007.",
            },
          },
          additionalProperties: false,
        },
        execute: async (input: { query?: string; section?: "hot" | "index" | "archive"; anchor?: string }, context) => {
          const sessionID = context.sessionID
          const digest = await readDigest(digestPath(sessionID))
          if (!digest) return { content: `No digest yet for session ${sessionID}. It is created at compaction.` }
          const capChars = Math.max(1_000, Math.floor(digest.budget.tokens / 2)) * 4
          return { content: lookupDigest(digest, { ...input, capChars }) }
        },
      })

      // ---------------------------------------------------------------- graph tools (Phase 3)

      const noGraph = { content: "Context graph unavailable (could not open the graph store). Check the log for `[context-memory] graph store open failed`." }

      editor.add({
        name: "context_graph_search",
        description:
          "Keyword search over the project's persistent context graph (durable decisions, problems, goals, " +
          "files, terms, constraints, artifacts extracted from session digests across ALL sessions of this " +
          "project). Unlike memory_lookup (this session's digest), the graph survives session resets and " +
          "temp cleanup. Use it for cross-session resume: 'what did we decide about X', 'why does this file " +
          "look like that'. Results carry node ids + evidence pointers; expand/evidence walk deeper.",
        input: {
          type: "object",
          properties: {
            query: { type: "string", description: "Space-separated keywords (FTS5 over title/summary)." },
            type: {
              type: "string",
              enum: ["decision", "problem", "goal", "file", "term", "constraint", "artifact"],
              description: "Restrict to one node type.",
            },
            status: {
              type: "string",
              enum: ["active", "superseded", "resolved", "all"],
              description: "Node status filter. Default 'active' — superseded nodes are stale by design; use 'all' to trace history.",
            },
            limit: { type: "integer", description: "Max results (default 10, max 50)." },
          },
          required: ["query"],
          additionalProperties: false,
        },
        execute: async (input: { query: string; type?: NodeType; status?: NodeStatus | "all"; limit?: number }) => {
          const gs = graph()
          if (!gs) return noGraph
          const results = gs.search(input.query, { type: input.type, status: input.status, limit: input.limit })
          return { content: renderSearch(input.query, results, { type: input.type, status: input.status }) }
        },
      })

      editor.add({
        name: "context_graph_expand",
        description:
          "Walk the context graph around one node: neighbors + edge relations (what decided this, what it " +
          "blocks, what supersedes it, what it mentions). Depth 1..3, both edge directions. Use after " +
          "context_graph_search when a hit needs its history or consequences.",
        input: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Node id (n-...) from context_graph_search." },
            depth: { type: "integer", description: "Hops from the node (default 1, max 3)." },
          },
          required: ["nodeId"],
          additionalProperties: false,
        },
        execute: async (input: { nodeId: string; depth?: number }) => {
          const gs = graph()
          if (!gs) return noGraph
          return { content: renderExpand(input.nodeId, gs.expand(input.nodeId, input.depth ?? 1)) }
        },
      })

      editor.add({
        name: "context_graph_evidence",
        description:
          "Read the digest entry cited by a graph node (provenance: graph node -> digest entry -> raw " +
          "session). Returns the full ARCHIVE entry text behind a search hit. If the digest was swept " +
          "(temp cleanup), the pointer is still returned and the raw session may hold the rest.",
        input: {
          type: "object",
          properties: {
            nodeId: { type: "string", description: "Node id (n-...) from context_graph_search." },
          },
          required: ["nodeId"],
          additionalProperties: false,
        },
        execute: async (input: { nodeId: string }) => {
          const gs = graph()
          if (!gs) return noGraph
          const node = gs.getNode(input.nodeId)
          const text = node ? readEvidenceText(node.digestPath, node.anchor) : undefined
          return { content: renderEvidence(input.nodeId, node, text) }
        },
      })
    })

    // ---------------------------------------------------------------- sweep old digests

    void sweep(rootDir(), options.maxAgeDays ?? 14)

    console.error(
      `[context-memory] loaded (dir=${rootDir()}, reserved=${JSON.stringify(options.reserved ?? 4000)}, project=${project})`,
    )
  },
})

// ---------------------------------------------------------------- helpers

function viewForPrompt(digest: Digest): string {
  // HOT + INDEX + the tail of ARCHIVE (the distill needs recent anchors to avoid duplicates).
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

function countSince(updated: string, messages: any[]): number {
  const since = Date.parse(updated)
  if (!Number.isFinite(since)) return 0
  let n = 0
  for (const m of messages ?? []) {
    const t = m?.time?.created ?? m?.info?.time?.created
    if (typeof t === "number" && t > since) n++
  }
  return n
}

function ageMinutes(updated: string): number {
  const t = Date.parse(updated)
  if (!Number.isFinite(t)) return 0
  return (Date.now() - t) / 60_000
}

async function sweep(root: string, maxAgeDays: number): Promise<void> {
  try {
    const entries = await fs.readdir(root, { withFileTypes: true })
    const cutoff = Date.now() - maxAgeDays * 86_400_000
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const dir = path.join(root, e.name)
      try {
        const stat = await fs.stat(dir)
        if (stat.mtimeMs < cutoff) {
          await fs.rm(dir, { recursive: true, force: true })
          console.error(`[context-memory] swept old digest dir: ${e.name}`)
        }
      } catch {
        // stat/rm race — ignore
      }
    }
  } catch {
    // root doesn't exist yet — nothing to sweep
  }
}