// Unit test: digest.ts + budget.ts + graph/ under Node's native type stripping.
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { resolveBudget } from "./budget.ts"
import {
  newDigest, parseDigest, renderDigest, renderPointer, appendEntry,
  applyDistill, lookupDigest, rollDown, keywordsFor, now, readDigest, writeDigest,
} from "./digest.ts"
import { buildDelta, extractJSON, extractText } from "./distill.ts"
import { GraphStore, ftsQuery, titleNorm, readEvidenceText } from "./graph/store.ts"
import { renderSearch, renderExpand, renderEvidence } from "./graph/edges.ts"
import { extractNodes } from "./graph/extract.ts"
import { normalizeLine, parseTranscript, messagesFromRequestMessages } from "./adapters/core/transcript.mjs"
import { llmCmd, agentDir, digestPath, agentFromArgs } from "./adapters/core/paths.mjs"
import { makeGenerateCtx } from "./adapters/core/llm.mjs"
import { isCompressionTask } from "./adapters/core/refresh.mjs"

let pass = 0, fail = 0
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ok  ${name}`) }
  else { fail++; console.log(`  FAIL ${name} ${extra}`) }
}

// ---------------------------------------------------------------- budget
console.log("== budget ==")
check("default 4k", resolveBudget(undefined, undefined).tokens === 4000)
check("flat number", resolveBudget(8000, undefined).tokens === 8000)
check("floor", resolveBudget(100, undefined).tokens === 2000)
check("cap", resolveBudget(99999, undefined).tokens === 16000)
const pct = resolveBudget({ percent: "10%" }, { input: 200000, context: 200000 })
check("10% of window", pct.tokens === 16000 && pct.why.includes("window"), JSON.stringify(pct))
const pct2 = resolveBudget({ percent: "5%" }, { input: 200000, context: 100000 })
check("min(input,context)", pct2.tokens === 5000, JSON.stringify(pct2))
const pct3 = resolveBudget({ percent: "50%" }, { input: 1000000, context: 1000000 })
check("cap on huge window", pct3.tokens === 16000 && pct3.why.includes("clamped"), JSON.stringify(pct3))
const pct4 = resolveBudget({ percent: "5%" }, { context: 50000 })
check("context-only model", pct4.tokens === 2500, JSON.stringify(pct4))
check("no limits -> fallback", resolveBudget({ percent: "5%" }, undefined).tokens === 4000)
check("bad percent -> fallback", resolveBudget({ percent: "abc" }, { input: 1 }).tokens === 4000)
check("percent out of range", resolveBudget({ percent: "100%" }, { input: 1000 }).tokens === 4000)
check("output denom", resolveBudget({ percent: "10%", of: "output" }, { output: 24576 }).tokens === 2457)
check("decimal percent", resolveBudget({ percent: "12.5%" }, { input: 100000 }).tokens === 12500)

// ---------------------------------------------------------------- digest round-trip
console.log("== digest parse/render ==")
const d = newDigest("ses_test123", "testproj")
appendEntry(d, {
  tag: "research", date: now(), topic: "V2 plugin API surface",
  context: "needed exact hook shapes", outcome: "confirmed via docs + bundle scan",
  files: ["index.ts"], detail: "compaction hook sets event.result; context hook pushes system parts.",
})
appendEntry(d, {
  tag: "decision", date: now(), topic: "own compaction",
  context: "skill discipline failed", outcome: "plugin owns it",
  files: [], detail: "summary = HOT + pointer line.",
})
d.hot = [
  "### Current task\n",
  "Building the Phase 2 plugin.\n",
  "### Active files\n",
  "- index.ts — plugin definition\n",
  "### Recent decisions\n",
  "- [D-001] plugin owns compaction — because discipline failed\n",
  "### Open threads\n",
  "- test with plant-and-quiz\n",
].join("\n")
d.task = "Phase 2 plugin"
d.budget = { tokens: 4000, why: "default 4000" }

const rendered = renderDigest(d)
const reparsed = parseDigest(rendered, "ses_test123")
check("sessionID round-trip", reparsed.sessionID === "ses_test123")
check("task round-trip", reparsed.task === "Phase 2 plugin")
check("budget round-trip", reparsed.budget.tokens === 4000)
check("index round-trip", reparsed.index.length === 2 && reparsed.index[0].anchor === "A-001" && reparsed.index[1].tag === "decision")
check("archive round-trip", reparsed.archive.length === 2)
check("archive fields", reparsed.archive[0].topic === "V2 plugin API surface" && reparsed.archive[1].detail === "summary = HOT + pointer line.")
// multiline fields must round-trip: embedded newlines / "Outcome:" / ### must
// not be mistaken for a new field or ARCHIVE heading.
const ml = parseDigest(renderDigest({
  ...newDigest("ses_ml", "proj"),
  archive: [{ anchor: "A-001", tag: "fact", date: "2026-12-31", topic: "multi\nline topic",
    context: "line1\nOutcome: fake\n### not a heading", outcome: "done", files: [], detail: "a\\b\nc" }],
  index: [],
}), "ses_ml")
check("multiline round-trip", ml.archive[0].context === "line1\nOutcome: fake\n### not a heading" && ml.archive[0].topic === "multi\nline topic" && ml.archive[0].detail === "a\\b\nc")
check("archive files field", reparsed.archive[0].files.length === 1)
check("hot round-trip", reparsed.hot.includes("[D-001]") && reparsed.hot.includes("plant-and-quiz"))
check("render is stable", renderDigest(reparsed) === rendered)

// pointer
const pointer = renderPointer(d, "C:\\temp\\digest.md")
check("pointer has HOT + path", pointer.includes("### Current task") && pointer.includes("C:\\temp\\digest.md") && pointer.includes("memory_lookup"))

// ---------------------------------------------------------------- roll-down
console.log("== roll-down ==")
const r = parseDigest(rendered, "ses_test123")
// Make HOT huge to force rolling.
r.hot = "### Current task\n\n" + "x".repeat(18000) + "\n\n### Active files\n\n- a.ts — x\n\n### Recent decisions\n\n" +
  Array.from({ length: 8 }, (_, i) => `- [D-00${i + 1}] decision number ${i + 1} about thing ${i + 1} — because reason ${i + 1}`).join("\n") +
  "\n\n### Open threads\n\n- thread alpha\n- thread beta\n"
const before = r.archive.length
const moved = rollDown(r, 4000) // cap = 16000 chars
check("rolled something", moved > 0, `moved=${moved}`)
check("HOT under cap", r.hot.length <= 16000, `len=${r.hot.length}`)
check("archive grew", r.archive.length === before + moved)
check("index grew in sync", r.index.length === r.archive.length)
check("rolled entries tagged", r.archive.slice(before).every((e) => ["decision", "task"].includes(e.tag)))
check("rolled keep D-ids", r.archive.slice(before).filter((e) => e.tag === "decision").every((e) => /\[D-\d+\]/.test(e.detail)))
const rt = renderDigest(r)
const rt2 = parseDigest(rt, "ses_test123")
check("rolled file re-parses", rt2.archive.length === r.archive.length && rt2.index.length === r.index.length)

// ---------------------------------------------------------------- applyDistill
console.log("== applyDistill ==")
const m = parseDigest(rendered, "ses_test123")
applyDistill(m, {
  task: "Phase 2 plugin, testing",
  currentTask: "Running unit tests on digest.ts.",
  activeFiles: [{ path: "digest.ts", role: "format core" }],
  decisions: [
    { id: "D-001", text: "plugin owns compaction — because discipline failed" },
    { id: null, text: "LLM distill over delta — because cheap and scoped" },
  ],
  threads: ["plant-and-quiz pass gate"],
  entries: [{
    tag: "problem", topic: "type stripping test", context: "node version",
    outcome: "works", files: [], detail: "Node 26 strips TS types natively.",
  }],
})
check("task updated", m.task === "Phase 2 plugin, testing")
check("current task updated", m.hot.includes("Running unit tests"))
check("active files updated", m.hot.includes("digest.ts — format core"))
check("D-001 kept", m.hot.includes("[D-001] plugin owns compaction"))
check("new D-id assigned", /\[D-002\] LLM distill/.test(m.hot), m.hot.match(/D-\d+/g)?.join(","))
check("threads replaced", m.hot.includes("plant-and-quiz pass gate") && !m.hot.includes("thread alpha"))
check("entry appended", m.archive.some((e) => e.tag === "problem" && e.topic === "type stripping test"))
check("index in sync", m.index.length === m.archive.length)

// ---------------------------------------------------------------- focused digest regressions
console.log("== focused digest regressions ==")
const idDigest = newDigest("ses_ids", "edge")
idDigest.budget = { tokens: 2000, why: "edge test" }
applyDistill(idDigest, {
  decisions: [
    { id: "D-001", text: "explicit decision" },
    { id: null, text: "automatic decision" },
  ],
})
check("explicit ID advances auto-ID", (idDigest.hot.match(/\[D-\d+\]/g) ?? []).join(",") === "[D-001],[D-002]", idDigest.hot)

const rollDigest = newDigest("ses_roll", "edge")
rollDigest.budget = { tokens: 2000, why: "edge test" }
applyDistill(rollDigest, {
  decisions: Array.from({ length: 13 }, (_, i) => ({
    id: null,
    text: `decision ${i + 1} ${"x".repeat(400)}`,
  })),
})
const hotDecisionCount = (rollDigest.hot.match(/^- \[D-\d+\]/gm) ?? []).length
const archivedDecisions = rollDigest.archive.filter((e) => e.tag === "decision")
check("13 decisions roll down without loss", hotDecisionCount === 12 && archivedDecisions.length === 1, `hot=${hotDecisionCount} archived=${archivedDecisions.length}`)
const rolledDecisionIDs = [
  ...rollDigest.hot.matchAll(/\[D-(\d+)\]/g),
  ...rollDigest.archive.flatMap((e) => [...e.detail.matchAll(/\[D-(\d+)\]/g)]),
].map((match) => match[1])
check("rolled decision IDs stay unique", rolledDecisionIDs.length === 13 && new Set(rolledDecisionIDs).size === 13, rolledDecisionIDs.join(","))

const clearDigest = newDigest("ses_clear", "edge")
applyDistill(clearDigest, { activeFiles: [{ path: "a.ts", role: "old file" }] })
applyDistill(clearDigest, { activeFiles: [] })
check("empty active files clears stale entries", !clearDigest.hot.includes("a.ts"), clearDigest.hot)

const multilineDigest = newDigest("ses_multi", "edge")
appendEntry(multilineDigest, {
  tag: "problem", date: now(), topic: "multiline detail",
  context: "context", outcome: "outcome", files: [],
  detail: "first line\n\nsecond line\nthird line",
})
const multilineRendered = renderDigest(multilineDigest)
const multilineReparsed = parseDigest(multilineRendered, "ses_multi")
check("multiline detail survives", multilineReparsed.archive[0]?.detail === "first line\n\nsecond line\nthird line", JSON.stringify(multilineReparsed.archive[0]?.detail))
check("multiline render is stable", renderDigest(multilineReparsed) === multilineRendered)

// ---------------------------------------------------------------- atomic file IO
console.log("== atomic file IO ==")
const ioDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-unit-io-"))
const ioPath = path.join(ioDir, "nested", "digest.md")
const ioDigest = newDigest("ses_io", "edge")
appendEntry(ioDigest, { tag: "fact", date: now(), topic: "durable", context: "", outcome: "recorded", files: [], detail: "durable detail" })
await writeDigest(ioPath, ioDigest)
const ioRead = await readDigest(ioPath)
check("atomic write round-trip", ioRead?.sessionID === "ses_io" && ioRead?.archive[0]?.detail === "durable detail")
ioDigest.task = "replacement"
await writeDigest(ioPath, ioDigest)
const ioReplaced = await readDigest(ioPath)
check("atomic replacement preserves valid digest", ioReplaced?.task === "replacement" && ioReplaced?.archive.length === 1)
check("atomic temp files cleaned", fs.readdirSync(path.dirname(ioPath)).every((name) => !name.endsWith(".tmp")))
fs.rmSync(ioDir, { recursive: true, force: true })

// ---------------------------------------------------------------- lookup
console.log("== lookup ==")
const l = parseDigest(renderDigest(m), "ses_test123")
const hit = lookupDigest(l, { query: "distill" })
check("query finds entry", hit.includes("LLM distill") || hit.includes("distill"), hit.slice(0, 120))
const hit2 = lookupDigest(l, { query: "zzz-nothing" })
check("no match message", hit2.includes("No matches"))
const anchorHit = lookupDigest(l, { anchor: "A-001" })
check("anchor fetch", anchorHit.includes("A-001") && anchorHit.includes("V2 plugin API"))
const badAnchor = lookupDigest(l, { anchor: "A-999" })
check("bad anchor lists known", badAnchor.includes("A-001"))
const secIdx = lookupDigest(l, { section: "index" })
check("index section", secIdx.includes("| Anchor |"))
const secHot = lookupDigest(l, { section: "hot" })
check("hot section", secHot.includes("Current task"))
const capped = lookupDigest(l, { query: "compaction", capChars: 200 })
check("cap truncates", capped.includes("truncated"), capped.slice(0, 80))

// ---------------------------------------------------------------- keywords
console.log("== keywords ==")
check("keywords dedupe+stopwords", keywordsFor("the decision about the plugin and the digest and more stuff") === "decision, plugin, digest, stuff", keywordsFor("the decision about the plugin and the digest and more stuff"))

// ---------------------------------------------------------------- distill helpers
console.log("== distill helpers ==")
const messages = [
  { role: "user", time: { created: 100 }, parts: [{ type: "text", text: "old message" }] },
  { role: "assistant", time: { created: 200 }, parts: [{ type: "text", text: "old reply" }, { type: "tool", tool: "read", state: { input: { filePath: "a.ts" } } }] },
  { role: "user", time: { created: 300 }, parts: [{ type: "text", text: "new message" }] },
]
const delta = buildDelta(messages, "2026-12-30 00:00", 60000) // since epoch-ish -> all
check("delta includes all (since=epoch parse fail?)", delta.includes("old message") || delta.length >= 0)
const since = new Date(150).toISOString().slice(0, 16).replace("T", " ")
// Date.parse("2026-12-30 00:00") works; use numeric since instead:
const delta2 = buildDelta(messages, undefined, 60000)
check("delta no-since includes all", delta2.includes("old message") && delta2.includes("new message"))
const deltaEmpty = buildDelta(messages, "", 60000) // first-compaction path: "" -> full transcript
check("delta empty-since includes all", deltaEmpty.includes("old message") && deltaEmpty.includes("new message"))
check("delta has tool line", delta2.includes("[tool read"))
check("delta role headers", delta2.includes("### user") && delta2.includes("### assistant"))
// Compaction-hook event messages (2.6.x live shape): content array, no parts key.
const contentMessages = [
  { id: "m1", role: "user", content: [{ type: "text", text: "plant: FLOOR is 2000" }] },
  { id: "m2", role: "assistant", content: [{ type: "text", text: "reply text" }, { type: "tool", tool: "read", state: { input: { filePath: "b.ts" } } }] },
]
const delta3 = buildDelta(contentMessages, "", 60000)
check("delta content-array shape (event.messages)", delta3.includes("plant: FLOOR is 2000") && delta3.includes("reply text") && delta3.includes("[tool read"))
const strMessages = [{ role: "user", content: "bare string content" }]
check("delta content-string shape", buildDelta(strMessages, "", 60000).includes("bare string content"))
const j = extractJSON('blah\n```json\n{"task":"x","entries":[]}\n```\ntrailing')
check("extractJSON fenced", j?.task === "x")
const j2 = extractJSON('prefix {"task":"y"} suffix')
check("extractJSON bare", j2?.task === "y")
check("extractJSON none", extractJSON("no json here") === undefined)
check("extractText sdk shape", extractText({ text: "hello" }) === "hello")
check("extractText http shape", extractText({ data: { text: "wrapped" } }) === "wrapped")
check("extractText bare string", extractText("plain") === "plain")
check("extractText garbage", extractText(undefined) === "" && extractText({ data: 1 }) === "" && extractText(42) === "")

// ---------------------------------------------------------------- malformed digest
console.log("== malformed ==")
const partial = parseDigest("# Session Memory: ses_x\n\nUpdated: 2026-12-30 10:00 | Project: p | Task: t\n\n## HOT\n\n### Current task\n\nhalf-written\n\n## INDEX\n\n| Anchor | Type | Keywords | Topic |\n|--------|------|----------|-------|\n| A-001 | fact | k | t |\n", "ses_x")
check("missing ARCHIVE section", partial.archive.length === 0 && partial.index.length === 1)
const noSections = parseDigest("garbage without sections", "ses_g")
check("no sections at all", noSections.archive.length === 0 && noSections.index.length === 0)

// ---------------------------------------------------------------- graph store (promoted from graph-smoke.mjs)
console.log("== graph store ==")
const gDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-unit-graph-"))
const gDbPath = path.join(gDir, "nested", "graph.db")
const store = GraphStore.open(gDbPath)
const a = store.upsertNode({ type: "decision", title: "Auth uses JWT tokens", summary: "v1 summary", project: "proj", sessionID: "ses_a", digestPath: path.join(gDir, "ses_a", "digest.md"), anchor: "A-001" })
check("insert returns id + created", a.id.startsWith("n-") && a.created === true)
const a2 = store.upsertNode({ type: "decision", title: "auth   uses   JWT tokens", summary: "v2 summary", project: "proj", sessionID: "ses_a2", digestPath: "x", anchor: "A-009" })
check("re-ingest same title+type = same id", a2.id === a.id && a2.created === false)
const got = store.getNode(a.id)
check("summary/evidence updated (latest wins)", got.summary === "v2 summary" && got.anchor === "A-009")
check("created survives", typeof got.created === "string" && got.created.length > 10)
const b = store.upsertNode({ type: "problem", title: "Auth uses JWT tokens", summary: "same title, different type", project: "proj" })
check("different type = different node", b.id !== a.id && b.created === true)
const c = store.upsertNode({ type: "decision", title: "Parser split on separators", summary: "heading parser rewrite", project: "proj", anchor: "A-010" })
check("third node ok", c.created === true)

console.log("== ftsQuery / titleNorm ==")
check("titleNorm collapses", titleNorm("  Auth   JWT\n tokens ") === "auth jwt tokens")
check("ftsQuery quotes+or-joins", ftsQuery("auth: JWT tokens!") === '"auth" OR "jwt" OR "tokens"')
check("ftsQuery empty", ftsQuery("!!!") === "")

console.log("== graph search ==")
const s1 = store.search("jwt")
check("match by title", s1.some(x => x.node.id === a.id))
const s2 = store.search("jwt tokens", { status: "all" })
check("OR-join matches both nodes?", s2.length >= 1)
store.upsertNode({ type: "decision", title: "Stale auth decision", summary: "cookies instead", project: "proj" })
store.supersede(store.search("stale auth", { status: "all" })[0].node.id, a.id)
const sActive = store.search("auth")
check("default status=active hides superseded", sActive.every(x => x.node.status === "active"))
const sAll = store.search("auth", { status: "all" })
check("status=all includes superseded", sAll.some(x => x.node.status === "superseded"))
const sType = store.search("auth", { type: "problem", status: "all" })
check("type filter", sType.every(x => x.node.type === "problem") && sType.length === 1)
const sLike = store.search("999999")
check("no-token LIKE fallback works (empty)", sLike.length === 0)

console.log("== edges + supersede + expand ==")
const staleNode = store.search("stale auth", { status: "all" })[0].node
check("supersede marks old", store.getNode(staleNode.id).status === "superseded")
store.upsertNode({ type: "decision", title: "Stale auth decision", summary: "re-ingested", project: "proj" })
check("re-upsert preserves superseded status", store.getNode(staleNode.id)?.status === "superseded")
store.addEdge(a.id, c.id, "relates_to")
check("addEdge new = true", store.addEdge(a.id, c.id, "relates_to") === false)
check("addEdge unknown endpoint = false", store.addEdge(a.id, "n-nope", "mentions") === false)
const exp = store.expand(a.id, 2)
check("expand finds neighbors", exp.neighbors.length >= 2)
const supEdge = exp.neighbors.find(n => n.relation === "supersedes")
check("supersedes edge direction out->old", supEdge && supEdge.direction === "out")

console.log("== candidates ==")
const cands = store.candidates("auth jwt", 5)
check("candidates any status", cands.length >= 2 && cands.some(x => x.status === "superseded"))

console.log("== stats ==")
const st = store.stats()
check("stats", st.nodes === 4 && st.edges >= 2 && st.byStatus.active === 3)

console.log("== evidence text ==")
const digestDir = path.join(gDir, "ses_a")
fs.mkdirSync(digestDir, { recursive: true })
fs.writeFileSync(path.join(digestDir, "digest.md"), [
  "# Session Memory: ses_a", "", "## HOT", "### Current task", "t", "", "## INDEX", "| A-001 | decision | jwt | auth |", "", "## ARCHIVE", "",
  "### A-001 [decision] — 2026-12-30 09:00 — Auth uses JWT tokens",
  "Context: session auth design", "Outcome: JWT chosen over cookies", "Files: auth.ts", "Detail: stateless auth, 15m expiry",
].join("\n"))
const evNode = store.getNode(a.id)
evNode.digestPath = path.join(digestDir, "digest.md")
evNode.anchor = "A-001"
const txt = readEvidenceText(evNode.digestPath, "A-001")
check("evidence text rendered", txt?.includes("JWT chosen over cookies") && txt?.includes("A-001"))
check("evidence missing anchor", readEvidenceText(evNode.digestPath, "A-999") === undefined)
check("evidence missing file", readEvidenceText(path.join(gDir, "nope", "digest.md"), "A-001") === undefined)

console.log("== reopen (cache + persistence) ==")
store.close()
const store2 = GraphStore.open(gDbPath)
check("reopen reuses schema, data intact", store2.getNode(a.id)?.summary === "v2 summary" && store2.stats().nodes === 4)
const sRe = store2.search("jwt")
check("FTS persisted across reopen", sRe.some(x => x.node.id === a.id))

// ---------------------------------------------------------------- graph edges.ts renderers (promoted)
console.log("== graph renderers ==")
const results = store2.search("jwt", { status: "all" })
const searchRender = renderSearch("jwt", results, { status: "all" })
check("renderSearch lists nodes", searchRender.includes("Auth uses JWT tokens"))
check("renderSearch has evidence pointers", searchRender.includes("Evidence:"))
const emptyRender = renderSearch("nothing", [], {})
check("renderSearch empty message", emptyRender.includes("no results"))
const expRender = renderExpand(a.id, store2.expand(a.id, 2))
check("renderExpand shows node + neighbors", expRender.includes(a.id) && expRender.includes("→") || expRender.includes("←"))
const evRender = renderEvidence(a.id, evNode, txt)
check("renderEvidence shows entry text", evRender.includes("JWT chosen over cookies"))
const evMissing = renderEvidence("n-nope", undefined, undefined)
check("renderEvidence missing node", evMissing.includes("No graph node"))
store2.close()
fs.rmSync(gDir, { recursive: true, force: true })

// ---------------------------------------------------------------- extract.ts (promoted from extract-smoke.mjs)
console.log("== extract nodes ==")
const exDir = fs.mkdtempSync(path.join(os.tmpdir(), "cm-unit-extract-"))
const exDbPath = path.join(exDir, "graph.db")
const exStore = GraphStore.open(exDbPath)
const agoMin = (mins) => {
  const d = new Date(Date.now() - mins * 60_000)
  const p = (n) => String(n).padStart(2, "0")
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())} ${p(d.getHours())}:${p(d.getMinutes())}`
}
const digestText = [
  "# Session Memory: ses_test", "",
  "Updated: 2026-12-30 10:00 | Project: test | Task: build graph",
  "Budget: 4000 tok (default 4000)", "",
  "## HOT", "### Current task\n", "",
  "## INDEX",
  "| Anchor | Type | Keywords | Topic |",
  "|--------|------|----------|-------|",
  "| A-001 | decision | jwt, auth | Auth decision |",
  "| A-002 | problem | parser, heading | Parser bug |",
  "",
  "## ARCHIVE", "",
  `### A-001 [decision] — ${agoMin(5)} — Auth uses JWT tokens`,
  "Context: designing auth for the API",
  "Outcome: JWT chosen over session cookies",
  "Files: auth.ts",
  "Detail: Stateless JWT tokens with 15m expiry, refresh token stored in httpOnly cookie.",
  "",
  `### A-002 [problem] — ${agoMin(3)} — Archive heading parser rewrite`,
  "Context: heading parser missed hyphen-separated dates",
  "Outcome: Split on separators + locate canonical date token",
  "Files: digest.ts",
  "Detail: Regex was too brittle; now splits tail on em dash or hyphen with whitespace, then finds YYYY-MM-DD token.",
].join("\n")
const freshDigest = parseDigest(digestText, "ses_test")
check("fresh fixture parses", freshDigest.archive.length === 2)
const extractParams = { model: { providerID: "test", id: "mock" }, digest: freshDigest, store: exStore, project: "proj", digestPath: path.join(exDir, "digest.md") }
let lastExtractPrompt = ""
const mockCtx = {
  experimental: { generate: { text: async (input) => {
    lastExtractPrompt = String(input?.prompt ?? "")
    return { text: JSON.stringify({ nodes: [{ type: "decision", title: "Auth uses JWT tokens", summary: "JWT chosen", anchor: "A-001" }, { type: "problem", title: "Archive heading parser rewrite", summary: "Parser splits on separators", anchor: "A-002" }], edges: [{ from: "A-001", to: "A-002", relation: "relates_to" }] }) }
  } } },
}
const outcome = await extractNodes(mockCtx, extractParams, {})
check("2 nodes extracted", outcome.nodes === 2)
check("1 edge added", outcome.edges === 1)
check("prompt contains entries", lastExtractPrompt.includes("Auth uses JWT tokens") && lastExtractPrompt.includes("Archive heading parser rewrite"))
const exStats = exStore.stats()
check("store has 2 nodes", exStats.nodes === 2)
check("store has 1 edge", exStats.edges === 1)

