// Transcript parsing for agent hooks.
//
// Claude Code and Codex both hand the hook a `transcript_path` pointing at a
// JSONL transcript, but the line shapes differ:
//   Claude Code: {"type":"user"|"assistant", "timestamp": ISO, "message": {"role", "content": [...]}}
//   Codex:       {"timestamp", "type":"response_item", "payload": {"type":"message", "role", "content":[...]}}
// Content items: Claude {type:"text"|"tool_use"|"tool_result"|"thinking"},
//                 Codex {type:"input_text"|"output_text", "text"}.
//
// Output: flat {role, time (ms), content (string)} messages — exactly what
// distill.ts buildDelta consumes (it reads m.role, m.content, m.time/createdAt).

function tsToMs(t) {
  if (typeof t === "number" && Number.isFinite(t)) return t
  if (typeof t === "string") {
    const ms = Date.parse(t)
    return Number.isFinite(ms) ? ms : undefined
  }
  return undefined
}

function summarizeInput(v) {
  try {
    const s = typeof v === "string" ? v : JSON.stringify(v)
    return s.length > 160 ? `${s.slice(0, 160)}…` : s
  } catch {
    return "?"
  }
}

function contentToText(content) {
  if (typeof content === "string") return content
  if (!Array.isArray(content)) return ""
  const out = []
  for (const item of content) {
    if (!item || typeof item !== "object") continue
    if (item.type === "text" || item.type === "input_text" || item.type === "output_text") {
      if (typeof item.text === "string" && item.text.trim()) out.push(item.text)
    } else if (item.type === "tool_use") {
      out.push(`[tool ${item.name ?? "?"} ${summarizeInput(item.input)}]`)
    }
    // tool_result / thinking: noise for distill — skipped.
  }
  return out.join("\n")
}

// One transcript line -> {role, time, content} or null.
export function normalizeLine(obj) {
  if (!obj || typeof obj !== "object") return null
  // Claude Code shape: top-level message envelope.
  if (obj.message && typeof obj.message === "object" && (obj.message.role || obj.message.content !== undefined)) {
    const text = contentToText(obj.message.content)
    if (!text.trim()) return null
    return {
      role: obj.message.role ?? obj.type ?? "unknown",
      time: tsToMs(obj.timestamp),
      content: text,
    }
  }
  // Codex rollout shape: response_item payload.
  const p = obj.payload
  if (p && typeof p === "object" && p.type === "message" && p.role) {
    const text = contentToText(p.content)
    if (!text.trim()) return null
    return { role: p.role, time: tsToMs(obj.timestamp), content: text }
  }
  // Generic fallback: {role, content} at top level.
  if (obj.role && obj.content !== undefined) {
    const text = contentToText(obj.content)
    if (!text.trim()) return null
    return { role: obj.role, time: tsToMs(obj.timestamp ?? obj.time), content: text }
  }
  return null
}

export function parseTranscript(text) {
  const messages = []
  for (const line of (text ?? "").split("\n")) {
    if (!line.trim()) continue
    let obj
    try {
      obj = JSON.parse(line)
    } catch {
      continue
    }
    const m = normalizeLine(obj)
    if (m) messages.push(m)
  }
  return messages
}

export function parseTranscriptFile(text) {
  return parseTranscript(text)
}

// Hermes pre_auxiliary_call payloads carry OpenAI-style [{role, content}]
// messages in extra.request_messages (raw — compression sees the whole
// transcript). The generic fallback in normalizeLine handles that shape.
export function messagesFromRequestMessages(list) {
  if (!Array.isArray(list)) return []
  const out = []
  for (const m of list) {
    // system prompt + tool results are noise for distill — mirror
    // transcript.mjs's tool_result skip; keep user/assistant turns.
    if (!m || m.role === "system" || m.role === "tool") continue
    const n = normalizeLine(m)
    if (n) out.push(n)
  }
  return out
}