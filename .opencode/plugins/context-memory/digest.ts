// Digest file format: parse / render / roll-down / merge / search.
//
// Layout (contract with references/digest-template.md in this package):
//   # Session Memory: <sessionID>
//   Updated: ... | Project: ... | Task: ...
//   Budget: N tok (why)
//   ## HOT      — current state, hard-capped at the resolved budget
//   ## INDEX    — | Anchor | Type | Keywords | Topic | one row per ARCHIVE entry
//   ## ARCHIVE  — append-only entries: ### A-### [tag] — date — topic
//
// Phase 2 renderer contract: only HOT + INDEX are loaded into context;
// ARCHIVE is paged on demand (memory_lookup / read / grep).
//
// IDs: ARCHIVE anchors A-### are stable; decisions carry D-### ids in HOT.
// Type tags (fixed vocabulary): task | decision | problem | file | research | fact.

import { randomUUID } from "node:crypto"
import fs from "node:fs/promises"
import path from "node:path"

export const TAGS = ["task", "decision", "problem", "file", "research", "fact"] as const
export type Tag = (typeof TAGS)[number]

export interface ArchiveEntry {
  anchor: string
  tag: Tag
  date: string // "YYYY-MM-DD HH:MM"
  topic: string
  context: string
  outcome: string
  files: string[]
  detail: string
}

export interface IndexRow {
  anchor: string
  tag: Tag
  keywords: string
  topic: string
}

export interface Digest {
  sessionID: string
  updated: string // "YYYY-MM-DD HH:MM"
  project: string
  task: string
  budget: { tokens: number; why: string }
  hot: string // raw markdown between "## HOT" and "## INDEX"
  index: IndexRow[]
  archive: ArchiveEntry[]
}

// ---------------------------------------------------------------- formatting

export function now(): string {
  const d = new Date()
  const p = (n: number) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}

function anchorNum(anchor: string): number {
  const m = anchor.match(/^A-(\d+)$/)
  return m ? Number(m[1]) : 0
}

export function nextAnchor(digest: Digest): string {
  let max = 0
  for (const e of digest.archive) max = Math.max(max, anchorNum(e.anchor))
  return `A-${String(max + 1).padStart(3, "0")}`
}

function nextDecisionID(digest: Digest): number {
  let max = 0
  for (const m of digest.hot.matchAll(/\[D-(\d+)\]/g)) max = Math.max(max, Number(m[1]))
  // Rolled-down decisions keep their IDs in ARCHIVE. Including them prevents
  // a later compaction from reusing an ID that is no longer visible in HOT.
  for (const e of digest.archive) {
    const text = `${e.topic}\n${e.outcome}\n${e.detail}`
    for (const m of text.matchAll(/\[D-(\d+)\]/g)) max = Math.max(max, Number(m[1]))
  }
  return max + 1
}

export function keywordsFor(text: string): string {
  // Keyword-rich row for INDEX: distinctive tokens from the text, deduped, lowercase.
  const words = text
    .toLowerCase()
    .split(/[^a-z0-9_./-]+/)
    .filter((w) => w.length >= 3 && !STOPWORDS.has(w))
  const seen = new Set<string>()
  const out: string[] = []
  for (const w of words) {
    if (!seen.has(w)) {
      seen.add(w)
      out.push(w)
    }
    if (out.length >= 8) break
  }
  return out.join(", ")
}

const STOPWORDS = new Set([
  "the", "and", "for", "with", "that", "this", "from", "were", "was", "are", "has", "have",
  "not", "but", "they", "them", "then", "than", "into", "over", "under", "about", "after",
  "before", "when", "what", "where", "which", "who", "why", "how", "all", "any", "some",
  "one", "two", "out", "its", "his", "her", "our", "you", "your", "we", "you", "can", "will",
  "just", "like", "been", "being", "does", "did", "done", "more", "most", "other", "each",
])


// Field values are escaped on render (backslash -> double-backslash, newline -> \n,
// CR -> \r) so a multiline value containing "Outcome:", "###" etc. can never be
// mistaken for metadata or a new ARCHIVE heading. Legacy files written before
// escaping still parse line-by-line via field().
export function encodeFieldValue(v: string): string {
  return v.replace(/\\/g, "\\\\").replace(/\n/g, "\\n").replace(/\r/g, "\\r")
}
export function decodeFieldValue(v: string): string {
  let out = ""
  for (let i = 0; i < v.length; i++) {
    if (v[i] === "\\" && i + 1 < v.length) {
      const next = v[i + 1]
      if (next === "n") { out += "\n"; i++; continue }
      if (next === "r") { out += "\r"; i++; continue }
      if (next === "\\") { out += "\\"; i++; continue }
    }
    out += v[i]
  }
  return out
}