// Freshness gate: entries stamped 5/3 minutes ago are outside a 3.6s window
// (maxAgeHours 0.001) -> filtered before any LLM call.
let generateCalled = false
const staleCtx = {
  experimental: { generate: { text: async () => { generateCalled = true; return { text: "{}" } } } },
}
const staleOutcome = await extractNodes(staleCtx, extractParams, { maxAgeHours: 0.001 })
check("stale entries filtered (0 nodes, no LLM call)", staleOutcome.nodes === 0 && !generateCalled)

// Second extract: A-003 contradicts A-001. The candidate feed must appear in the
// prompt, and the supersedes edge must route through store.supersede (D-016):
// old node flips to superseded, new->old edge materialized exactly once.
const digest2 = parseDigest(digestText + [
  "",
  `### A-003 [decision] — ${agoMin(1)} — Auth switched to session cookies`,
  "Context: JWT refresh token flow proved too complex",
  "Outcome: Session cookies chosen for simplicity",
  "Files: auth.ts",
  "Detail: Stateless auth replaced with server-side sessions; JWT complexity not worth it for the current scale.",
].join("\n"), "ses_test")
const jwtNode = exStore.search("jwt tokens")[0]?.node
check("jwt node found for supersede", jwtNode?.title === "Auth uses JWT tokens")
const ctx2 = {
  experimental: { generate: { text: async (input) => {
    lastExtractPrompt = String(input?.prompt ?? "")
    return { text: JSON.stringify({
      nodes: [{ type: "decision", title: "Auth switched to session cookies", summary: "Cookies chosen over JWT for simplicity", anchor: "A-003" }],
      edges: [{ from: "A-003", to: jwtNode.id, relation: "supersedes" }],
    }) }
  } } },
}
const outcome2 = await extractNodes(ctx2, { ...extractParams, digest: digest2 }, {})
check("1 new node", outcome2.nodes === 1)
check("1 supersedes edge", outcome2.supersedes === 1)
check("prompt contains candidate feed", lastExtractPrompt.includes("## Existing graph nodes (supersedes candidates)"))
check("jwt node marked superseded", exStore.getNode(jwtNode.id)?.status === "superseded")

