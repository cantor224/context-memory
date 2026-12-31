// LLM extraction: digest ARCHIVE entries -> typed nodes + edges (plan §3.3).
//
// The compaction hook just wrote digest.md; this reads the entries it produced
// and extracts durable facts as graph nodes. Runs on the SAME cheap model as
// distill (or distillModel option), piggybacking the compaction call — no extra
// round-trip beyond the extraction prompt itself.
//
// Input:  digest (parsed), store (for FTS candidate feed + upsert)
// Output: { nodes: UpsertNodeResult[], edges: number }
//
// Supersedes feed: before extraction, query FTS for existing nodes that share
// keywords with the entry topics; feed their titles + IDs back to the model so
// it can emit `supersedes` edges when a new decision contradicts an old one.
//
// Idempotency: upsertNode keyed on (project, type, title_norm); re-ingesting
// the same entry after a re-compaction updates summary/evidence, not duplicates.
//
// Failure mode: any error -> 0 nodes; the digest is the source of truth and
// can be re-ingested on the next compaction.

import type { Digest } from "../digest.ts"
import type { GraphStore } from "./store.ts"

export interface ExtractModel {
  providerID: string
  id: string
}

export interface ExtractOptions {
  extractModel?: ExtractModel
  maxNodes?: number // default 30
  maxCandidates?: number // default 10 (FTS feed per entry)
  maxAgeHours?: number // default 1 — only re-ingest entries updated within this window
}

interface Ctx {
  experimental: {
    generate: {
      // RPC: POST /api/experimental/generate/text, payload { prompt, model? }.
      // Response: SDK resolves to { text }; the HTTP success shape is { data: { text } }.
      text(input: { model?: { providerID: string; id: string }; prompt: string }): Promise<unknown>
    }
  }
}

export interface ExtractNodeInput {
  type: string
  title: string
  summary?: string
  anchor: string
}

export interface ExtractEdgeInput {
  from: string // anchor (A-###) or title
  to: string
  relation: string
}

export interface ExtractResult {
  nodes?: ExtractNodeInput[]
  edges?: ExtractEdgeInput[]
}

export interface ExtractOutcome {
  nodes: number
  edges: number
  supersedes: number
}

// ---------------------------------------------------------------- prompt

function buildPrompt(entries: string[], candidates: Map<string, string[]>): string {
  const lines: string[] = [
    `You extract durable knowledge from a session digest into a typed graph.`,
    ``,
    `## Digest entries`,
    ``,
    entries.join("\n\n"),
    ``,
  ]

  // Candidate feed: for each entry, existing nodes that share keywords.
  let hasCandidates = false
  for (const [anchor, titles] of candidates) {
    if (titles.length > 0) {
      if (!hasCandidates) {
        lines.push(`## Existing graph nodes (supersedes candidates)`, ``)
        hasCandidates = true
      }
      lines.push(`### ${anchor} shares keywords with:`)
      for (const t of titles) lines.push(`- ${t}`)
      lines.push(``)
    }
  }

  lines.push(`## Your job`, ``)
  lines.push(`Emit ONE JSON object:`, ``)
  lines.push(`{`, `  "nodes": [{`, `    "type": "decision|problem|goal|file|term|constraint|artifact",`, `    "title": "short label (≤ 60 chars)",`, `    "summary": "1–3 sentences, self-contained",`, `    "anchor": "A-###"`, `  }],`, `  "edges": [{`, `    "from": "A-### or title of the source node",`, `    "to": "A-### or title of the target node",`, `    "relation": "decided_by|supersedes|blocked_by|resolved_by|relates_to|mentions"`, `  }]`, `}`, ``)
  lines.push(`Rules:`, ``)
  lines.push(`- One node per durable fact (decision/problem/goal/term/constraint/artifact). Skip ephemeral state (current task, open threads).`)
  lines.push(`- "title" is a short label; "summary" is self-contained (a reader with zero session history can act on it).`)
  lines.push(`- "anchor" is the ARCHIVE entry this node came from (A-###).`)
  lines.push(`- "edges" link nodes. Prefer "supersedes" when a new decision contradicts an existing node (check the candidate feed above).`)
  lines.push(`- Reply with JSON only (a \`\`\`json fence is fine).`)
  return lines.join("\n")
}

// ---------------------------------------------------------------- JSON extraction

export function extractJSON(text: string): ExtractResult | undefined {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidates = [fence?.[1], text]
  for (const c of candidates) {
    if (!c) continue
    const start = c.indexOf("{")
    const end = c.lastIndexOf("}")
    if (start === -1 || end <= start) continue
    try {
      const parsed = JSON.parse(c.slice(start, end + 1))
      if (parsed && typeof parsed === "object") return parsed as ExtractResult
    } catch {
      // try next candidate
    }
  }
  return undefined
}

// ---------------------------------------------------------------- entry point

function entryAge(e: { date: string }): number {
  // Digest dates are "YYYY-MM-DD[ HH:MM]" written by now() in LOCAL time.
  // Reconstruct a local Date from the components (the Date constructor is
  // local by definition) — avoids Date.parse's zoneless-as-UTC quirk.
  const m = e.date.match(/^(\d{4})-(\d{2})-(\d{2})(?:[ T](\d{2}):(\d{2}))?/)
  if (!m) return Number.POSITIVE_INFINITY
  const local = new Date(
    Number(m[1]),
    Number(m[2]) - 1,
    Number(m[3]),
    Number(m[4] ?? 0),
    Number(m[5] ?? 0),
  ).getTime()
  return Date.now() - local
}

