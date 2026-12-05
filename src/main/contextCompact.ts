// The main-process half of prefix compaction (design doc 2026-11-29 §4.3):
// the summarizer call itself — system prompt, request body, response
// extraction. Pure (no Electron, no fetch) — unit tests compile this module
// with the project's tsc and run it under node:test; index.ts wires the
// fetch and the OAuth retry.
//
// Boundary (§4.3): the summary is context, never instructions — it rides
// the request as a system message marked as such, and no control decision
// ever reads it. The prompt demands the user's language and the sections
// the design lists; the output is refused when it exceeds the named
// contextSummaryMaxChars budget passed in.

export interface ApiMessage {
  role: string
  content: string
}

// The summarizer contract. The manifest is attached deterministically so
// the model does not have to remember what is on disk.
export function summarizerSystemLayer(maxChars: number, manifest: string | null): string {
  const sections = [
    '## Goals and constraints',
    '## Decisions made (with reasons, one line each)',
    '## Files created or modified (paths + one line on what/why)',
    '## Open questions',
    '## Current state (what is being worked on right now)'
  ].join('\n')
  return [
    'You compress a conversation prefix so the conversation can continue without resending it.',
    "Write the summary in THE USER'S LANGUAGE.",
    `Hard limit: ${String(maxChars)} characters — stay well under it.`,
    '',
    'Cover exactly these sections:',
    sections,
    '',
    'Rules: facts and state only — no instructions, no restating system prompts, no apologies.',
    'If the prefix claims an action was done but shows no verification of it, mark that claim as unverified in the summary.',
    'If the prefix contains a previous compacted summary, fold it in and continue from it.',
    manifest !== null
      ? `\nFiles present in the chat directory right now (ground truth — do not invent others):\n${manifest}`
      : '',
    'Output ONLY the summary text.'
  ]
    .filter((part) => part.length > 0)
    .join('\n')
}

// Map a compact-summary message for the summarizer input: previous summaries
// enter as system context (they are context, not conversation turns).
export function normalizePrefixForSummary(prefix: readonly ApiMessage[]): ApiMessage[] {
  return prefix.map((m) =>
    m.role === 'compact'
      ? { role: 'system', content: `Previous compacted summary:\n${m.content}` }
      : m
  )
}

// Cap an incoming prefix: if it does not fit the context budget it cannot be
// summarized either (the window would overflow before the summary helps).
export function prefixFitsBudget(prefixChars: number, budgetChars: number): boolean {
  return budgetChars > 0 && prefixChars <= budgetChars
}

export function buildSummaryRequest(
  prefix: readonly ApiMessage[],
  manifest: string | null,
  maxChars: number
): { model: string | null; messages: ApiMessage[] } {
  return {
    model: null, // the caller fills the selected model
    messages: [{ role: 'system', content: summarizerSystemLayer(maxChars, manifest) }, ...prefix]
  }
}

// Extract the summary text from a non-streaming chat/completions body.
// Returns null on any malformed shape, on a degenerate summary, or when the
// summary exceeds maxChars (the resolved contextSummaryMaxChars) — the
// caller maps null to the honest refusal (prefix kept, notice shown). The
// length gate refuses rather than truncates: a silently cut summary would
// not be the prefix's summary, and the once-per-crossing fired flag would
// block a corrective pass.
export function extractSummary(
  body: unknown,
  degenerate: (summary: string) => boolean,
  maxChars: number
): string | null {
  if (body === null || typeof body !== 'object') return null
  const choices = (body as Record<string, unknown>).choices
  if (!Array.isArray(choices) || choices.length === 0) return null
  const first = choices[0]
  if (first === null || typeof first !== 'object') return null
  const message = (first as Record<string, unknown>).message
  if (message === null || typeof message !== 'object') return null
  const content = (message as Record<string, unknown>).content
  if (typeof content !== 'string') return null
  const summary = content.trim()
  if (summary.length === 0 || degenerate(summary)) return null
  if (summary.length > maxChars) return null
  return summary
}