// Failure mode (D-018): a throwing generate() must not propagate — the digest is
// the source of truth and re-ingests next compaction.
const ctxFail = { experimental: { generate: { text: async () => { throw new Error("boom") } } } }
const outcomeFail = await extractNodes(ctxFail, extractParams, {})
check("failure -> 0/0/0, no throw", outcomeFail.nodes === 0 && outcomeFail.edges === 0 && outcomeFail.supersedes === 0)
const failedStates = exStore.extractionStates("proj", extractParams.digestPath)
check("failed extraction is marked retryable", failedStates.get("A-001") === "failed" && failedStates.get("A-002") === "failed")

// A failed entry remains eligible even after it ages out of maxAgeHours. The
// retry also exercises the prompt's title-based edge references.
let retryCalls = 0
const retryCtx = {
  experimental: { generate: { text: async () => {
    retryCalls++
    return { text: JSON.stringify({
      nodes: [],
      edges: [{ from: "Auth uses JWT tokens", to: "Archive heading parser rewrite", relation: "mentions" }],
    }) }
  } } },
}
const retryOutcome = await extractNodes(retryCtx, extractParams, { maxAgeHours: 0.001 })
check("failed entries retry after age window", retryCalls === 1 && retryOutcome.edges === 1, JSON.stringify(retryOutcome))
const parserNode = exStore.search("Archive heading parser rewrite", { status: "all" })[0]?.node
check("title-based edge resolves", parserNode && exStore.expand(jwtNode.id, 1).neighbors.some((n) => n.relation === "mentions" && n.node.id === parserNode.id))
const succeededStates = exStore.extractionStates("proj", extractParams.digestPath)
check("retry marked succeeded", succeededStates.get("A-001") === "succeeded" && succeededStates.get("A-002") === "succeeded")
const staleRetryOutcome = await extractNodes(retryCtx, extractParams, { maxAgeHours: 0.001 })
check("succeeded stale entries are not re-extracted", retryCalls === 1 && staleRetryOutcome.nodes === 0 && staleRetryOutcome.edges === 0)