function resolveEdgeEndpoint(
  reference: string,
  anchorToID: Map<string, string>,
  store: GraphStore,
  project: string,
): string | undefined {
  const anchored = anchorToID.get(reference)
  if (anchored) return anchored
  if (reference.startsWith("n-")) return reference
  // The prompt permits titles. Resolve only an unambiguous exact title match;
  // silently choosing one of several same-title nodes could create a wrong edge.
  const matches = store.findNodesByTitle(project, reference)
  return matches.length === 1 ? matches[0].id : undefined
}

export async function extractNodes(
  ctx: Ctx,
  params: {
    model: ExtractModel
    digest: Digest
    store: GraphStore
    project: string
    digestPath: string
  },
  options: ExtractOptions,
): Promise<ExtractOutcome> {
  const digest = params.digest
  const store = params.store
  let attempted: string[] = []
  const mark = (status: "pending" | "failed" | "succeeded") => {
    for (const anchor of attempted) {
      try {
        store.setExtractionState(params.project, params.digestPath, anchor, status)
      } catch {
        // The original extraction result is still more useful than a state-write error.
      }
    }
  }

  try {
    // Fresh entries are normal extraction work. Failed/pending entries are also
    // retained as retries even after they age out of maxAgeHours, so a failed
    // compaction is not permanently skipped.
    const maxAgeMs = (options.maxAgeHours ?? 1) * 3_600_000
    const states = store.extractionStates(params.project, params.digestPath)
    const maxEntries = Math.max(1, options.maxNodes ?? 30)
    const retries = digest.archive.filter((e) => {
      const status = states.get(e.anchor)
      return status === "failed" || status === "pending"
    })
    const retryAnchors = new Set(retries.map((e) => e.anchor))
    const fresh = digest.archive.filter(
      (e) => !retryAnchors.has(e.anchor) && entryAge(e) <= maxAgeMs,
    )
    // Prioritize retries, then fill any remaining slots with fresh entries.
    const entries = retries.slice(-maxEntries)
    if (entries.length < maxEntries) {
      entries.push(...fresh.slice(-(maxEntries - entries.length)))
    }
    if (entries.length === 0) return { nodes: 0, edges: 0, supersedes: 0 }

    attempted = entries.map((e) => e.anchor)
    // Pending also makes a crash/interruption retryable on a later compaction.
    for (const anchor of attempted) {
      store.setExtractionState(params.project, params.digestPath, anchor, "pending")
    }

    const entryTexts = entries.map((e) => {
      const lines = [`### ${e.anchor} [${e.tag}] — ${e.date} — ${e.topic}`]
      if (e.context) lines.push(`Context: ${e.context}`)
      if (e.outcome) lines.push(`Outcome: ${e.outcome}`)
      if (e.files.length) lines.push(`Files: ${e.files.join(", ")}`)
      if (e.detail) lines.push(`Detail: ${e.detail}`)
      return lines.join("\n")
    })

    // FTS candidate feed: for each entry, find existing nodes that share keywords.
    const candidates = new Map<string, string[]>()
    for (const e of entries) {
      const query = `${e.topic} ${e.detail}`.slice(0, 200)
      const found = store.candidates(query, options.maxCandidates ?? 10)
      const titles = found
        .filter((c) => c.id !== "self") // exclude nodes from this same entry (if any)
        .map((c) => `${c.id} [${c.type}/${c.status}] — ${c.title}`)
      if (titles.length > 0) candidates.set(e.anchor, titles)
    }

    const prompt = buildPrompt(entryTexts, candidates)
    const model = options.extractModel ?? params.model
    const res = await ctx.experimental.generate.text({ model, prompt })
    const result = extractJSON(extractText(res))
    if (!result) {
      mark("failed")
      return { nodes: 0, edges: 0, supersedes: 0 }
    }

    // Upsert nodes. Only trust anchors from the entries we actually extracted:
    // a model-supplied anchor outside this batch has no evidence behind it.
    const anchorToID = new Map<string, string>()
    let nodeCount = 0
    for (const n of result.nodes ?? []) {
      if (!n.title?.trim() || !attempted.includes(n.anchor)) continue
      const upserted = store.upsertNode({
        type: n.type,
        title: n.title,
        summary: n.summary ?? "",
        project: params.project,
        sessionID: digest.sessionID,
        digestPath: params.digestPath,
        anchor: n.anchor,
      })
      anchorToID.set(n.anchor, upserted.id)
      nodeCount++
    }

    // Add edges. References may be anchors from this result, node IDs, or titles.
    let edgeCount = 0
    let supersedesCount = 0
    for (const e of result.edges ?? []) {
      const fromID = resolveEdgeEndpoint(e.from, anchorToID, store, params.project)
      const toID = resolveEdgeEndpoint(e.to, anchorToID, store, params.project)
      if (!fromID || !toID) continue
      if (e.relation === "supersedes") {
        // supersede() adds the edge AND marks the old node; only count the edge
        // when it was actually inserted (a pre-superseded old node can still
        // gain a fresh edge, so status change alone is not the signal).
        if (store.supersede(toID, fromID)) { supersedesCount++; edgeCount++ }
      } else {
        if (store.addEdge(fromID, toID, e.relation)) edgeCount++
      }
    }

    mark("succeeded")
    return { nodes: nodeCount, edges: edgeCount, supersedes: supersedesCount }
  } catch (err) {
    mark("failed")
    console.error("[context-memory] graph extraction failed:", err)
    return { nodes: 0, edges: 0, supersedes: 0 }
  }
}

function extractText(res: unknown): string {
  if (typeof res === "string") return res
  if (res && typeof res === "object") {
    const r = res as { text?: unknown; data?: { text?: unknown } }
    if (typeof r.text === "string") return r.text
    if (typeof r.data?.text === "string") return r.data.text
  }
  return ""
}