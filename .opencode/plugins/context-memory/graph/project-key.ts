// Project key + graph store location (plan §3.2).
//
// The context graph is project-scoped and persistent: it lives at
//   %LOCALAPPDATA%\opencode-context-graph\<project-key>\graph.db
// where project-key = sha256 hex (first 16 chars) of the canonical project
// directory (resolved, forward slashes, no trailing slash, lowercased — the
// same normalization session.mjs uses for the session store).
//
// Fallback when LOCALAPPDATA is absent (Linux/macOS): <tmp>/opencode-context-graph.
// Digests in temp are disposable raw material; the graph DB is the durable layer.

import { createHash } from "node:crypto"
import os from "node:os"
import path from "node:path"

export function normalizeDir(dir: string): string {
  return path.resolve(dir).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

export function projectKey(canonicalDir: string): string {
  return createHash("sha256").update(normalizeDir(canonicalDir)).digest("hex").slice(0, 16)
}

export function graphRoot(): string {
  const base = process.env.LOCALAPPDATA
    ? path.join(process.env.LOCALAPPDATA, "opencode-context-graph")
    : path.join(os.tmpdir(), "opencode-context-graph")
  return base
}

export function graphDbPath(key: string): string {
  return path.join(graphRoot(), key, "graph.db")
}