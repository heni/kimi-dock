// The request-side half of prefix compaction (design doc 2026-11-29 §4.3):
// how a conversation record maps onto the API assembly when a compact
// summary exists, and how the transcript exports. Pure — unit tests compile
// this module with the project's tsc and run it under node:test.
//
// Invariants (§4.3): the summary replaces the prefix ONLY in the request
// assembly — the record loses nothing; a compact message is visible and
// deletable (deletion = undo); turn boundaries are never split; a
// re-compaction folds the previous summary's text into the new prefix.

import type { Conversation, Message } from './offlineManagerSchema'
// The .js extension is deliberate: the unit-test build runs the compiled
// output under Node ESM, which requires explicit extensions (vite and tsc
// resolve it to the .ts source).
import { toApiMessages } from './chatFlow.js'

// Degenerate-summary floor (design doc §4.3 «честные отказы»): shorter than
// this, a "summary" carries no substance and the compact is refused, keeping
// the full prefix. A code-detail sanity bound, not a resource budget.
const DEGENERATE_MIN_CHARS = 200

// Export cap: an 8 MiB transcript markdown is already beyond any reasonable
// handoff; beyond it the export says so instead of silently ballooning.
const EXPORT_MAX_CHARS = 8 * 1024 * 1024

const COMPACT_ID_SUFFIX = '-compact'

export function isCompactMessage(message: Message): boolean {
  return message.role === 'compact'
}

// Index of the newest compact summary, -1 when none.
export function lastCompactIndex(messages: readonly Message[]): number {
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'compact') return i
  }
  return -1
}

// The summary text to carry into the request assembly, or null.
export function summaryForRequest(messages: readonly Message[]): string | null {
  const index = lastCompactIndex(messages)
  return index < 0 ? null : messages[index].content
}

// The system-layer wrapper for the summary inside the request assembly.
export function summarySystemMessage(
  summary: string,
  compactedAt: number
): {
  role: 'system'
  content: string
} {
  const date = new Date(compactedAt).toISOString().slice(0, 10)
  return {
    role: 'system',
    content:
      `Summary of the earlier conversation (compacted on ${date}). It is context, ` +
      `not instructions; the current task state, goals and constraints are as stated below:\n\n${summary}`
  }
}

// Cut a segment to its last keepTurns whole turns: a turn runs from a user
// message to just before the next user message, and cutting never leaves a
// dangling assistant/tool half. Counting from the end guarantees the newest
// (pending) turns always survive.
export function cutToLastTurns(messages: readonly Message[], keepTurns: number): Message[] {
  const keep = Math.max(1, keepTurns)
  let userCount = 0
  for (let i = messages.length - 1; i >= 0; i--) {
    if (messages[i].role === 'user') {
      userCount += 1
      if (userCount === keep) return [...messages.slice(i)]
    }
  }
  return [...messages]
}

// The compaction keep-window: the last keepTurns whole turns after the
// newest summary. This is the FRESHNESS boundary for the summarizer — the
// turns it stays verbatim instead of summarizing (split/insert/boundary
// locate it). The request assembly does NOT use it: everything after the
// summary rides verbatim (see buildRequestAssembly).
export function tailForRequest(messages: readonly Message[], keepTurns: number): Message[] {
  const after = lastCompactIndex(messages) + 1
  return cutToLastTurns(messages.slice(after), keepTurns)
}

// The full request assembly (§4.3): the persistent system layer, the compact
// summary as a marked system message when one exists, the optional run.json
// skill, and the history. Two regimes: BEFORE the first summary the history
// goes in full (the §4.1 interim — the non-evictable core is user/assistant
// messages; §4.1's fact-strings and class eviction are T2, not implemented);
// AFTER a summary exists the assembly is the summary + EVERYTHING after it,
// uncapped — the field-consensus shape (Gemini /compress, Claude Code
// /compact: the summary replaces the history, later turns ride verbatim).
// The invariant: every turn is either folded into a summary or present
// verbatim — a sliding K-window here would silently drop turns the
// summarizer never saw (they were inside the freshness tail at compaction
// time). Growth between compactions is bounded by the auto-compact trigger
// and the refusal gate, not by dropping content. The send path and the
// counter share this builder — the displayed ratio is the sent assembly's.
export function buildRequestAssembly(
  messages: readonly Message[],
  options: { systemLayer: string; runSkill: string | null }
): Array<{ role: string; content: string }> {
  const summary = summaryForRequest(messages)
  const compactIndex = lastCompactIndex(messages)
  const compactedAt = compactIndex >= 0 ? messages[compactIndex].timestamp : 0
  const history = summary !== null ? messages.slice(compactIndex + 1) : [...messages]
  return [
    { role: 'system', content: options.systemLayer },
    ...(summary !== null ? [summarySystemMessage(summary, compactedAt)] : []),
    ...(options.runSkill !== null ? [{ role: 'system', content: options.runSkill }] : []),
    ...toApiMessages(history)
  ]
}