// ---------------------------------------------------------------- parse


export function newDigest(sessionID: string, project: string): Digest {
  return {
    sessionID,
    updated: now(),
    project,
    task: "",
    budget: { tokens: 4000, why: "default 4000 (initial)" },
    hot: [
      "### Current task\n",
      "",
      "### Active files\n",
      "",
      "### Recent decisions\n",
      "",
      "### Open threads\n",
    ].join("\n"),
    index: [],
    archive: [],
  }
}

export function parseDigest(text: string, sessionID: string): Digest {
  const digest = newDigest(sessionID, "")

  // Header
  const titleMatch = text.match(/^#\s+Session Memory:\s*(\S+)/m)
  if (titleMatch?.[1]) digest.sessionID = titleMatch[1]
  const updatedMatch = text.match(/^Updated:\s*([^|\n]+?)\s*(?:\||$)/m)
  if (updatedMatch?.[1]) digest.updated = updatedMatch[1].trim()
  const taskMatch = text.match(/^Updated:.*\|\s*Task:\s*(.+)$/m)
  if (taskMatch?.[1]) digest.task = taskMatch[1].trim()
  const projectMatch = text.match(/^Updated:.*\|\s*Project:\s*([^|\n]+?)\s*(?:\||$)/m)
  if (projectMatch?.[1]) digest.project = projectMatch[1].trim()
  // Greedy up to the last ")" on the line, so a legacy "why" that itself
  // contains parentheses still round-trips (renderer re-wraps in one pair).
  const budgetMatch = text.match(/^Budget:\s*(\d+)\s*tok\s*\((.*)\)\s*$/m)
  if (budgetMatch) digest.budget = { tokens: Number(budgetMatch[1]), why: budgetMatch[2].trim() }

  // Sections
  const sections = splitSections(text)
  digest.hot = sections.hot ?? ""
  digest.index = parseIndex(sections.index ?? "")
  digest.archive = parseArchive(sections.archive ?? "")
  return digest
}

function splitSections(text: string): { hot?: string; index?: string; archive?: string } {
  const out: { hot?: string; index?: string; archive?: string } = {}
  const re = /^##\s+(HOT|INDEX|ARCHIVE)\s*$/gm
  const marks: { name: string; start: number }[] = []
  for (const m of text.matchAll(re)) marks.push({ name: m[1].toLowerCase(), start: m.index! })
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].start : text.length
    out[marks[i].name as keyof typeof out] = text.slice(marks[i].start, end).replace(/^##\s+\w+\s*\n/, "")
  }
  return out
}

function parseIndex(text: string): IndexRow[] {
  const rows: IndexRow[] = []
  for (const line of text.split("\n")) {
    const m = line.match(/^\|\s*(A-\d+)\s*\|\s*([^|]*?)\s*\|\s*([^|]*?)\s*\|\s*(.*?)\s*\|?\s*$/)
    if (!m) continue
    const tag = (TAGS as readonly string[]).includes(m[2]) ? (m[2] as Tag) : "fact"
    rows.push({ anchor: m[1], tag, keywords: m[3], topic: m[4] })
  }
  return rows
}

