// Interim context meter (design doc 2026-11-29 §4.1 + §10 T1): a
// deterministic local character counter over the assembled request, with a
// safe refusal at ≥ the named `contextBudgetChars`. Token display uses the
// `chars/4 ≈ tokens` heuristic refined by API-usage autocalibration (sliding
// average of chars per token, clamped to [2; 8]; design doc §4.1 — for
// densely written languages the coefficient converges to the lower bound,
// which is the point of calibrating). The coefficient lives in runtime
// memory and userData — never in the L1 budget overrides. Class-based
// assembly eviction is T2; this module is the transitional gate.
//
// Pure (no Electron, no fs) — persistence is the caller's job (load/save
// via a small userData JSON).

export const CHARS_PER_TOKEN_MIN = 2
export const CHARS_PER_TOKEN_MAX = 8
const CALIBRATION_SAMPLES = 10

// Sum of string lengths over message content fields — the honest,
// O(n) measure of what the request carries. Counts what is actually sent:
// system layer, user/assistant messages, tool call/result payloads.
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

// The deterministic send gate: refuse at ≥ 100% of the char budget. The
// measurement is the payload itself plus the constant tool-schema block,
// which the caller passes measured once.
export interface ContextGateInput {
  messagesChars: number
  toolSchemasChars: number
  budgetChars: number
}

export type ContextGateVerdict =
  | { ok: true; ratio: number }
  | { ok: false; ratio: number; budgetChars: number; usedChars: number }

export function gateContext(input: ContextGateInput): ContextGateVerdict {
  const usedChars = input.messagesChars + input.toolSchemasChars
  const ratio = input.budgetChars <= 0 ? 1 : usedChars / input.budgetChars
  if (ratio >= 1) {
    return { ok: false, ratio, budgetChars: input.budgetChars, usedChars }
  }
  return { ok: true, ratio }
}

// Chars-per-token calibration. Samples replace the default one at a time
// (sliding window); the coefficient is clamped to the named bounds.
export class ContextCalibrator {
  private samples: number[] = []
  private current: number

  constructor(initialCharsPerToken = 4) {
    this.current = clampCharsPerToken(initialCharsPerToken)
  }

  get charsPerToken(): number {
    return this.current
  }

  // Feed one API usage observation. `promptChars` is the measured char
  // count of the request we sent; `promptTokens` what the API billed.
  // Zero/negative tokens are ignored (degenerate response).
  observe(promptChars: number, promptTokens: number): number {
    if (promptTokens <= 0 || promptChars <= 0) return this.current
    const sample = clampCharsPerToken(promptChars / promptTokens)
    this.samples.push(sample)
    if (this.samples.length > CALIBRATION_SAMPLES) this.samples.shift()
    const mean = this.samples.reduce((sum, s) => sum + s, 0) / this.samples.length
    this.current = clampCharsPerToken(mean)
    return this.current
  }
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
