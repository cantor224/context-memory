// Integration test: full plugin wiring under a fake ctx.
// - creates a temporary @opencode/plugin stub (node_modules), imports index.ts,
//   then removes the stub — the real package is bundle-resolved at runtime and a
//   stray stub in the project could shadow it for the plugin loader.
// - fake ctx: session.hook / tool.transform / model.list / experimental.generate.text
// - drives: setup -> context hook -> compaction hook (with distill) -> memory_lookup
// Run: node test-integration.mjs
import fs from "node:fs/promises"
import os from "node:os"
import path from "node:path"

let pass = 0, fail = 0
function check(name, cond, extra = "") {
  if (cond) { pass++; console.log(`  ok  ${name}`) }
  else { fail++; console.log(`  FAIL ${name} ${extra}`) }
}

// ---------------------------------------------------------------- stub management
const PROJECT_ROOT = path.resolve(import.meta.dirname, "../../..")
const NM_DIR = path.join(PROJECT_ROOT, "node_modules")
const STUB_DIR = path.join(NM_DIR, "@opencode", "plugin")
const STUB_EXISTED = await fs.stat(STUB_DIR).then(() => true, () => false)
const NM_EXISTED = await fs.stat(NM_DIR).then(() => true, () => false)
if (!STUB_EXISTED) {
  await fs.mkdir(STUB_DIR, { recursive: true })
  await fs.writeFile(
    path.join(STUB_DIR, "package.json"),
    JSON.stringify({ name: "@opencode/plugin", version: "0.0.0-stub", type: "module", main: "index.mjs" }),
  )
  await fs.writeFile(
    path.join(STUB_DIR, "index.mjs"),
    "export const Plugin = { define(def) { return def } }\nexport default { Plugin }\n",
  )
}

const plugin = (await import("./index.ts")).default

// ---------------------------------------------------------------- fake ctx
const testDir = await fs.mkdtemp(path.join(os.tmpdir(), "cm-test-"))
const hooks = {}
const tools = new Map()
let generateCalls = 0
let lastPrompt = ""
const lastPrompts = []
let extractResponse = {
  nodes: [
    { type: "research", title: "compaction hook result contract", summary: "event.result = { summary } becomes the compaction part directly", anchor: "A-001" },
    { type: "fact", title: "zorglblan flimplin discovery", summary: "42 blorps per minute when the gizmon ratchet is set to thrang", anchor: "A-002" },
  ],
  edges: [
    { from: "A-001", to: "A-002", relation: "relates_to" },
  ],
}
let distillResponse = {
  task: "Wire up the plugin",
  currentTask: "Integration-testing the context-memory plugin end to end.",
  activeFiles: [{ path: ".opencode/plugins/context-memory/index.ts", role: "plugin definition" }],
  decisions: [{ id: null, text: "stub-based harness — because the real SDK is bundle-resolved" }],
  threads: ["plant-and-quiz in a live session"],
  entries: [
    {
      tag: "research",
      topic: "compaction hook result contract",
      context: "needed to know whether event.result skips the model call",
      outcome: "confirmed: result = { summary } becomes the compaction part directly",
      files: ["opencode-cli.exe"],
      detail: "Bundle consumer checks event.result and builds { text: summary } without a model call. Set it to own compaction.",
    },
    {
      tag: "fact",
      topic: "zorglblan flimplin discovery",
      context: "planted fact for the plant-and-quiz pass gate",
      outcome: "recorded",
      files: [],
      detail: "The zorglblan flimplin of sector 7 emits 42 blorps per minute when the gizmon ratchet is set to thrang.",
    },
  ],
}

const ctx = {
  options: { dir: testDir, reserved: { percent: "2%" }, graphDir: path.join(testDir, "graph") },
  location: { directory: "E:\\_Projects\\demo", project: { canonical: "E:\\_Projects\\demo" } },
  model: {
    list: async () => [
      { providerID: "strata", id: "qwen4-35b-a3b-compact", limit: { input: 200000, context: 200000, output: 8192 } },
    ],
  },
  session: {
    hook: async (name, fn) => { hooks[name] = fn },
  },
  tool: {
    transform: async (cb) => {
      const editor = { add: (t) => tools.set(t.name, t) }
      cb(editor)
    },
  },
  experimental: {
    generate: {
      text: async (input) => {
        generateCalls++
        lastPrompt = String(input?.prompt ?? "")
        lastPrompts.push(lastPrompt)
        // Extraction prompt vs distill prompt: the extraction prompt asks for
        // {"nodes":[...],"edges":[...]}; the distill prompt asks for the digest
        // update shape. Detect by content and return the right JSON.
        if (lastPrompt.includes("You extract durable knowledge")) {
          return { text: "```json\n" + JSON.stringify(extractResponse) + "\n```" }
        }
        return { text: "```json\n" + JSON.stringify(distillResponse) + "\n```" }
      },
    },
  },
}