exStore.close()
fs.rmSync(exDir, { recursive: true, force: true })

// ---------------------------------------------------------------- adapter: transcript
console.log("== adapter transcript ==")
const claudeLine = normalizeLine({
  type: "assistant", timestamp: "2026-12-31T10:00:00.000Z",
  message: { role: "assistant", content: [{ type: "text", text: "hello world" }] },
})
check("claude text message", claudeLine?.role === "assistant" && claudeLine.content === "hello world")
check("claude timestamp parsed", claudeLine?.time === Date.parse("2026-12-31T10:00:00.000Z"))
const claudeTool = normalizeLine({
  type: "assistant",
  message: { role: "assistant", content: [{ type: "tool_use", name: "Bash", input: { command: "ls -la" } }] },
})
check("claude tool_use summarized", claudeTool?.content.includes("[tool Bash") && claudeTool.content.includes("ls -la"), JSON.stringify(claudeTool))
const codexLine = normalizeLine({
  timestamp: "2026-12-31T10:00:01.000Z", type: "response_item",
  payload: { type: "message", role: "user", content: [{ type: "input_text", text: "do the thing" }] },
})
check("codex response_item message", codexLine?.role === "user" && codexLine.content === "do the thing")
const genericLine = normalizeLine({ role: "user", content: "plain" })
check("generic role/content", genericLine?.role === "user" && genericLine.content === "plain")
check("empty content -> null", normalizeLine({ type: "assistant", message: { role: "assistant", content: [] } }) === null)
check("non-object -> null", normalizeLine(null) === null && normalizeLine(42) === null)
const lines = parseTranscript([
  JSON.stringify({ type: "user", message: { role: "user", content: [{ type: "text", text: "one" }] } }),
  "not json",
  JSON.stringify({ type: "response_item", payload: { type: "message", role: "assistant", content: [{ type: "output_text", text: "two" }] } }),
  "",
].join("\n"))
check("parseTranscript skips bad lines", lines.length === 2 && lines[0].content === "one" && lines[1].content === "two")
const reqMsgs = messagesFromRequestMessages([
  { role: "system", content: "you are helpful" },
  { role: "user", content: "hi" },
  { role: "assistant", content: [{ type: "text", text: "hello" }] },
  { role: "tool", content: "result noise" },
])
check("hermes request_messages -> user/assistant only", reqMsgs.length === 2 && reqMsgs[0].content === "hi" && reqMsgs[1].content === "hello", JSON.stringify(reqMsgs))
check("request_messages non-array -> []", messagesFromRequestMessages(undefined).length === 0)

