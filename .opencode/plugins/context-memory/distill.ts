// LLM distill: turn the compaction transcript delta into a digest update.
//
// The compaction hook owns the compaction (event.result = HOT + pointer), so the
// model call OpenCode would have spent on summarization is free. We spend it here:
// existing digest + messages-since-last-update -> structured JSON update.
// This is the "graphify-for-intent spirit at Phase-2 cost" from plan §2.0: the
// distill sees the digest, so the model doesn't re-derive context from scratch.
//
// Failure mode: any error -> undefined -> the hook falls back to a rule-based
// refresh (header bump + pointer). Compaction still succeeds either way.

import type { DistillInput } from "./digest.ts"

export interface DistillModel {
  providerID: string
  id: string
}

export interface DistillOptions {
  distillModel?: DistillModel
  maxDeltaChars?: number // default 60_000
  maxArchiveInPrompt?: number // default 10
}

interface Ctx {
  experimental: {
    generate: {
      // RPC: POST /api/experimental/generate/text, payload { prompt, model? }.
      // Response: SDK resolves to { text }; the HTTP success shape is { data: { text } }.
      // extractText handles both (plus a bare string).
      text(input: { model?: { providerID: string; id: string }; prompt: string }): Promise<unknown>
    }
  }
}

export function extractText(res: unknown): string {
  if (typeof res === "string") return res
  if (res && typeof res === "object") {
    const r = res as { text?: unknown; data?: { text?: unknown } }
    if (typeof r.text === "string") return r.text
    if (typeof r.data?.text === "string") return r.data.text
  }
  return ""
}

// ---------------------------------------------------------------- message extraction

function messageRole(m: any): string {
  return m?.role ?? m?.info?.role ?? "unknown"
}

function messageTime(m: any): number | undefined {
  const t = m?.time?.created ?? m?.info?.time?.created ?? m?.createdAt
  return typeof t === "number" ? t : undefined
}

function summarizeInput(input: unknown): string {
  try {
    const s = typeof input === "string" ? input : JSON.stringify(input)
    return s.length > 160 ? `${s.slice(0, 160)}…` : s
  } catch {
    return "?"
  }
}

// Message parts live under different keys depending on shape:
// - SDK/storage messages: m.parts (or m.info.parts)
// - compaction-hook event messages (2.6.x): m.content = [{type:"text",text},...]
//   (sometimes a bare string)
function messageParts(m: any): any[] {
  if (Array.isArray(m?.parts)) return m.parts
  if (Array.isArray(m?.info?.parts)) return m.info.parts
  if (Array.isArray(m?.content)) return m.content
  if (typeof m?.content === "string" && m.content) return [{ type: "text", text: m.content }]
  return []
}

function messageText(m: any): string {
  const parts = messageParts(m)
  const out: string[] = []
  for (const p of parts) {
    if (!p || typeof p !== "object") continue
    if (p.type === "text" && typeof p.text === "string") {
      out.push(p.text)
    } else if (p.type === "tool") {
      const name = p.tool ?? p.name ?? p.state?.tool ?? "?"
      const state = p.state ?? p
      out.push(`[tool ${name} ${summarizeInput(state.input ?? state.args ?? {})}]`)
    }
  }
  return out.join("\n")
}

// Build the transcript delta: messages newer than the digest's Updated stamp,
// oldest-first, capped at maxDeltaChars (kept from the newest end).
export function buildDelta(messages: any[], sinceISO: string | undefined, maxChars: number): string {
  if (!messages?.length) return ""
  // Invalid / unparseable since -> epoch (include everything) rather than NaN,
  // which silently behaved like epoch but was hard to reason about.
  const parsedSince = sinceISO ? Date.parse(sinceISO) : 0
  const since = Number.isFinite(parsedSince) ? parsedSince : 0
  const picked: { role: string; text: string }[] = []
  for (const m of messages) {
    const t = messageTime(m)
    if (since && t !== undefined && t <= since) continue
    const role = messageRole(m)
    const text = messageText(m)
    if (!text.trim()) continue
    picked.push({ role, text })
  }
  // Walk from newest, accumulate until the cap. A single oversized message is
  // truncated to fit the cap (previously the first chunk was always accepted).
  const chunks: string[] = []
  let total = 0
  for (let i = picked.length - 1; i >= 0; i--) {
    const header = `### ${picked[i].role}\n`
    let chunk = `${header}${picked[i].text}`
    if (total + chunk.length > maxChars) {
      if (chunks.length > 0) break
      const room = Math.max(0, maxChars - total - header.length)
      chunk = `${header}${picked[i].text.slice(0, room)}`
    }
    chunks.push(chunk)
    total += chunk.length
  }
  chunks.reverse()
  return chunks.join("\n\n")
}

