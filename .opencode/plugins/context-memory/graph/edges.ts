// Query surface: render GraphStore results as agent-readable text (plan §3.4).
//
// The three context_graph_* tools in index.ts are thin — resolve the store,
// call one GraphStore method, hand the result here. Keeping rendering pure
// (no ctx, no IO beyond what the caller already did) means it is unit-testable
// straight from the .mjs suites under type stripping.
//
// Output contract: every node line carries the node id (expand/evidence take it),
// type + status, and the evidence pointer (digestPath + anchor) so the agent can
// walk graph node -> digest entry -> raw session without extra round-trips.

import type { GraphNode, Neighbor, SearchOpts } from "./store.ts"

export interface SearchHit {
  node: GraphNode
  score: number
}

const MAX_NEIGHBORS = 50

function nodeLine(n: GraphNode, indent = "  "): string {
  const bits = [n.type, n.status, n.created.slice(0, 10)]
  const lines = [`${indent}[${n.id}] ${bits.join(" · ")}`, `${indent}  ${n.title}`]
  if (n.summary) lines.push(`${indent}  ${n.summary}`)
  return lines.join("\n")
}

function evidenceLine(n: GraphNode, indent = "  "): string {
  if (!n.digestPath && !n.anchor) return `${indent}  Evidence: (none recorded)`
  return `${indent}  Evidence: ${n.digestPath || "?"}${n.anchor ? ` (${n.anchor})` : ""}${n.sessionID ? ` · session ${n.sessionID}` : ""}`
}

export function renderSearch(query: string, results: SearchHit[], opts: SearchOpts = {}): string {
  const status = opts.status ?? "active"
  if (results.length === 0) {
    return [
      `Graph search: "${query}" — no results (status=${status}).`,
      ``,
      `Hints: retry with fewer/generic keywords, drop the type filter, or pass status="all"`,
      `to include superseded/resolved nodes.`,
    ].join("\n")
  }
  const lines = [`Graph search: "${query}" — ${results.length} result(s) (status=${status})`, ``]
  for (const { node } of results) {
    lines.push(nodeLine(node))
    lines.push(evidenceLine(node))
    lines.push(``)
  }
  lines.push(
    `Next: context_graph_expand(nodeId, depth) for neighbors and edge relations; ` +
      `context_graph_evidence(nodeId) for the cited digest entry in full.`,
  )
  return lines.join("\n")
}

export function renderExpand(nodeId: string, result: { node?: GraphNode; neighbors: Neighbor[] }): string {
  const { node, neighbors } = result
  if (!node) {
    return `No graph node with id "${nodeId}". Use context_graph_search to find node ids.`
  }
  const lines: string[] = []
  lines.push(nodeLine(node))
  lines.push(evidenceLine(node))
  lines.push(``)
  if (neighbors.length === 0) {
    lines.push(`No neighbors (no edges touch this node).`)
    return lines.join("\n")
  }
  lines.push(`Neighbors (${neighbors.length}${neighbors.length > MAX_NEIGHBORS ? `, showing ${MAX_NEIGHBORS}` : ""}):`)
  const shown = neighbors.slice(0, MAX_NEIGHBORS)
  for (const nb of shown) {
    // out = edge starts at the queried node; in = edge ends there.
    const arrow = nb.direction === "out" ? "→" : "←"
    lines.push(`  ${arrow} ${nb.relation} (depth ${nb.depth}) — [${nb.node.id}] ${nb.node.type}/${nb.node.status} — ${nb.node.title}`)
    if (nb.node.summary) lines.push(`      ${nb.node.summary}`)
  }
  return lines.join("\n")
}

export function renderEvidence(nodeId: string, node: GraphNode | undefined, text: string | undefined): string {
  if (!node) {
    return `No graph node with id "${nodeId}". Use context_graph_search to find node ids.`
  }
  const lines: string[] = [
    `Evidence for [${node.id}] — ${node.title}`,
    `  ${node.type} · ${node.status} · created ${node.created}`,
    `  Digest: ${node.digestPath || "(none recorded)"}${node.anchor ? ` · Anchor: ${node.anchor}` : ""}${node.sessionID ? ` · Session: ${node.sessionID}` : ""}`,
    ``,
  ]
  if (text) {
    lines.push(text)
    return lines.join("\n")
  }
  lines.push(
    `Evidence entry no longer readable — the digest may have been swept (temp cleanup).`,
    node.digestPath
      ? `The pointer above is kept for provenance; the entry may still exist in the raw session transcript.`
      : `This node was ingested without an evidence pointer.`,
  )
  return lines.join("\n")
}