// Send-flow transformations for the offline chat: the pure logic behind the
// per-chat send queues and the turn lifecycle (dispatch → steering → settle,
// and the crash sweep). No React, no IndexedDB — unit tests compile this
// module with the project's tsc and run it under node:test (see npm run
// test:unit).

import type { Conversation, Message } from './offlineManagerSchema'

// A user message enters the conversation as 'pending': queued for delivery,
// it stays so until a request that included it succeeds. updatedAt bumps —
// a new message is user-visible activity.
export function appendUserMessage(
  conversation: Conversation,
  input: { id: string; content: string; now: number; runHelp?: { chatId: string } }
): Conversation {
  const message: Message = {
    id: input.id,
    role: 'user',
    content: input.content,
    timestamp: input.now,
    syncStatus: 'pending',
    queuedAt: input.now,
    ...(input.runHelp !== undefined ? { runHelp: input.runHelp } : {})
  }
  return {
    ...conversation,
    title: conversation.title || input.content.substring(0, 50),
    messages: [...conversation.messages, message],
    updatedAt: input.now
  }
}

// The request body for the coding API: the full history, each message
// exactly once. Roles/content only — the API needs no local fields.
export function toApiMessages(messages: Message[]): Array<{ role: string; content: string }> {
  return messages.map((m) => ({ role: m.role, content: m.content }))
}

// User messages still waiting for delivery, in conversation order.
export function pendingUserMessages(conversation: Conversation): Message[] {
  return conversation.messages.filter((m) => m.role === 'user' && m.syncStatus === 'pending')
}

// Apply the reply to the messages that were actually sent: exactly those are
// marked 'synced'; messages queued while the request was in flight stay
// 'pending' for the next pass. The caller applies this to a fresh read of
// the stored record, so nothing queued mid-flight is overwritten. The reply
// itself carries no syncStatus — it is the delivery, not a queued item.
export function applyAssistantReply(
  conversation: Conversation,
  sentIds: readonly string[],
  input: { id: string; content: string; now: number }
): Conversation {
  const sent = new Set(sentIds)
  const messages = conversation.messages.map((message) =>
    sent.has(message.id) && message.role === 'user'
      ? { ...message, syncStatus: 'synced' as const, syncedAt: input.now }
      : message
  )
  messages.push({
    id: input.id,
    role: 'assistant',
    content: input.content,
    timestamp: input.now
  })
  return { ...conversation, messages, isOffline: false, updatedAt: input.now }
}

// User-stopped stream with no content yet: the sent messages were delivered
// (the request went out and consumed quota), so exactly those are marked
// 'synced' — but there is no reply to append. Same fresh-read discipline as
// applyAssistantReply: the caller applies this to a fresh read of the record.
export function markSentSynced(
  conversation: Conversation,
  sentIds: readonly string[],
  now: number
): Conversation {
  const sent = new Set(sentIds)
  const messages = conversation.messages.map((message) =>
    sent.has(message.id) && message.role === 'user'
      ? { ...message, syncStatus: 'synced' as const, syncedAt: now }
      : message
  )
  return { ...conversation, messages, isOffline: false, updatedAt: now }
}

// AI run-help pass info: a conversation holding a run-help trigger gets the
// tool loop AND the run-help skill on every request (the marker carries the
// tools' chat directory, which for a trigger sent to a fresh chat differs
// from the conversation's own id). The skill is sticky, not one-shot: the
// API is stateless, and the follow-up passes are exactly where its freshness
// rules matter. When several triggers accumulated, the LAST marker wins —
// the latest ✨ expresses the current intent (an Alt+click-minted chat may
// grow its own artifacts and get its own trigger later).
export function runHelpPassInfo(messages: Message[]): {
  toolsChatId: string | undefined
} {
  let toolsChatId: string | undefined
  for (const message of messages) {
    if (message.runHelp) toolsChatId = message.runHelp.chatId
  }
  return { toolsChatId }
}

