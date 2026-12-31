// SQLite context graph store (plan §3.1–§3.2).
//
// Durable, project-scoped intent memory: typed nodes (decisions, problems,
// goals, files, terms, constraints, artifacts) + typed edges, with FTS5
// keyword search over title/summary. Every node carries an evidence pointer
// (digestPath + A-### anchor) back into the session digest that produced it —
// the closed loop graph node -> digest entry -> raw session.
//
// Storage: node:sqlite (DatabaseSync), WAL journal + busy timeout so several
// opencode processes can ingest into the same project graph concurrently.
// FTS5 sync is trigger-maintained (external-content table): AFTER INSERT /
// UPDATE OF title,summary / DELETE — the UPDATE trigger is what keeps
// idempotent re-upserts searchable under their new text.
//
// Idempotency: nodes are unique on (project, type, title_norm); re-ingesting
// the same decision after a re-compaction updates summary/evidence (latest
// wins) instead of duplicating. `supersedes` edges (from = new, to = old) are
// the anti-rot mechanism: queries default to status=active unless asked
// otherwise, and stale nodes stay traceable.

import { randomUUID } from "node:crypto"
import fs from "node:fs"
import path from "node:path"
import { DatabaseSync } from "node:sqlite"

import { parseDigest } from "../digest.ts"

export const NODE_TYPES = ["decision", "problem", "goal", "file", "term", "constraint", "artifact"] as const
export type NodeType = (typeof NODE_TYPES)[number]

export const NODE_STATUSES = ["active", "superseded", "resolved"] as const
export type NodeStatus = (typeof NODE_STATUSES)[number]
export type ExtractionStatus = "pending" | "failed" | "succeeded"

export const EDGE_RELATIONS = [
  "decided_by",
  "supersedes",
  "blocked_by",
  "resolved_by",
  "relates_to",
  "mentions",
] as const
export type EdgeRelation = (typeof EDGE_RELATIONS)[number]

export interface GraphNode {
  id: string
  type: NodeType
  title: string
  summary: string
  status: NodeStatus
  project: string
  created: string
  sessionID: string
  digestPath: string
  anchor: string
}

export interface UpsertNodeInput {
  type: string
  title: string
  summary?: string
  project: string
  status?: string
  sessionID?: string
  digestPath?: string
  anchor?: string
}

export interface UpsertNodeResult {
  id: string
  created: boolean
}

export interface SearchOpts {
  type?: NodeType
  /** Default "active"; "all" includes superseded/resolved. */
  status?: NodeStatus | "all"
  limit?: number
}

export interface Candidate {
  id: string
  title: string
  type: NodeType
  status: NodeStatus
}

export interface Neighbor {
  node: GraphNode
  relation: string
  /** "out" = this edge starts at the queried node, "in" = it ends there. */
  direction: "out" | "in"
  depth: number
}

const SCHEMA = `
CREATE TABLE IF NOT EXISTS nodes (
  rid        INTEGER PRIMARY KEY AUTOINCREMENT,
  id         TEXT NOT NULL UNIQUE,
  type       TEXT NOT NULL,
  title      TEXT NOT NULL,
  title_norm TEXT NOT NULL,
  summary    TEXT NOT NULL DEFAULT '',
  status     TEXT NOT NULL DEFAULT 'active',
  project    TEXT NOT NULL,
  created    TEXT NOT NULL,
  sessionID  TEXT NOT NULL DEFAULT '',
  digestPath TEXT NOT NULL DEFAULT '',
  anchor     TEXT NOT NULL DEFAULT '',
  UNIQUE (project, type, title_norm)
);

CREATE TABLE IF NOT EXISTS edges (
  rid      INTEGER PRIMARY KEY AUTOINCREMENT,
  from_id  TEXT NOT NULL,
  to_id    TEXT NOT NULL,
  relation TEXT NOT NULL,
  created  TEXT NOT NULL,
  UNIQUE (from_id, to_id, relation)
);
CREATE INDEX IF NOT EXISTS ix_edges_from ON edges (from_id);
CREATE INDEX IF NOT EXISTS ix_edges_to   ON edges (to_id);

CREATE VIRTUAL TABLE IF NOT EXISTS nodes_fts USING fts5 (
  title, summary, content = nodes, content_rowid = rid
);

CREATE TRIGGER IF NOT EXISTS nodes_ai AFTER INSERT ON nodes BEGIN
  INSERT INTO nodes_fts (rowid, title, summary) VALUES (new.rid, new.title, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS nodes_au AFTER UPDATE OF title, summary ON nodes BEGIN
  INSERT INTO nodes_fts (nodes_fts, rowid, title, summary)
    VALUES ('delete', old.rid, old.title, old.summary);
  INSERT INTO nodes_fts (rowid, title, summary) VALUES (new.rid, new.title, new.summary);
END;
CREATE TRIGGER IF NOT EXISTS nodes_ad AFTER DELETE ON nodes BEGIN
  INSERT INTO nodes_fts (nodes_fts, rowid, title, summary)
    VALUES ('delete', old.rid, old.title, old.summary);
END;

CREATE TABLE IF NOT EXISTS extraction_state (
  project     TEXT NOT NULL,
  digest_path TEXT NOT NULL,
  anchor      TEXT NOT NULL,
  status      TEXT NOT NULL,
  updated     TEXT NOT NULL,
  PRIMARY KEY (project, digest_path, anchor)
);
`