function parseArchive(text: string): ArchiveEntry[] {
  const entries: ArchiveEntry[] = []
  // Heading grammar: ### A-### [tag] — date — topic, where the separator is an
  // em dash "—" or a hyphen "-" (both, any mix) and the date is canonical
  // YYYY-MM-DD[ HH:MM]. Splitting on separators and locating the canonical date
  // is more robust than one big regex: leading/trailing separators and mixed
  // hyphen/em-dash styles (hand- or distill-authored) all parse identically.
  // Note: "[ \t]*" not "\s*" — a "\s*" before the tail would cross the line
  // break and swallow the first body line ("Context: ...") into the tail.
  const re = /^###[ \t]+(A-\d+)[ \t]*(?:\[([a-z]+)\])?[ \t]*(.*)$/gm
  const DATE = /^\d{4}-\d{2}-\d{2}(?:\s+\d{2}:\d{2})?$/
  const marks: { index: number; anchor: string; tag: string; date: string; topic: string }[] = []
  for (const m of text.matchAll(re)) {
    let date = ""
    let topic = ""
    // A separator glued straight onto the date ("-2026-12-30 ...") is stripped
    // first; the split below then sees a clean date token.
    let tail = (m[3] ?? "").trim().replace(/^[—-]+(?=\d)/, "").trim()
    if (tail) {
      // Split on a separator: em dash (any spacing) or hyphen with whitespace on
      // at least one side (so a bare hyphen inside "YYYY-MM-DD" or words never
      // counts as a separator).
      const parts = tail.split(/\s*—\s*|(?<=\s)-\s*|\s*-(?=\s)/).filter((s) => s.trim() !== "")
      const dateIdx = parts.findIndex((p) => DATE.test(p.trim()))
      if (dateIdx >= 0) {
        date = parts[dateIdx].trim()
        topic = parts.slice(dateIdx + 1).join(" — ").trim()
      } else {
        // No date in the heading: strip a leading separator, keep the rest as topic.
        topic = tail.replace(/^(?:—|-)\s*/, "").trim()
      }
    }
    marks.push({ index: m.index!, anchor: m[1], tag: m[2] ?? "fact", date, topic: decodeFieldValue(topic) })
  }
  for (let i = 0; i < marks.length; i++) {
    const end = i + 1 < marks.length ? marks[i + 1].index : text.length
    const body = text.slice(marks[i].index, end)
    const entry: ArchiveEntry = {
      anchor: marks[i].anchor,
      tag: (TAGS as readonly string[]).includes(marks[i].tag) ? (marks[i].tag as Tag) : "fact",
      date: marks[i].date,
      topic: marks[i].topic,
      context: field(body, "Context"),
      outcome: field(body, "Outcome"),
      files: field(body, "Files")
        ? field(body, "Files").split(",").map((s) => s.trim()).filter(Boolean)
        : [],
      detail: field(body, "Detail"),
    }
    entries.push(entry)
  }
  return entries
}