// --- turn lifecycle (design doc 2026-11-29 §6.2) -----------------------------
// A turn = the user messages one pass dispatches + the whole AI answer. The
// queue persists each stage so a crash never leaves "sent but unknown" text
// looking like "queued, never sent" (and vice versa):
//   pending  → queued, not on the wire yet
//   syncing  → handed to the wire path, outcome not settled (persisted across
//              restarts; the startup sweep closes such turns)
//   synced   → delivered (or deliberately closed by the sweep)

// At dispatch the pass's messages leave 'pending' for 'syncing': if the app
// dies before the outcome settles, the startup sweep can tell them apart
// from merely queued messages — and must not re-send them automatically.
export function markSyncing(conversation: Conversation, ids: readonly string[]): Conversation {
  const inFlight = new Set(ids)
  return {
    ...conversation,
    messages: conversation.messages.map((message) =>
      inFlight.has(message.id) && message.role === 'user'
        ? { ...message, syncStatus: 'syncing' as const }
        : message
    )
  }
}

// The abort-before-dispatch case: nothing reached the wire, so everything
// that was marked 'syncing' goes back to 'pending' (the next pass resends).
export function revertToPending(conversation: Conversation, ids: readonly string[]): Conversation {
  const reverted = new Set(ids)
  return {
    ...conversation,
    messages: conversation.messages.map((message) => {
      if (!reverted.has(message.id) || message.role !== 'user') return message
      const restored = { ...message, syncStatus: 'pending' as const }
      delete restored.syncedAt
      return restored
    })
  }
}

// Settles one turn's outcome in a single write (the caller holds the record
// lock and works on a fresh read): the dispatched messages and the steering
// blocks the turn consumed become 'synced'; steering blocks the turn ended
// before delivering go back to 'pending' — the next pass sends them as a new
// turn (for a tool-less turn the nearest boundary IS the turn's end). A reply
// is appended only when the turn produced content.
export function settleTurnOutcome(
  conversation: Conversation,
  input: {
    sentIds: readonly string[]
    consumedSteerIds: readonly string[]
    unconsumedSteerIds: readonly string[]
    reply: { id: string; content: string; now: number } | null
    now: number
  }
): Conversation {
  let next = markSentSynced(conversation, [...input.sentIds, ...input.consumedSteerIds], input.now)
  if (input.unconsumedSteerIds.length > 0) {
    next = revertToPending(next, input.unconsumedSteerIds)
  }
  if (input.reply) {
    next = {
      ...next,
      messages: [
        ...next.messages,
        {
          id: input.reply.id,
          role: 'assistant' as const,
          content: input.reply.content,
          timestamp: input.reply.now
        }
      ],
      isOffline: false,
      updatedAt: input.reply.now
    }
  }
  return next
}

// Turn steering (design doc 2026-11-29 §6.2): everything the user queued
// before one tool-call boundary goes to the model as ONE correction block —
// merged here so the wire carries exactly one insertion per boundary.
export function mergeSteerContents(contents: readonly string[]): string {
  return contents
    .map((content) => content.trim())
    .filter((content) => content.length > 0)
    .join('\n\n')
}

// The crash sweep, run once at startup over every conversation. 'syncing'
// messages were dispatched before the previous run died: their requests
// consumed quota and no reply was persisted, so the app deliberately does
// NOT re-send them — they become 'synced' (they stay visible in the
// transcript) and one marker records the interrupted turn. Queued ('pending')
// messages are untouched: they were never sent and remain queued by design.
export function settleInterruptedTurn(
  conversation: Conversation,
  now: number
): Conversation | null {
  const interrupted = conversation.messages.filter((message) => message.syncStatus === 'syncing')
  if (interrupted.length === 0) return null
  const next = markSentSynced(
    conversation,
    interrupted.map((m) => m.id),
    now
  )
  return {
    ...next,
    messages: [
      ...next.messages,
      {
        id: `${now.toString()}-interrupted`,
        role: 'assistant' as const,
        content:
          'Turn interrupted: the app restarted before the reply completed. ' +
          'The message above was sent but no answer came back. Send it again to continue.',
        timestamp: now
      }
    ],
    updatedAt: now
  }
}
