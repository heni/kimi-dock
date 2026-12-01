// The renderer twin of src/main/contextMeter.ts (design doc 2026-11-29
// §4.1): the same deterministic char count and token estimate, run over
// the header's local view of the request assembly. The tsconfig boundary
// keeps the renderer from importing main's module, so the two files mirror
// each other by contract — the main-side gate is the enforcing copy, this
// one only renders the "≈%" counter. Keep the walkers in sync.

export const CHARS_PER_TOKEN_MIN = 2
export const CHARS_PER_TOKEN_MAX = 8

export function countContextChars(messages: readonly unknown[]): number {
  let total = 0
  const walk = (value: unknown): void => {
    if (typeof value === 'string') {
      total += value.length
      return
    }
    if (Array.isArray(value)) {
      for (const item of value) walk(item)
      return
    }
    if (value !== null && typeof value === 'object') {
      for (const item of Object.values(value)) walk(item)
    }
  }
  walk(messages)
  return total
}

export function clampCharsPerToken(value: number): number {
  if (!Number.isFinite(value)) return 4
  return Math.min(CHARS_PER_TOKEN_MAX, Math.max(CHARS_PER_TOKEN_MIN, value))
}

// Display estimate, honest to its approximation sign (design doc §4.1:
// rounding to ~5%).
export function estimateTokens(chars: number, charsPerToken: number): number {
  const coefficient = clampCharsPerToken(charsPerToken)
  return Math.round(chars / coefficient / 50) * 50
}