export function titleNorm(title: string): string {
  return title.toLowerCase().replace(/\s+/g, " ").trim()
}

/**
 * FTS5 query sanitizer: keep [a-z0-9_] tokens, quote each (so punctuation and
 * FTS operators inside user text can't break MATCH), OR-join. Empty result ->
 * callers fall back to a LIKE scan.
 */
export function ftsQuery(query: string): string {
  const tokens = query.toLowerCase().match(/[a-z0-9_]+/g) ?? []
  return tokens.map((t) => `"${t}"`).join(" OR ")
}

function coerceType(t: string): NodeType {
  return (NODE_TYPES as readonly string[]).includes(t) ? (t as NodeType) : "term"
}

function coerceStatus(s: string | undefined): NodeStatus {
  return s && (NODE_STATUSES as readonly string[]).includes(s) ? (s as NodeStatus) : "active"
}

function coerceRelation(r: string): EdgeRelation {
  return (EDGE_RELATIONS as readonly string[]).includes(r) ? (r as EdgeRelation) : "relates_to"
}

function rowToNode(r: Record<string, unknown>): GraphNode {
  return {
    id: String(r.id),
    type: coerceType(String(r.type)),
    title: String(r.title),
    summary: String(r.summary ?? ""),
    status: coerceStatus(String(r.status)),
    project: String(r.project),
    created: String(r.created),
    sessionID: String(r.sessionID ?? ""),
    digestPath: String(r.digestPath ?? ""),
    anchor: String(r.anchor ?? ""),
  }
}

const NODE_COLS = "n.id, n.type, n.title, n.summary, n.status, n.project, n.created, n.sessionID, n.digestPath, n.anchor"

export class GraphStore {
  // NOTE: plain field declarations, not constructor parameter properties —
  // Node's strip-only TS mode rejects the latter (ERR_UNSUPPORTED_TYPESCRIPT_SYNTAX).
  readonly dbPath: string
  private db: DatabaseSync

  private constructor(dbPath: string, db: DatabaseSync) {
    this.dbPath = dbPath
    this.db = db
  }

  /** Open (or reuse) the store at dbPath, creating dirs + schema as needed. */
  static open(dbPath: string): GraphStore {
    const cached = cache.get(dbPath)
    if (cached) return cached
    fs.mkdirSync(path.dirname(dbPath), { recursive: true })
    const db = new DatabaseSync(dbPath, { timeout: 5_000 })
    db.exec("PRAGMA journal_mode = WAL")
    db.exec(SCHEMA)
    const store = new GraphStore(dbPath, db)
    cache.set(dbPath, store)
    return store
  }

  close(): void {
    cache.delete(this.dbPath)
    try {
      this.db.close()
    } catch {
      // already closed
    }
  }

