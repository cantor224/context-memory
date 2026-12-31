// Dependency-free MCP (stdio) server for Claude Code / Codex / Hermes.
//
// Exposes the same four tools the OpenCode plugin registers:
//   memory_lookup            — keyword search over this session's digest
//   context_graph_search     — FTS over the project's durable graph
//   context_graph_expand     — neighbors + relations around a node
//   context_graph_evidence   — the digest entry behind a node
//
// Session resolution for memory_lookup: arguments.session_id, else
// CONTEXT_MEMORY_SESSION env, else the most recently updated digest dir under
// THIS agent's dir (<base>/<agent>/, best effort — pass session_id when known).
// Agent identity: CONTEXT_MEMORY_AGENT env (set in each host's MCP config).
// Project key for graph tools: process.cwd() (the agent's working directory),
// normalized exactly like the plugin does (graph/project-key.ts).
//
// No npm dependencies: minimal newline-delimited JSON-RPC 2.0 per the MCP stdio
// transport (initialize / tools/list / tools/call).

import fs from "node:fs/promises"
import path from "node:path"
import { pathToFileURL } from "node:url"
import { lookupDigest, readDigest } from "../../digest.ts"
import { readEvidenceText, GraphStore } from "../../graph/store.ts"
import { renderSearch, renderExpand, renderEvidence } from "../../graph/edges.ts"
import { projectKey, graphRoot } from "../../graph/project-key.ts"
import { agentDir, agentFromArgs, digestPath } from "./paths.mjs"

const AGENT = agentFromArgs(process.argv.slice(2))

const SERVER_INFO = { name: "context-memory", version: "0.4.0" }

const TOOLS = [
  {
    name: "memory_lookup",
    description:
      "Search this session's memory digest for earlier decisions, files, problems, and findings. " +
      "Use it before re-investigating something done earlier. Recall beats re-reading history.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Space-separated keywords (INDEX, then ARCHIVE full text)." },
        section: { type: "string", enum: ["hot", "index", "archive"], description: "Return a digest section instead of searching." },
        anchor: { type: "string", description: "Return one ARCHIVE entry in full, e.g. A-007." },
        session_id: { type: "string", description: "Session id (default: most recently updated digest)." },
      },
      additionalProperties: false,
    },
  },
  {
    name: "context_graph_search",
    description:
      "Keyword search over the project's persistent context graph (durable decisions, problems, goals, " +
      "files, terms, constraints, artifacts extracted from session digests across ALL sessions). " +
      "Survives session resets. Use for cross-session resume.",
    inputSchema: {
      type: "object",
      properties: {
        query: { type: "string", description: "Space-separated keywords (FTS5 over title/summary)." },
        type: { type: "string", enum: ["decision", "problem", "goal", "file", "term", "constraint", "artifact"] },
        status: { type: "string", enum: ["active", "superseded", "resolved", "all"] },
        limit: { type: "integer", description: "Max results (default 10, max 50)." },
      },
      required: ["query"],
      additionalProperties: false,
    },
  },
  {
    name: "context_graph_expand",
    description: "Walk the context graph around one node: neighbors + edge relations. Depth 1..3.",
    inputSchema: {
      type: "object",
      properties: {
        nodeId: { type: "string", description: "Node id (n-...) from context_graph_search." },
        depth: { type: "integer", description: "Hops from the node (default 1, max 3)." },
      },
      required: ["nodeId"],
      additionalProperties: false,
    },
  },
  {
    name: "context_graph_evidence",
    description: "Read the digest entry cited by a graph node (provenance: node -> digest entry -> raw session).",
    inputSchema: {
      type: "object",
      properties: { nodeId: { type: "string" } },
      required: ["nodeId"],
      additionalProperties: false,
    },
  },
]

// ---------------------------------------------------------------- session resolution

async function latestDigestDir() {
  const base = agentDir(AGENT)
  try {
    const entries = await fs.readdir(base, { withFileTypes: true })
    let best
    for (const e of entries) {
      if (!e.isDirectory()) continue
      const dir = path.join(base, e.name)
      const stat = await fs.stat(dir).catch(() => undefined)
      if (!stat) continue
      if (!best || stat.mtimeMs > best.mtimeMs) best = { name: e.name, mtimeMs: stat.mtimeMs }
    }
    return best?.name
  } catch {
    return undefined
  }
}

async function resolveSessionID(requested) {
  if (requested) return requested
  if (process.env.CONTEXT_MEMORY_SESSION) return process.env.CONTEXT_MEMORY_SESSION
  return latestDigestDir()
}

// ---------------------------------------------------------------- tool implementations