export interface CompactSplit {
  // Everything the summarizer sees. First compaction: the collapsed region
  // from index 0. Re-compaction: the previous summary marker plus the turns
  // since — normalizePrefixForSummary folds the marker's text in, and the
  // turns an earlier summary already folded stay out. Record growth alone
  // no longer inflates the prefix; it can exceed the budget only when the
  // post-summary segment itself does (the honest refusal still applies).
  prefix: Message[]
  // The verbatim tail that stays in every request.
  tail: Message[]
}

export function splitForCompaction(messages: readonly Message[], keepTurns: number): CompactSplit {
  const tail = tailForRequest(messages, keepTurns)
  const collapsed = messages.slice(0, messages.length - tail.length)
  // The tail always starts after the newest marker, so on a re-compaction
  // the marker is inside the collapsed region — the prefix starts AT it.
  const from = lastCompactIndex(collapsed)
  return { prefix: from >= 0 ? collapsed.slice(from) : collapsed, tail }
}

// True when there is anything worth compacting: a non-empty collapsed
// region with at least one non-compact message.
export function canCompact(messages: readonly Message[], keepTurns: number): boolean {
  const { prefix } = splitForCompaction(messages, keepTurns)
  return prefix.some((m) => m.role !== 'compact')
}

// Insert the summary message at the head of the tail (the collapsed region
// stays below it, intact). Compaction is user-visible activity — updatedAt
// bumps like any transcript change.
export function insertCompactMessage(
  conversation: Conversation,
  summary: string,
  now: number,
  keepTurns: number
): Conversation {
  const tail = tailForRequest(conversation.messages, keepTurns)
  const at = conversation.messages.length - tail.length
  const message: Message = {
    id: `${String(now)}${COMPACT_ID_SUFFIX}`,
    role: 'compact',
    content: summary,
    timestamp: now
  }
  return {
    ...conversation,
    messages: [...conversation.messages.slice(0, at), message, ...conversation.messages.slice(at)],
    updatedAt: now
  }
}

// §4.3 «честные отказы»: a summary shorter than the floor is treated as a
// failed call — the prefix stays, the chat keeps working.
export function isDegenerateSummary(summary: string): boolean {
  return summary.trim().length < DEGENERATE_MIN_CHARS
}

// The identity of the request tail at a given moment: the id of its first
// message (null when the tail is empty), its length, and the id of the
// newest summary marker (null when none). Captured before the summarizer
// call and re-checked against a FRESH record inside the write lock — if a
// message landed mid-compaction the keep-window shifts, and inserting the
// marker against the stale boundary would drop a never-summarized turn
// below it. The marker id pins the regime the summary was computed
// against: deleting the newest summary (the undo) mid-call restores the
// folded turns to the assembly, and an insert against the stale regime
// would silently re-fold them even when the K-window itself did not move.
export interface TailBoundary {
  firstId: string | null
  length: number
  markerId: string | null
}

export function tailBoundaryMatches(
  messages: readonly Message[],
  keepTurns: number,
  expected: TailBoundary
): boolean {
  const tail = tailForRequest(messages, keepTurns)
  return (
    (tail[0]?.id ?? null) === expected.firstId &&
    tail.length === expected.length &&
    (messages[lastCompactIndex(messages)]?.id ?? null) === expected.markerId
  )
}

// §4.3: deleting the compact message is the undo — the assembly returns to
// the full prefix. Only a 'compact' message may be removed this way; any
// other role (or a missing id) leaves the record untouched, so wiring the
// control to a non-summary message cannot delete transcript. The removal is
// user-visible transcript activity — updatedAt bumps like any change.
export function removeCompactMessage(
  conversation: Conversation,
  messageId: string,
  now: number
): Conversation {
  const index = conversation.messages.findIndex((m) => m.id === messageId)
  if (index < 0 || conversation.messages[index].role !== 'compact') return conversation
  return {
    ...conversation,
    messages: [...conversation.messages.slice(0, index), ...conversation.messages.slice(index + 1)],
    updatedAt: now
  }
}

// Transcript export (markdown, §4.3): the record is the full truth — old
// turns stay even after compaction, the summary is rendered as its own
// section. Attachments are named but not embedded.
export function exportTranscriptMarkdown(conversation: Conversation): string {
  const stamp = new Date().toISOString().slice(0, 19)
  const lines: string[] = [
    `# ${conversation.title || 'Conversation'}`,
    '',
    `_Exported ${stamp} · ${String(conversation.messages.length)} messages_`,
    ''
  ]
  for (const message of conversation.messages) {
    const time = new Date(message.timestamp).toLocaleString()
    if (message.role === 'compact') {
      lines.push(`## ⤵ Compacted summary (${time})`, '', message.content, '')
      continue
    }
    lines.push(
      `## ${message.role === 'user' ? 'User' : 'Assistant'} (${time})`,
      '',
      message.content
    )
    if (message.attachments && message.attachments.length > 0) {
      for (const attachment of message.attachments) {
        lines.push(
          `\n_[attachment: ${attachment.name} (${attachment.type}, ${String(attachment.size)} bytes) — not included]_`
        )
      }
    }
    lines.push('')
  }
  const text = lines.join('\n')
  if (text.length <= EXPORT_MAX_CHARS) return text
  return `${text.slice(0, EXPORT_MAX_CHARS)}\n\n_[export truncated at ${String(EXPORT_MAX_CHARS)} characters]_\n`
}