  /** Idempotent upsert keyed on (project, type, title_norm). */
  upsertNode(input: UpsertNodeInput): UpsertNodeResult {
    const type = coerceType(input.type)
    const tNorm = titleNorm(input.title)
    const project = input.project
    const existing = this.db
      .prepare("SELECT id, created, status FROM nodes WHERE project = ? AND type = ? AND title_norm = ?")
      .get(project, type, tNorm) as { id: string; created: string; status: string } | undefined
    if (existing) {
      // Latest wins on the mutable fields; id + created survive re-compaction.
      // An omitted or invalid status must not accidentally reactivate a
      // superseded/resolved node.
      const status = input.status && (NODE_STATUSES as readonly string[]).includes(input.status)
        ? (input.status as NodeStatus)
        : coerceStatus(existing.status)
      this.db
        .prepare(
          `UPDATE nodes SET summary = ?, status = ?, sessionID = ?, digestPath = ?, anchor = ?
           WHERE project = ? AND type = ? AND title_norm = ?`,
        )
        .run(
          input.summary ?? "",
          status,
          input.sessionID ?? "",
          input.digestPath ?? "",
          input.anchor ?? "",
          project,
          type,
          tNorm,
        )
      return { id: existing.id, created: false }
    }
    const id = `n-${randomUUID()}`
    this.db
      .prepare(
        `INSERT INTO nodes (id, type, title, title_norm, summary, status, project, created, sessionID, digestPath, anchor)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
      )
      .run(
        id,
        type,
        input.title,
        tNorm,
        input.summary ?? "",
        coerceStatus(input.status),
        project,
        new Date().toISOString(),
        input.sessionID ?? "",
        input.digestPath ?? "",
        input.anchor ?? "",
      )
    return { id, created: true }
  }

  getNode(id: string): GraphNode | undefined {
    const r = this.db.prepare(`SELECT ${NODE_COLS} FROM nodes n WHERE n.id = ?`).get(id) as
      | Record<string, unknown>
      | undefined
    return r ? rowToNode(r) : undefined
  }

  /** Add an edge (both endpoints must exist). Returns true if it was new. */
  addEdge(from: string, to: string, relation: string): boolean {
    if (from === to) return false
    const fromExists = this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(from)
    const toExists = this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(to)
    if (!fromExists || !toExists) return false
    const res = this.db
      .prepare("INSERT OR IGNORE INTO edges (from_id, to_id, relation, created) VALUES (?, ?, ?, ?)")
      .run(from, to, coerceRelation(relation), new Date().toISOString())
    return Number(res.changes) > 0
  }

  /**
   * Anti-rot: mark `oldId` superseded and link `newId —supersedes-> oldId`
   * (edge direction: from supersedes to). Returns true if the old node's
   * status actually changed.
   */
  supersede(oldId: string, newId: string): boolean {
    if (oldId === newId) return false
    // Validate both endpoints first: a missing node must not be marked superseded
    // without the promised edge. Do the status update and edge insert in one
    // transaction so a failure between them cannot leave a half-applied state.
    if (!this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(oldId)) return false
    if (!this.db.prepare("SELECT 1 FROM nodes WHERE id = ?").get(newId)) return false
    this.db.exec("BEGIN")
    try {
      this.db
        .prepare("UPDATE nodes SET status = 'superseded' WHERE id = ? AND status != 'superseded'")
        .run(oldId)
      const added = this.addEdge(newId, oldId, "supersedes")
      this.db.exec("COMMIT")
      return added
    } catch (err) {
      try { this.db.exec("ROLLBACK") } catch { /* already committed */ }
      throw err
    }
  }

  /** FTS search. Default status filter is "active" (plan §3.1); "all" opts out. */
  search(query: string, opts: SearchOpts = {}): { node: GraphNode; score: number }[] {
    const rawLimit = opts.limit ?? 10
    const limit = Number.isFinite(rawLimit) ? Math.min(Math.max(Math.floor(rawLimit), 1), 50) : 10
    const status = opts.status ?? "active"
    const fts = ftsQuery(query)
    const where: string[] = []
    const params: unknown[] = []
    if (fts) {
      params.push(fts)
      where.push("nodes_fts MATCH ?")
    } else {
      // No usable tokens: LIKE fallback on title/summary. Empty queries match
      // nothing; %, _, and \ in the query are escaped so they stay literal.
      const q = query.trim().toLowerCase()
      if (!q) return []
      const like = `%${q.replace(/[%_\\]/g, "\\$&")}%`
      params.push(like, like)
      where.push("(LOWER(n.title) LIKE ? ESCAPE '\\' OR LOWER(n.summary) LIKE ? ESCAPE '\\')")
    }
    if (opts.type) {
      params.push(coerceType(opts.type))
      where.push("n.type = ?")
    }
    if (status !== "all") {
      params.push(status)
      where.push("n.status = ?")
    }
    params.push(limit)
    const sql = `
      SELECT ${NODE_COLS}, bm25(nodes_fts) AS score
      FROM nodes_fts
      JOIN nodes n ON n.rid = nodes_fts.rowid
      WHERE ${where.join(" AND ")}
      ORDER BY score
      LIMIT ?`
    const rows = this.db.prepare(sql).all(...params) as Record<string, unknown>[]
    return rows.map((r) => ({ node: rowToNode(r), score: Number(r.score) }))
  }

  /** Candidate nodes for the extractor's supersedes feed (any status). */
  candidates(query: string, limit = 20): Candidate[] {
    return this.search(query, { status: "all", limit }).map(({ node }) => ({
      id: node.id,
      title: node.title,
      type: node.type,
      status: node.status,
    }))
  }

  /** Neighborhood BFS over edges (both directions), depth 1..3. */
  expand(nodeId: string, depth = 1): { node: GraphNode | undefined; neighbors: Neighbor[] } {
    const node = this.getNode(nodeId)
    const d = Math.min(Math.max(Math.floor(depth), 1), 3)
    const neighbors: Neighbor[] = []
    const seen = new Set<string>([nodeId])
    let frontier = [nodeId]
    for (let hop = 1; hop <= d; hop++) {
      const next: string[] = []
      for (const id of frontier) {
        const rows = this.db
          .prepare("SELECT from_id, to_id, relation FROM edges WHERE from_id = ? OR to_id = ?")
          .all(id, id) as { from_id: string; to_id: string; relation: string }[]
        for (const e of rows) {
          const other = e.from_id === id ? e.to_id : e.from_id
          if (seen.has(other)) continue
          seen.add(other)
          const n = this.getNode(other)
          if (n) neighbors.push({ node: n, relation: e.relation, direction: e.from_id === id ? "out" : "in", depth: hop })
          next.push(other)
        }
      }
      frontier = next
      if (!frontier.length) break
    }
    return { node, neighbors }
  }

  stats(): { nodes: number; edges: number; byStatus: Record<string, number> } {
    const nodes = Number((this.db.prepare("SELECT COUNT(*) c FROM nodes").get() as { c: number }).c)
    const edges = Number((this.db.prepare("SELECT COUNT(*) c FROM edges").get() as { c: number }).c)
    const byStatus: Record<string, number> = {}
    const rows = this.db.prepare("SELECT status, COUNT(*) c FROM nodes GROUP BY status").all() as {
      status: string
      c: number
    }[]
    for (const r of rows) byStatus[r.status] = Number(r.c)
    return { nodes, edges, byStatus }
  }

  /** Extraction state is keyed by digest path so anchors from different sessions cannot collide. */
  extractionStates(project: string, digestPath: string): Map<string, ExtractionStatus> {
    const rows = this.db
      .prepare("SELECT anchor, status FROM extraction_state WHERE project = ? AND digest_path = ?")
      .all(project, digestPath) as { anchor: string; status: ExtractionStatus }[]
    return new Map(rows.map((r) => [r.anchor, r.status]))
  }

  setExtractionState(
    project: string,
    digestPath: string,
    anchor: string,
    status: ExtractionStatus,
  ): void {
    this.db
      .prepare(
        `INSERT INTO extraction_state (project, digest_path, anchor, status, updated)
         VALUES (?, ?, ?, ?, ?)
         ON CONFLICT(project, digest_path, anchor) DO UPDATE SET
           status = excluded.status, updated = excluded.updated`,
      )
      .run(project, digestPath, anchor, status, new Date().toISOString())
  }

  /** Exact normalized-title lookup for edges emitted with titles instead of IDs. */
  findNodesByTitle(project: string, title: string): GraphNode[] {
    const rows = this.db
      .prepare(`SELECT ${NODE_COLS} FROM nodes n WHERE n.project = ? AND n.title_norm = ?`)
      .all(project, titleNorm(title)) as Record<string, unknown>[]
    return rows.map(rowToNode)
  }
}

// One open handle per db path per process (the plugin and its tools share it).
const cache = new Map<string, GraphStore>()

export function openGraph(dbPath: string): GraphStore {
  return GraphStore.open(dbPath)
}

/**
 * Read the cited digest entry behind an evidence pointer (plan §3.4).
 * Returns the rendered entry text, or undefined if the digest/anchor is gone
 * (temp cleanup ate it — the graph row keeps the pointer for provenance).
 */
export function readEvidenceText(digestPath: string, anchor: string): string | undefined {
  try {
    const sessionID = path.basename(path.dirname(digestPath))
    const text = fs.readFileSync(digestPath, "utf8")
    const digest = parseDigest(text, sessionID)
    const e = digest.archive.find((x) => x.anchor === anchor)
    if (!e) return undefined
    const lines = [`### ${e.anchor} [${e.tag}] — ${e.date} — ${e.topic}`]
    if (e.context) lines.push(`Context: ${e.context}`)
    if (e.outcome) lines.push(`Outcome: ${e.outcome}`)
    if (e.files.length) lines.push(`Files: ${e.files.join(", ")}`)
    if (e.detail) lines.push(`Detail: ${e.detail}`)
    return lines.join("\n")
  } catch {
    return undefined
  }
}