function field(body: string, name: string): string {
  const lines = body.split("\n")
  const start = lines.findIndex((line) => line.startsWith(`${name}:`))
  if (start < 0) return ""

  // Fields may continue on following lines (notably Detail). Stop at the next
  // field or archive heading instead of keeping only the first line.
  const values = [lines[start].slice(name.length + 1)]
  for (let i = start + 1; i < lines.length; i++) {
    if (/^(?:Context|Outcome|Files|Detail):/.test(lines[i]) || /^###/.test(lines[i])) break
    values.push(lines[i])
  }
  return decodeFieldValue(values.join("\n").trim())
}

// ---------------------------------------------------------------- render

export function renderDigest(digest: Digest): string {
  const lines: string[] = []
  lines.push(`# Session Memory: ${digest.sessionID}`)
  lines.push("")
  lines.push(`Updated: ${digest.updated} | Project: ${digest.project} | Task: ${digest.task || "(unset)"}`)
  lines.push(`Budget: ${digest.budget.tokens} tok (${digest.budget.why})`)
  lines.push("")
  lines.push("## HOT")
  lines.push("")
  lines.push(digest.hot.trimEnd())
  lines.push("")
  lines.push("## INDEX")
  lines.push("")
  lines.push("| Anchor | Type | Keywords | Topic |")
  lines.push("|--------|------|----------|-------|")
  for (const r of digest.index) {
    lines.push(`| ${r.anchor} | ${r.tag} | ${r.keywords} | ${r.topic} |`)
  }
  lines.push("")
  lines.push("## ARCHIVE")
  lines.push("")
  for (const e of digest.archive) {
    lines.push(renderEntry(e))
    lines.push("")
  }
  // Do not collapse blank lines globally: they may be content inside a multiline
  // ARCHIVE field, and render/parse must round-trip them.
  return lines.join("\n")
}

function renderEntry(e: ArchiveEntry): string {
  const lines = [`### ${e.anchor} [${e.tag}] — ${e.date} — ${encodeFieldValue(e.topic)}`]
  lines.push(`Context: ${encodeFieldValue(e.context)}`)
  lines.push(`Outcome: ${encodeFieldValue(e.outcome)}`)
  if (e.files.length) lines.push(`Files: ${e.files.join(", ")}`)
  lines.push(`Detail: ${encodeFieldValue(e.detail)}`)
  return lines.join("\n")
}

export function renderPointer(digest: Digest, digestPath: string): string {
  return [
    digest.hot.trimEnd(),
    "",
    "---",
    `Full session archive: \`${digestPath}\``,
    "Use `memory_lookup` (keyword search over INDEX + ARCHIVE) or read/grep the file to recall earlier details.",
  ].join("\n")
}

// ---------------------------------------------------------------- roll-down

interface HotSections {
  currentTask: string
  activeFiles: string[]
  decisions: string[]
  threads: string[]
}

export function parseHot(hot: string): HotSections {
  const s: HotSections = { currentTask: "", activeFiles: [], decisions: [], threads: [] }
  let bucket: keyof HotSections | null = null
  for (const line of hot.split("\n")) {
    const h = line.match(/^###\s+(Current task|Active files|Recent decisions|Open threads)/)
    if (h) {
      bucket =
        h[1] === "Current task" ? "currentTask"
        : h[1] === "Active files" ? "activeFiles"
        : h[1] === "Recent decisions" ? "decisions"
        : "threads"
      continue
    }
    if (!bucket) continue
    if (line.startsWith("- ")) {
      ;(s[bucket] as string[]).push(line.slice(2).trim())
    } else if (bucket === "currentTask" && line.trim()) {
      s.currentTask = s.currentTask ? `${s.currentTask} ${line.trim()}` : line.trim()
    }
  }
  return s
}

export function renderHot(s: HotSections): string {
  const lines: string[] = []
  lines.push("### Current task", "", s.currentTask || "(unset)", "")
  lines.push("### Active files", "")
  for (const f of s.activeFiles) lines.push(`- ${f}`)
  lines.push("", "### Recent decisions", "")
  for (const d of s.decisions) lines.push(`- ${d}`)
  lines.push("", "### Open threads", "")
  for (const t of s.threads) lines.push(`- ${t}`)
  lines.push("")
  return lines.join("\n")
}

function hotChars(digest: Digest): number {
  return digest.hot.length
}

// Roll HOT down to the budget: oldest decisions first, then oldest threads.
// Moved items become ARCHIVE entries (keeping their D-### ids) + INDEX rows.
export function rollDown(digest: Digest, budgetTokens: number): number {
  const capChars = Math.max(2_000, budgetTokens * 4) // ~4 chars per token
  let moved = 0
  while (true) {
    const s = parseHot(digest.hot)
    const overBudget = hotChars(digest) > capChars
    // Keep at most 12 HOT decisions, but move the oldest ones to ARCHIVE rather
    // than dropping them. Budget overflow can also roll the sole remaining
    // decision, which is safer than truncating an unrelated Current task.
    if (!overBudget && s.decisions.length <= 12) break
    let bullet: string | undefined
    let tag: Tag = "decision"
    if (s.decisions.length > 0 && (overBudget || s.decisions.length > 12)) {
      bullet = s.decisions.pop() // newest-first list -> last is oldest
      tag = "decision"
    } else if (overBudget && s.threads.length > 0) {
      bullet = s.threads.pop()
      tag = "task"
    }
    if (!bullet) break
    const topic = bullet.replace(/^\[D-\d+\]\s*/, "").slice(0, 70)
    const entry: ArchiveEntry = {
      anchor: nextAnchor(digest),
      tag,
      date: now(),
      topic: `rolled from HOT: ${topic}`,
      context: "Rolled down from the HOT section at compaction (budget cap reached).",
      outcome: bullet,
      files: [],
      detail: bullet,
    }
    digest.archive.push(entry)
    digest.index.push({ anchor: entry.anchor, tag, keywords: keywordsFor(`${topic} ${bullet}`), topic: entry.topic })
    digest.hot = renderHot(s)
    moved++
  }
  // Safety valve: Current task and active files are not rollable, so a bloated
  // one would keep HOT over cap forever. Truncate the longest such line by the
  // excess rather than silently overflowing (preserves all entries).
  while (hotChars(digest) > capChars) {
    const s = parseHot(digest.hot)
    const over = hotChars(digest) - capChars
    let idx = -1
    let longest = 0
    s.activeFiles.forEach((f, i) => { if (f.length > longest) { longest = f.length; idx = i } })
    if (s.currentTask.length > longest) { idx = -1; longest = s.currentTask.length }
    if (idx >= 0 && s.activeFiles[idx].length > 10) {
      s.activeFiles[idx] = s.activeFiles[idx].slice(0, Math.max(10, s.activeFiles[idx].length - over))
    } else if (s.currentTask.length > 10) {
      const keep = Math.max(0, s.currentTask.length - over - 32)
      s.currentTask = `${s.currentTask.slice(0, keep)} […truncated by roll-down]`
    } else break
    digest.hot = renderHot(s)
  }
  return moved
}

// ---------------------------------------------------------------- mutation

export function appendEntry(digest: Digest, entry: Omit<ArchiveEntry, "anchor">): ArchiveEntry {
  const full: ArchiveEntry = { ...entry, anchor: nextAnchor(digest) }
  digest.archive.push(full)
  digest.index.push({
    anchor: full.anchor,
    tag: full.tag,
    keywords: keywordsFor(`${full.topic} ${full.detail}`),
    topic: full.topic,
  })
  return full
}

export interface DistillInput {
  task?: string
  currentTask?: string
  activeFiles?: { path: string; role: string }[]
  decisions?: { id?: string | null; text: string }[]
  threads?: string[]
  entries?: {
    tag?: string
    topic?: string
    context?: string
    outcome?: string
    files?: string[]
    detail?: string
  }[]
}

// Merge a distill result into the digest:
// - header task/updated refreshed by caller
// - decisions: keep existing D-### ids, update by id, append new ones
// - threads: replaced wholesale (they are ephemeral)
// - entries: appended with fresh anchors
// Then roll HOT down to budget.
export function applyDistill(digest: Digest, d: DistillInput): void {
  if (d.task !== undefined) digest.task = d.task

  const s = parseHot(digest.hot)
  if (d.currentTask !== undefined) s.currentTask = d.currentTask

  if (d.activeFiles) {
    // An empty list is a real replacement: it clears stale active files.
    s.activeFiles = d.activeFiles.map((f) => `${f.path} — ${f.role}`)
  }

  if (d.decisions?.length) {
    // Index existing decisions by D-id.
    const existing = new Map<string, number>()
    s.decisions.forEach((text, i) => {
      const m = text.match(/^\[?(D-\d+)\]?/)
      if (m) existing.set(m[1], i)
    })
    // A rolled-down decision is already durable in ARCHIVE. Do not add a second
    // HOT bullet with the same ID when the model repeats that archived decision.
    const archivedDecisionIDs = new Set<string>()
    for (const e of digest.archive) {
      if (e.tag !== "decision") continue
      for (const m of `${e.outcome}\n${e.detail}`.matchAll(/\[D-(\d+)\]/g)) {
        archivedDecisionIDs.add(`D-${m[1]}`)
      }
    }
    let nextID = nextDecisionID(digest)
    for (const dec of d.decisions) {
      const text = dec.text.trim().replace(/\r?\n/g, " ")
      if (!text) continue
      const id = dec.id?.match(/D-\d+/)?.[0]
      if (id) {
        const idNumber = Number(id.slice(2))
        if (idNumber >= nextID) nextID = idNumber + 1
      }
      if (id && existing.has(id)) {
        s.decisions[existing.get(id)!] = `[${id}] ${text}`
      } else if (id && archivedDecisionIDs.has(id)) {
        // Keep ARCHIVE append-only; the archived bullet already owns this ID.
        continue
      } else if (id) {
        s.decisions.push(`[${id}] ${text}`)
        existing.set(id, s.decisions.length - 1)
      } else {
        s.decisions.push(`[D-${String(nextID).padStart(3, "0")}] ${text}`)
        nextID++
      }
    }
    // rollDown archives the oldest decisions when the 12-item cap is exceeded;
    // never slice them away here.
  }

  if (d.threads) s.threads = d.threads.map((t) => t.trim()).filter(Boolean)

  digest.hot = renderHot(s)

  for (const e of d.entries ?? []) {
    const tag = (TAGS as readonly string[]).includes(e.tag ?? "") ? (e.tag as Tag) : "fact"
    appendEntry(digest, {
      tag,
      date: now(),
      topic: (e.topic ?? "").trim() || "(untitled)",
      context: (e.context ?? "").trim(),
      outcome: (e.outcome ?? "").trim(),
      files: (e.files ?? []).map((f) => f.trim()).filter(Boolean),
      detail: (e.detail ?? "").trim(),
    })
  }

  rollDown(digest, digest.budget.tokens)
}

// ---------------------------------------------------------------- lookup

export interface LookupOptions {
  query?: string
  section?: "hot" | "index" | "archive"
  anchor?: string
  capChars?: number
}

export function lookupDigest(digest: Digest, opts: LookupOptions): string {
  const cap = opts.capChars ?? 8_000

  if (opts.section === "hot") return truncate(digest.hot, cap)
  if (opts.section === "index") {
    const rows = ["| Anchor | Type | Keywords | Topic |", "|--------|------|----------|-------|"]
    for (const r of digest.index) rows.push(`| ${r.anchor} | ${r.tag} | ${r.keywords} | ${r.topic} |`)
    return truncate(rows.join("\n"), cap)
  }
  if (opts.anchor) {
    const entry = digest.archive.find((e) => e.anchor.toLowerCase() === opts.anchor!.toLowerCase())
    if (!entry) return `No ARCHIVE entry ${opts.anchor}. Known anchors: ${digest.archive.map((e) => e.anchor).join(", ") || "(none)"}`
    return truncate(renderEntry(entry), cap)
  }

  const query = (opts.query ?? "").trim()
  if (!query) return `No query. Sections: HOT (${digest.hot.length} chars), INDEX (${digest.index.length} rows), ARCHIVE (${digest.archive.length} entries). Use query/anchor/section.`

  // Score INDEX rows.
  const terms = query.toLowerCase().split(/[^a-z0-9_./-]+/).filter((w) => w.length >= 2)
  const scored: { row: IndexRow; score: number }[] = []
  for (const row of digest.index) {
    const hay = `${row.anchor} ${row.tag} ${row.keywords} ${row.topic}`.toLowerCase()
    let score = 0
    for (const t of terms) if (hay.includes(t)) score++
    if (score > 0) scored.push({ row, score })
  }
  scored.sort((a, b) => b.score - a.score)

  let out: string
  const hits = scored.slice(0, 10)
  if (hits.length > 0) {
    const parts = [`memory_lookup: ${hits.length} INDEX match(es) for "${query}"`]
    for (const { row } of hits) {
      const entry = digest.archive.find((e) => e.anchor === row.anchor)
      parts.push(entry ? renderEntry(entry) : `### ${row.anchor} [${row.tag}] — ${row.topic} (entry missing)`)
    }
    out = parts.join("\n\n")
  } else {
    // Fallback: full-text scan of ARCHIVE entries.
    const matched = digest.archive.filter((e) => {
      const hay = `${e.anchor} ${e.tag} ${e.topic} ${e.context} ${e.outcome} ${e.detail} ${e.files.join(" ")}`.toLowerCase()
      return terms.some((t) => hay.includes(t))
    })
    if (matched.length === 0) {
      return `No matches for "${query}" in INDEX or ARCHIVE (${digest.archive.length} entries). Try the INDEX section or different keywords.`
    }
    const parts = [`memory_lookup: ${Math.min(matched.length, 10)} full-text match(es) for "${query}"`]
    for (const e of matched.slice(0, 10)) parts.push(renderEntry(e))
    out = parts.join("\n\n")
  }
  return truncate(out, cap)
}

function truncate(text: string, cap: number): string {
  if (text.length <= cap) return text
  return `${text.slice(0, cap)}\n\n[... truncated at ~${cap} chars — narrow the query or fetch a specific anchor]`
}

// ---------------------------------------------------------------- file IO

export async function readDigest(p: string): Promise<Digest | undefined> {
  const text = await fs.readFile(p, "utf8").catch(() => undefined)
  if (text === undefined) return undefined
  const sessionID = text.match(/^#\s+Session Memory:\s*(\S+)/m)?.[1] ?? path.basename(path.dirname(p))
  return parseDigest(text, sessionID)
}

export async function writeDigest(p: string, digest: Digest): Promise<void> {
  const dir = path.dirname(p)
  await fs.mkdir(dir, { recursive: true })
  // Rename within the same directory so readers never see a partially written
  // digest. The UUID avoids temp-name collisions between concurrent writers.
  const tmp = path.join(dir, `.${path.basename(p)}.${randomUUID()}.tmp`)
  try {
    await fs.writeFile(tmp, renderDigest(digest), "utf8")
    await fs.rename(tmp, p)
  } catch (err) {
    await fs.rm(tmp, { force: true }).catch(() => undefined)
    throw err
  }
}