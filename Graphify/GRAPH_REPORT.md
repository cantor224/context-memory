# Graph Report - context-memory  (2027-01-02)

## Corpus Check
- Corpus is ~25,588 words - fits in a single context window. You may not need a graph.

## Summary
- 338 nodes · 650 edges · 10 communities
- Extraction: 98% EXTRACTED · 2% INFERRED · 0% AMBIGUOUS · INFERRED: 13 edges (avg confidence: 0.85)
- Token cost: 0 input · 0 output

## Community Hubs (Navigation)
- Unit Test Internals
- Graph Store & Extraction
- MCP Server & Plugin Setup
- Adapters, Paths & Refresh
- Integration Test Harness
- Digest Format & Parsing
- Distill Pipeline
- Token Budget
- Package Metadata
- Transcript Parsing

## God Nodes (most connected - your core abstractions)
1. `setup()` - 26 edges
2. `main()` - 23 edges
3. `GraphStore` - 20 edges
4. `extractNodes()` - 18 edges
5. `applyDistill()` - 12 edges
6. `readDigest()` - 11 edges
7. `digestPath()` - 10 edges
8. `now()` - 10 edges
9. `parseDigest()` - 9 edges
10. `rollDown()` - 9 edges

## Surprising Connections (you probably didn't know these)
- `memoryLookup()` --calls--> `lookupDigest()`  [EXTRACTED]
  .opencode/plugins/context-memory/adapters/core/mcp-server.mjs → .opencode/plugins/context-memory/digest.ts
- `main()` --calls--> `messagesFromRequestMessages()`  [EXTRACTED]
  .opencode/plugins/context-memory/adapters/core/refresh.mjs → .opencode/plugins/context-memory/adapters/core/transcript.mjs
- `main()` --calls--> `parseTranscript()`  [EXTRACTED]
  .opencode/plugins/context-memory/adapters/core/refresh.mjs → .opencode/plugins/context-memory/adapters/core/transcript.mjs
- `main()` --calls--> `resolveBudget()`  [EXTRACTED]
  .opencode/plugins/context-memory/adapters/core/refresh.mjs → .opencode/plugins/context-memory/budget.ts
- `main()` --calls--> `applyDistill()`  [EXTRACTED]
  .opencode/plugins/context-memory/adapters/core/refresh.mjs → .opencode/plugins/context-memory/digest.ts

## Import Cycles
- None detected.

## Communities (10 total, 0 thin omitted)

### Community 0 - "Unit Test Internals"
Cohesion: 0.02
Nodes (96): a, a2, adapterCtx, anchorHit, archivedDecisions, b, badAnchor, c (+88 more)

### Community 1 - "Graph Store & Extraction"
Cohesion: 0.06
Nodes (36): Digest, buildPrompt(), Ctx, entryAge(), ExtractEdgeInput, extractJSON(), ExtractModel, ExtractNodeInput (+28 more)

### Community 2 - "MCP Server & Plugin Setup"
Cohesion: 0.10
Nodes (36): AGENT, graphEvidence(), graphExpand(), graphSearch(), graphStore(), handle(), HANDLERS, reply() (+28 more)

### Community 3 - "Adapters, Paths & Refresh"
Cohesion: 0.11
Nodes (26): makeGenerateCtx(), runHeadless(), latestDigestDir(), memoryLookup(), resolveSessionID(), agentDir(), agentFromArgs(), digestPath() (+18 more)

### Community 4 - "Integration Test Harness"
Cohesion: 0.07
Nodes (27): ctx, digestFile, distillResponse, event, event2, extractResponse, gEvidence, gExpand (+19 more)

### Community 5 - "Digest Format & Parsing"
Cohesion: 0.13
Nodes (28): anchorNum(), appendEntry(), applyDistill(), ArchiveEntry, decodeFieldValue(), encodeFieldValue(), field(), hotChars() (+20 more)

### Community 6 - "Distill Pipeline"
Cohesion: 0.20
Nodes (14): DistillInput, buildDelta(), buildPrompt(), Ctx, distillDigest(), DistillOptions, extractJSON(), extractText() (+6 more)

### Community 7 - "Token Budget"
Cohesion: 0.24
Nodes (9): CAP, clamp(), FALLBACK, FLOOR, LimitInfo, parsePercent(), ReservedOption, resolveBudget() (+1 more)

### Community 8 - "Package Metadata"
Cohesion: 0.25
Nodes (8): dependencies, @opencode/plugin@latest, description, exports, name, type, version, @opencode/plugin

### Community 9 - "Transcript Parsing"
Cohesion: 0.46
Nodes (7): contentToText(), messagesFromRequestMessages(), normalizeLine(), parseTranscript(), parseTranscriptFile(), summarizeInput(), tsToMs()

## Suggested Questions
_Questions this graph is uniquely positioned to answer:_

- **Why does `GraphStore` connect `Graph Store & Extraction` to `Unit Test Internals`, `MCP Server & Plugin Setup`, `Adapters, Paths & Refresh`?**
  _High betweenness centrality (0.062) - this node is a cross-community bridge._
- **Are the 6 inferred relationships involving `extractNodes()` (e.g. with `.addEdge()` and `.candidates()`) actually correct?**
  _`extractNodes()` has 6 INFERRED edges - model-reasoned connections that need verification._
- **Should `Unit Test Internals` be split into smaller, more focused modules?**
  _Cohesion score 0.020202020202020204 - nodes in this community are weakly interconnected._
- **Why does `@opencode/plugin` connect `Package Metadata` to `MCP Server & Plugin Setup`?**
  _High betweenness centrality (0.047) - this node is a cross-community bridge._
- **Should `Graph Store & Extraction` be split into smaller, more focused modules?**
  _Cohesion score 0.058001397624039136 - nodes in this community are weakly interconnected._
- **Why does `setup()` connect `MCP Server & Plugin Setup` to `Graph Store & Extraction`, `Adapters, Paths & Refresh`, `Digest Format & Parsing`, `Distill Pipeline`, `Token Budget`?**
  _High betweenness centrality (0.035) - this node is a cross-community bridge._
- **Should `MCP Server & Plugin Setup` be split into smaller, more focused modules?**
  _Cohesion score 0.09513742071881606 - nodes in this community are weakly interconnected._