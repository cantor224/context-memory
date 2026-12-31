# Session Memory: <sessionID>

Updated: <YYYY-MM-DD HH:MM> | Project: <name> | Task: <one line>
Budget: <N> tok (<percent> of window, resolved <YYYY-MM-DD>; fallback 4k)

<!-- Phase 2: the context-memory plugin owns this file.
     - It writes/refreshes digest.md at compaction and resolves the budget per request.
     - WRITES: atomic (UUID temp file + rename); the context hook re-reads under the
       per-session lock before writing the budget header.
     - ESCAPING: field values are escaped on render (\ → \\, newline → \n, CR → \r)
       so multiline values containing "Outcome:" or "###" never parse as new fields
       or ARCHIVE headings. Legacy unescaped files still parse line-by-line.
     - RENDERING: only HOT + INDEX are loaded into context; ARCHIVE is paged on demand
       (memory_lookup tool or read/grep). Never render the full file.
     - IDs: every ARCHIVE entry carries a stable anchor + type tag: A-### [tag].
       Tags (fixed vocabulary, lowercase):
         task      — what we were doing / doing
         decision  — a choice + reason (also gets a D-### id in HOT)
         problem   — a failure or blocker + resolution state
         file      — file/path facts
         research  — findings about external systems/tools
         fact      — anything else durable
       Phase 3's extractor keys nodes off these tags; pick the closest one.
     - Corrections: ARCHIVE is append-only; supersede with a new entry that
       references the old anchor ("supersedes A-006"). -->

## HOT

<!-- HARD CAP: the resolved budget above. At ~4k tokens ≈ 16,000 characters.
     Oldest decisions (then threads) roll down to ARCHIVE on update, keeping their
     D-### IDs; if the longest non-rollable line (current task / active files)
     still overflows, it is truncated by the excess rather than silently spilling. -->

### Current task

<what we are doing right now — 2-3 lines>

### Active files

<!-- one line each: path — role -->

- `path/to/file.ts` — <role>

### Recent decisions

<!-- newest first; roll down to ARCHIVE when HOT overflows -->

- [D-001] <decision> — because <reason>

### Open threads

<!-- unresolved questions, next steps; drop closed ones -->

- <thread>

## INDEX

<!-- one row per ARCHIVE entry, written in the SAME edit as the entry -->

| Anchor | Type | Keywords | Topic |
|--------|------|----------|-------|
| A-001  | fact | example, keywords | topic phrase |

## ARCHIVE

<!-- append-only, chronological. Each entry is self-contained. -->

### A-001 [fact] — <YYYY-MM-DD HH:MM> — <topic>

Context: <why this came up>
Outcome: <what was decided/done>
Files: <comma-separated paths, if any>
Detail: <the substance — enough to act on without re-reading history>