#!/usr/bin/env node
// Resolve the most recent OpenCode session ID for a directory.
//
// Port of the session-memory skill's scripts/current-session.mjs (Phase 1 -> Phase 2).
// Reads OpenCode's session store (opencode.db, SQLite) read-only and prints the
// session ID whose directory matches the given directory (normalized), newest first.
//
// CLI:  node session.mjs [cwd]     ->  ses_...  (single line on stdout)
// API:  import { resolveSessionID } from "./session.mjs"
//
// Exits 1 with a diagnostic on stderr if the store can't be read or no session
// matches — callers should fall back to asking the user.

import { DatabaseSync } from "node:sqlite"
import path from "node:path"
import { existsSync } from "node:fs"
import { fileURLToPath } from "node:url"

export function dbCandidates(): string[] {
  const roots = []
  if (process.env.XDG_DATA_HOME) roots.push(path.join(process.env.XDG_DATA_HOME, "opencode"))
  if (process.env.LOCALAPPDATA) roots.push(path.join(process.env.LOCALAPPDATA, "opencode"))
  if (process.env.USERPROFILE) roots.push(path.join(process.env.USERPROFILE, ".local", "share", "opencode"))
  return roots.map((r) => path.join(r, "opencode.db"))
}

function normalize(p: string): string {
  return path.resolve(p).replace(/\\/g, "/").replace(/\/+$/, "").toLowerCase()
}

export function resolveSessionID(cwd: string = process.cwd()): string | undefined {
  const dbPath = dbCandidates().find(existsSync)
  if (!dbPath) return undefined

  const norm = normalize(cwd)
  const db = new DatabaseSync(dbPath, { readOnly: true })
  let row
  try {
    row = db
      .prepare("SELECT id FROM session_v2 WHERE LOWER(directory) = ? ORDER BY time_created DESC LIMIT 1")
      .get(norm)
    if (!row) {
      // Tolerate trailing-slash / case variants by scanning recent rows.
      const rows = db.prepare("SELECT id, directory FROM session_v2 ORDER BY time_created DESC LIMIT 50").all()
      row = rows.find((r) => normalize(r.directory) === norm)
    }
  } finally {
    db.close()
  }
  return row?.id
}

// CLI entry point (only when run directly, not when imported).
const invoked = process.argv[1] ? fileURLToPath(import.meta.url) === path.resolve(process.argv[1]) : false
if (invoked) {
  const id = resolveSessionID(process.argv[2])
  if (!id) {
    console.error("session-memory: no session found (check opencode.db and the directory argument)")
    process.exit(1)
  }
  console.log(id)
}