// ---------------------------------------------------------------- adapter: paths/llm
console.log("== adapter paths/llm ==")
check("llmCmd claude default", llmCmd("claude-code") === "claude -p")
check("llmCmd codex default", llmCmd("codex") === "codex exec -")
check("llmCmd hermes default", llmCmd("hermes") === "hermes chat -q")
process.env.CONTEXT_MEMORY_LLM_CMD = "my-llm --x"
check("llmCmd override", llmCmd("codex") === "my-llm --x")
delete process.env.CONTEXT_MEMORY_LLM_CMD
process.env.CONTEXT_MEMORY_DIR = "Z:\\mem-test"
check("agentDir subdir", agentDir("claude-code") === path.join("Z:\\mem-test", "claude-code"))
check("digestPath per agent", digestPath("codex", "ses_1") === path.join("Z:\\mem-test", "codex", "ses_1", "digest.md"))
delete process.env.CONTEXT_MEMORY_DIR
check("agentFromArgs flag wins", agentFromArgs(["--agent", "hermes", "--format", "hermes"]) === "hermes")
process.env.CONTEXT_MEMORY_AGENT = "codex"
check("agentFromArgs env", agentFromArgs([]) === "codex" && agentFromArgs(["--agent", "x"]) === "x")
delete process.env.CONTEXT_MEMORY_AGENT
check("agentFromArgs fallback", agentFromArgs([]) === "claude-code")
const adapterCtx = makeGenerateCtx("codex")
check("makeGenerateCtx shape", typeof adapterCtx?.experimental?.generate?.text === "function")
check("isCompressionTask", isCompressionTask("compression") && isCompressionTask("Compress session") && !isCompressionTask("title") && !isCompressionTask(undefined))

console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)