const model = { providerID: "strata", id: "qwen4-35b-a3b-compact" }
const messages = [
  { role: "user", time: { created: Date.now() - 60000 }, parts: [{ type: "text", text: "Build the plugin." }] },
  { role: "assistant", time: { created: Date.now() - 30000 }, parts: [
    { type: "text", text: "Writing it now." },
    { type: "tool", tool: "write", state: { input: { filePath: "index.ts" } } },
  ] },
]

// ---------------------------------------------------------------- setup
console.log("== setup ==")
await plugin.setup(ctx)
check("compaction hook registered", typeof hooks.compaction === "function")
check("context hook registered", typeof hooks.context === "function")
check("memory_lookup tool registered", tools.has("memory_lookup"))
check("context_graph_search tool registered", tools.has("context_graph_search"))
check("context_graph_expand tool registered", tools.has("context_graph_expand"))
check("context_graph_evidence tool registered", tools.has("context_graph_evidence"))

// ---------------------------------------------------------------- context hook (no digest yet)
console.log("== context hook (fresh) ==")
const sys1 = []
await hooks.context({ sessionID: "ses_fake01", model, messages, system: sys1 })
const ptr1 = sys1.find((p) => p.text?.includes("Session memory"))
check("pointer block pushed", !!ptr1)
check("pointer has digest path", ptr1?.text.includes(path.join(testDir, "ses_fake01", "digest.md")))
check("pointer mentions memory_lookup", ptr1?.text.includes("memory_lookup"))
check("no digest note", ptr1?.text.includes("No digest yet"))
check("no digest file written yet", !(await fs.stat(path.join(testDir, "ses_fake01", "digest.md")).then(() => true, () => false)))

// ---------------------------------------------------------------- compaction hook
console.log("== compaction hook ==")
const event = { sessionID: "ses_fake01", model, messages, result: undefined }
await hooks.compaction(event)
check("distill was called", generateCalls === 2, `calls=${generateCalls}`) // distill + extract (Phase 3)
// Regression: first compaction must distill the FULL transcript (newDigest stamps
// updated=now; a naive delta filter would drop every message -> empty ARCHIVE).
check("first compaction delta = full transcript", lastPrompts[0].includes("Build the plugin.") && lastPrompts[0].includes("Writing it now."))
check("first compaction not the empty-delta fallback", !lastPrompts[0].includes("nothing new"))
check("event.result set", !!event.result && typeof event.result.summary === "string")
const summary = event.result?.summary ?? ""
check("summary has HOT", summary.includes("### Current task") && summary.includes("Integration-testing"))
check("summary has pointer line", summary.includes("Full session archive:") && summary.includes("memory_lookup"))
check("summary has D-001 decision", summary.includes("[D-001]"))
check("summary has planted fact?", summary.includes("zorglblan") === false) // ARCHIVE must NOT leak into summary