// ---------------------------------------------------------------- prompt

function buildPrompt(digestView: string, delta: string): string {
  return `You maintain a session memory digest for a long-running coding session.

The digest is the session's external memory: HOT (current state), INDEX (anchor table), ARCHIVE (append-only detail). It survives context compaction; the transcript below may not.

## Existing digest

${digestView}

## New messages since the digest was last updated

${delta || "(nothing new — the digest is already current; just confirm/refresh the HOT section)"}

## Your job

Emit ONE JSON object describing the digest update:

{
  "task": "one-line task summary for the header",
  "currentTask": "2-3 lines: what we are doing right now",
  "activeFiles": [{ "path": "path/to/file.ts", "role": "one line" }],
  "decisions": [{ "id": "D-009 or null for new", "text": "decision — because reason" }],
  "threads": ["open question or next step"],
  "entries": [{
    "tag": "task|decision|problem|file|research|fact",
    "topic": "short keyword-rich phrase",
    "context": "why this came up",
    "outcome": "what was decided/done",
    "files": ["paths touched"],
    "detail": "the substance — self-contained, a reader with zero session history can act on it"
  }]
}

Rules:
- "entries" capture durable facts from the NEW messages that would otherwise be lost: decisions (+reason), problems (+resolution), research findings, file facts. Skip facts the existing ARCHIVE already covers.
- "detail" must be self-contained. Terse: ≤ ~10 lines per entry, ≤ 8 entries total.
- "decisions" is the FULL current HOT decision list: keep existing D-### ids for decisions already in the digest (id field), null for new ones.
- "threads" replaces the old list: currently open questions / next steps only.
- "activeFiles" replaces the old list: the files that matter NOW.
- Pick tags from the fixed vocabulary. Prefer the most specific.
- Reply with JSON only (a \`\`\`json fence is fine).`
}

// ---------------------------------------------------------------- JSON extraction

function isDistillShape(p: unknown): p is DistillInput {
  if (!p || typeof p !== "object" || Array.isArray(p)) return false
  const o = p as Record<string, unknown>
  if (o.task !== undefined && typeof o.task !== "string") return false
  if (o.currentTask !== undefined && typeof o.currentTask !== "string") return false
  if (o.activeFiles !== undefined) {
    if (!Array.isArray(o.activeFiles)) return false
    for (const f of o.activeFiles as unknown[]) {
      if (!f || typeof f !== "object" || typeof (f as any).path !== "string" || typeof (f as any).role !== "string") return false
    }
  }
  if (o.decisions !== undefined) {
    if (!Array.isArray(o.decisions)) return false
    for (const d of o.decisions as unknown[]) {
      if (!d || typeof d !== "object" || typeof (d as any).text !== "string") return false
    }
  }
  if (o.threads !== undefined) {
    if (!Array.isArray(o.threads) || o.threads.some((t) => typeof t !== "string")) return false
  }
  if (o.entries !== undefined) {
    if (!Array.isArray(o.entries)) return false
    for (const e of o.entries as unknown[]) {
      if (!e || typeof e !== "object") return false
    }
  }
  return true
}

export function extractJSON(text: string): DistillInput | undefined {
  const fence = text.match(/```(?:json)?\s*([\s\S]*?)```/)
  const candidates = [fence?.[1], text]
  for (const c of candidates) {
    if (!c) continue
    const start = c.indexOf("{")
    const end = c.lastIndexOf("}")
    if (start === -1 || end <= start) continue
    try {
      const parsed = JSON.parse(c.slice(start, end + 1))
      if (parsed && typeof parsed === "object" && isDistillShape(parsed)) return parsed as DistillInput
    } catch {
      // try next candidate
    }
  }
  return undefined
}

// ---------------------------------------------------------------- entry point

export async function distillDigest(
  ctx: Ctx,
  params: {
    model: DistillModel
    digestView: string
    delta: string
  },
  options: DistillOptions,
): Promise<DistillInput | undefined> {
  const model = options.distillModel ?? params.model
  try {
    const prompt = buildPrompt(params.digestView, params.delta)
    const res = await ctx.experimental.generate.text({ model, prompt })
    return extractJSON(extractText(res))
  } catch (err) {
    console.error("[context-memory] distill call failed:", err)
    return undefined
  }
}