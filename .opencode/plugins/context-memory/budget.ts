// Reserved-budget resolver: config (number or percent) -> tokens against the active model.
//
// Window = min(limit.input, limit.context) when both positive; a model with only one of
// the two uses that one; neither -> fallback. Percent clamped to [FLOOR, CAP].
// Spec: context-memory-plan.md §"Reserved budget" (guardrails borrowed from compaction.buffer).

export interface LimitInfo {
  input?: number
  output?: number
  context?: number
}

export interface ReservedOption {
  percent?: string
  of?: "window" | "output"
}

export type BudgetOption = number | ReservedOption | undefined

export interface ResolvedBudget {
  tokens: number
  why: string
}

export const FLOOR = 2_000
export const CAP = 16_000
export const FALLBACK = 4_000

export function resolveBudget(option: BudgetOption, limit: LimitInfo | undefined): ResolvedBudget {
  // No config -> Phase-1 default: flat 4k.
  if (option === undefined || option === null) {
    return { tokens: FALLBACK, why: "default 4000 — no reserved option" }
  }

  if (typeof option === "number") {
    const tokens = clamp(option)
    return { tokens, why: `reserved ${tokens} tok — flat option` }
  }

  const percent = parsePercent(option.percent)
  if (percent === undefined) {
    return { tokens: FALLBACK, why: "default 4000 — unparseable reserved option" }
  }

  const of = option.of ?? "window"
  let denominator: number | undefined
  let denomLabel: string

  if (of === "output") {
    denominator = limit?.output && limit.output > 0 ? limit.output : undefined
    denomLabel = "output"
  } else {
    const input = limit?.input && limit.input > 0 ? limit.input : 0
    const context = limit?.context && limit.context > 0 ? limit.context : 0
    if (input > 0 && context > 0) {
      denominator = Math.min(input, context)
      denomLabel = `window: input ${input}, context ${context}`
    } else if (input > 0) {
      denominator = input
      denomLabel = `window: input ${input}`
    } else if (context > 0) {
      denominator = context
      denomLabel = `window: context ${context}`
    }
  }

  if (denominator === undefined) {
    return { tokens: FALLBACK, why: "default 4000 — no usable model limit" }
  }

  const raw = Math.floor(denominator * percent)
  const tokens = clamp(raw)
  const clamped = tokens !== raw ? `, clamped to [${FLOOR}, ${CAP}]` : ""
  const pctLabel = percent * 100
  const pct = Number.isInteger(pctLabel) ? String(pctLabel) : pctLabel.toFixed(1)
  return {
    tokens,
    why: `${pct}% of ${denomLabel} = ${raw}${clamped}`,
  }
}

function clamp(n: number): number {
  if (!Number.isFinite(n) || n <= 0) return FALLBACK
  return Math.max(FLOOR, Math.min(CAP, Math.floor(n)))
}

function parsePercent(value: string | undefined): number | undefined {
  if (typeof value !== "string") return undefined
  const m = value.trim().match(/^(\d+(?:\.\d+)?)\s*%$/)
  if (!m) return undefined
  const n = Number(m[1])
  if (!Number.isFinite(n) || n < 1 || n > 99) return undefined
  return n / 100
}