const digestFile = path.join(testDir, "ses_fake01", "digest.md")
const raw = await fs.readFile(digestFile, "utf8")
check("digest file written", raw.includes("# Session Memory: ses_fake01"))
check("digest has budget 2% of window", raw.includes("Budget: 4000 tok") && raw.includes("window"), raw.match(/^Budget:.*$/m)?.[0])
check("digest archive has 2 entries", (raw.match(/^### A-\d+/gm) ?? []).length === 2)
check("digest index in sync", (raw.match(/^\| A-\d+/gm) ?? []).length === 2)

// ---------------------------------------------------------------- context hook (digest now exists)
console.log("== context hook (with digest) ==")
const sys2 = []
await hooks.context({ sessionID: "ses_fake01", model, messages, system: sys2 })
const ptr2 = sys2.find((p) => p.text?.includes("Session memory"))
check("pointer shows digest stats", ptr2?.text.includes("ARCHIVE: 2 entries"))
check("no 'no digest' line", !ptr2?.text.includes("No digest yet"))

// ---------------------------------------------------------------- memory_lookup
console.log("== memory_lookup ==")
const tool = tools.get("memory_lookup")
const r1 = await tool.execute({ query: "zorglblan flimplin" }, { sessionID: "ses_fake01" })
check("finds planted fact", r1.content.includes("42 blorps"), String(r1.content).slice(0, 120))
const r2 = await tool.execute({ anchor: "A-001" }, { sessionID: "ses_fake01" })
check("anchor fetch works", r2.content.includes("compaction hook result contract"))
const r3 = await tool.execute({}, { sessionID: "ses_fake01" })
check("no query guidance", r3.content.includes("Sections:"))
const r4 = await tool.execute({ query: "whatever" }, { sessionID: "ses_missing" })
check("missing session handled", r4.content.includes("No digest yet"))

// ---------------------------------------------------------------- graph tools
console.log("== graph tools ==")
const gSearch = tools.get("context_graph_search")
const gExpand = tools.get("context_graph_expand")
const gEvidence = tools.get("context_graph_evidence")
const gs1 = await gSearch.execute({ query: "zorglblan flimplin" }, { sessionID: "ses_fake01" })
check("graph search finds planted fact", gs1.content.includes("zorglblan flimplin"), String(gs1.content).slice(0, 200))
check("search result has node id", /\[n-[a-f0-9-]+\]/.test(gs1.content))
check("search result has evidence pointer", gs1.content.includes("Evidence:"))
// Extract the node id for the follow-up calls.
const nodeIdMatch = gs1.content.match(/\[(n-[a-f0-9-]+)\]/)
const plantedNodeId = nodeIdMatch?.[1]
check("node id extracted", !!plantedNodeId, String(plantedNodeId))
if (plantedNodeId) {
  const ge1 = await gExpand.execute({ nodeId: plantedNodeId }, { sessionID: "ses_fake01" })
  check("expand finds the node", ge1.content.includes(plantedNodeId), String(ge1.content).slice(0, 200))
  const gEv1 = await gEvidence.execute({ nodeId: plantedNodeId }, { sessionID: "ses_fake01" })
  check("evidence renders entry text", gEv1.content.includes("42 blorps"), String(gEv1.content).slice(0, 300))
}
const gEv2 = await gEvidence.execute({ nodeId: "n-nonexistent" }, { sessionID: "ses_fake01" })
check("evidence handles missing node", gEv2.content.includes("No graph node"), String(gEv2.content).slice(0, 100))

// ---------------------------------------------------------------- second compaction (delta path)
console.log("== second compaction ==")
distillResponse = {
  currentTask: "Second pass after more work.",
  decisions: [
    { id: "D-001", text: "stub-based harness — because the real SDK is bundle-resolved" },
    { id: null, text: "delta-only distill — because re-reading everything is wasted tokens" },
  ],
  threads: ["plant-and-quiz in a live session"],
  entries: [{ tag: "fact", topic: "blorps per minute", context: "planted", outcome: "recorded", files: [], detail: "A second planted fact about thrangling." }],
}
extractResponse = {
  nodes: [{ type: "fact", title: "blorps per minute", summary: "A second planted fact about thrangling", anchor: "A-003" }],
  edges: [],
}
generateCalls = 0
lastPrompts.length = 0
const event2 = { sessionID: "ses_fake01", model, messages: [...messages, { role: "user", time: { created: Date.now() }, parts: [{ type: "text", text: "More work." }] }], result: undefined }
await hooks.compaction(event2)
check("distill called again", generateCalls === 2, `calls=${generateCalls}`) // distill + extract
// Second compaction: delta is now truly delta-only — the new message in, the
// pre-first-compaction transcript out (it lives in the digest, not the prompt delta).
check("second compaction delta has only new message", lastPrompts[0].includes("More work.") && !lastPrompts[0].includes("Build the plugin."))
const raw2 = await fs.readFile(digestFile, "utf8")
check("entry appended (3 total)", (raw2.match(/^### A-\d+/gm) ?? []).length === 3)
check("D-002 assigned", raw2.includes("[D-002] delta-only distill"))
check("D-001 not duplicated", (raw2.match(/\[D-001\]/g) ?? []).length === 1)

// ---------------------------------------------------------------- budget header write-through
console.log("== budget write-through ==")
// Switch to a model with a tiny window -> percent resolves differently (floor).
ctx.model.list = async () => [{ providerID: "strata", id: "tiny-model", limit: { input: 1000, context: 1000, output: 256 } }]
const sys3 = []
await hooks.context({ sessionID: "ses_fake01", model: { providerID: "strata", id: "tiny-model" }, messages, system: sys3 })
const raw3 = await fs.readFile(digestFile, "utf8")
check("budget updated in header", /Budget: 2000 tok/.test(raw3), raw3.match(/^Budget:.*$/m)?.[0])

// ---------------------------------------------------------------- cleanup
if (!STUB_EXISTED) {
  await fs.rm(STUB_DIR, { recursive: true, force: true })
  if (!NM_EXISTED) await fs.rm(NM_DIR, { recursive: true, force: true })
}
// Close the graph store before removing testDir (WAL lock on -shm).
// Project key for "E:\_Projects\demo" — same computation as the plugin.
const { createHash } = await import("node:crypto")
const gKey = createHash("sha256").update("e:/_projects/demo").digest("hex").slice(0, 16)
const { GraphStore } = await import("./graph/store.ts")
const gStore = GraphStore.open(path.join(testDir, "graph", gKey, "graph.db"))
const graphStats = gStore.stats()
check("graph has nodes (extract ran)", graphStats.nodes > 0, JSON.stringify(graphStats))
check("graph has edges", graphStats.edges > 0, JSON.stringify(graphStats))
gStore.close()
await fs.rm(testDir, { recursive: true, force: true })
console.log(`\n${pass} passed, ${fail} failed`)
process.exit(fail ? 1 : 0)