async function memoryLookup(args) {
  const sessionID = await resolveSessionID(args.session_id)
  if (!sessionID) return "No session id available and no digests found under the session-memory root."
  const digest = await readDigest(digestPath(AGENT, sessionID))
  if (!digest) return `No digest yet for session ${sessionID}. It is created before compaction.`
  const capChars = Math.max(1_000, Math.floor(digest.budget.tokens / 2)) * 4
  return lookupDigest(digest, { query: args.query, section: args.section, anchor: args.anchor, capChars })
}

// Cache the store: the server is long-lived, and reopening per call would
// accumulate SQLite handles.
let _graphStore // undefined = not tried yet, null = unavailable
function graphStore() {
  if (_graphStore === undefined) {
    try {
      _graphStore = GraphStore.open(path.join(graphRoot(), projectKey(process.cwd()), "graph.db"))
    } catch (err) {
      console.error(`[context-memory] graph store open failed: ${err}`)
      _graphStore = null
    }
  }
  return _graphStore ?? undefined
}

function graphSearch(args) {
  const gs = graphStore()
  if (!gs) return "Context graph unavailable (could not open the graph store)."
  const results = gs.search(args.query, { type: args.type, status: args.status, limit: args.limit })
  return renderSearch(args.query, results, { type: args.type, status: args.status })
}

function graphExpand(args) {
  const gs = graphStore()
  if (!gs) return "Context graph unavailable (could not open the graph store)."
  return renderExpand(args.nodeId, gs.expand(args.nodeId, args.depth ?? 1))
}

function graphEvidence(args) {
  const gs = graphStore()
  if (!gs) return "Context graph unavailable (could not open the graph store)."
  const node = gs.getNode(args.nodeId)
  const text = node ? readEvidenceText(node.digestPath, node.anchor) : undefined
  return renderEvidence(args.nodeId, node, text)
}

const HANDLERS = {
  memory_lookup: memoryLookup,
  context_graph_search: graphSearch,
  context_graph_expand: graphExpand,
  context_graph_evidence: graphEvidence,
}

// ---------------------------------------------------------------- JSON-RPC loop

function send(msg) {
  process.stdout.write(JSON.stringify(msg) + "\n")
}

function reply(id, result) {
  send({ jsonrpc: "2.0", id, result })
}

function replyError(id, code, message) {
  send({ jsonrpc: "2.0", id, error: { code, message } })
}

async function handle(msg) {
  const { id, method, params } = msg
  if (method === "initialize") {
    reply(id, {
      protocolVersion: params?.protocolVersion ?? "2024-11-05",
      capabilities: { tools: {} },
      serverInfo: SERVER_INFO,
    })
    return
  }
  if (method === "ping") {
    reply(id, {})
    return
  }
  if (method === "tools/list") {
    reply(id, { tools: TOOLS })
    return
  }
  if (method === "tools/call") {
    const name = params?.name
    const handler = HANDLERS[name]
    if (!handler) {
      reply(id, { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] })
      return
    }
    try {
      const text = await handler(params?.arguments ?? {})
      reply(id, { content: [{ type: "text", text }] })
    } catch (err) {
      reply(id, { isError: true, content: [{ type: "text", text: `${name} failed: ${err}` }] })
    }
    return
  }
  if (id !== undefined && id !== null) {
    replyError(id, -32601, `Method not found: ${method}`)
  }
  // Notifications (no id): ignore.
}

// Entry guard: importable for tests, runnable as the MCP server command.
if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let buffer = ""
  let inFlight = 0
  let stdinEnded = false
  const maybeExit = () => {
    if (stdinEnded && inFlight === 0) process.exit(0)
  }
  process.stdin.setEncoding("utf8")
  process.stdin.on("data", (chunk) => {
    buffer += chunk
    let idx
    while ((idx = buffer.indexOf("\n")) >= 0) {
      const line = buffer.slice(0, idx).trim()
      buffer = buffer.slice(idx + 1)
      if (!line) continue
      let msg
      try {
        msg = JSON.parse(line)
      } catch {
        continue
      }
      inFlight++
      handle(msg)
        .catch((err) => {
          console.error(`[context-memory] mcp handler error: ${err}`)
          if (msg?.id !== undefined) replyError(msg.id, -32603, String(err))
        })
        .then(() => {
          inFlight--
          maybeExit()
        })
    }
  })
  process.stdin.on("end", () => {
    stdinEnded = true
    maybeExit()
  })

  console.error(`[context-memory] mcp server ready (agent=${AGENT}, dir=${agentDir(AGENT)}, project=${projectKey(process.cwd())})`)
}