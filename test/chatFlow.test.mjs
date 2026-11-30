/*
 * Unit tests for the offline-chat send-flow transformations.
 * Run: npm run test:unit
 *
 * These cover the logic the serial send queue relies on: messages enter as
 * 'pending', the request body carries each message exactly once, and a reply
 * marks exactly the messages that were sent — the regression behind "already
 * answered messages are re-sent" is pinned by the interleaved scenario.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  appendUserMessage,
  applyAssistantReply,
  markSentSynced,
  markSyncing,
  mergeSteerContents,
  pendingUserMessages,
  revertToPending,
  runHelpPassInfo,
  settleInterruptedTurn,
  settleTurnOutcome,
  toApiMessages
} from '../.tmp/unit-build/renderer/src/utils/chatFlow.js'

const emptyConversation = {
  id: 'conv-1',
  title: '',
  messages: [],
  createdAt: 100,
  updatedAt: 100,
  isOffline: true
}

test('appendUserMessage queues the message as pending with queuedAt', () => {
  const conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'hello', now: 200 })
  assert.equal(conv.messages.length, 1)
  const [message] = conv.messages
  assert.equal(message.role, 'user')
  assert.equal(message.syncStatus, 'pending')
  assert.equal(message.queuedAt, 200)
  assert.equal(message.timestamp, 200)
  assert.equal(conv.updatedAt, 200)
})

test('appendUserMessage titles a fresh conversation from the first message', () => {
  const long = 'x'.repeat(80)
  const conv = appendUserMessage(emptyConversation, { id: 'm1', content: long, now: 200 })
  assert.equal(conv.title, 'x'.repeat(50))
  const titled = appendUserMessage(conv, { id: 'm2', content: 'second', now: 300 })
  assert.equal(titled.title, 'x'.repeat(50))
})

test('appendUserMessage carries the runHelp marker when given', () => {
  const conv = appendUserMessage(emptyConversation, {
    id: 'm1',
    content: 'trigger',
    now: 200,
    runHelp: { chatId: 'chat-7' }
  })
  assert.deepEqual(conv.messages[0].runHelp, { chatId: 'chat-7' })
  const plain = appendUserMessage(conv, { id: 'm2', content: 'follow-up', now: 300 })
  assert.equal(plain.messages[1].runHelp, undefined)
})

test('toApiMessages carries each message exactly once, role/content only', () => {
  const conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'hello', now: 200 })
  const api = toApiMessages(conv.messages)
  assert.deepEqual(api, [{ role: 'user', content: 'hello' }])
  assert.deepEqual(Object.keys(api[0]).sort(), ['content', 'role'])
})

test('pendingUserMessages returns only undelivered user messages, in order', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = applyAssistantReply(conv, ['m1'], { id: 'r1', content: 'A', now: 300 })
  conv = appendUserMessage(conv, { id: 'm2', content: 'b', now: 400 })
  assert.deepEqual(
    pendingUserMessages(conv).map((m) => m.id),
    ['m2']
  )
})

test('applyAssistantReply marks exactly the sent messages and appends one reply', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = applyAssistantReply(conv, ['m1'], { id: 'r1', content: 'A', now: 300 })
  const [sent, reply] = conv.messages
  assert.equal(sent.syncStatus, 'synced')
  assert.equal(sent.syncedAt, 300)
  assert.equal(reply.role, 'assistant')
  assert.equal(reply.content, 'A')
  assert.equal(reply.syncStatus, undefined)
  assert.equal(conv.isOffline, false)
  assert.equal(conv.updatedAt, 300)
})

test('a message queued while a request is in flight is neither lost nor re-sent', () => {
  // Pass 1 reads the record and sends m1.
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  const sentIds = pendingUserMessages(conv).map((m) => m.id)

  // While the request is in flight the user queues m2 (fresh read + append).
  conv = appendUserMessage(conv, { id: 'm2', content: 'b', now: 250 })

  // The reply to pass 1 is applied to the fresh record: m1 synced, m2 stays
  // pending, nothing is duplicated or overwritten.
  conv = applyAssistantReply(conv, sentIds, { id: 'r1', content: 'A', now: 300 })
  assert.deepEqual(
    conv.messages.map((m) => [m.id, m.role, m.syncStatus ?? 'synced']),
    [
      ['m1', 'user', 'synced'],
      ['m2', 'user', 'pending'],
      ['r1', 'assistant', 'synced']
    ]
  )

  // Pass 2 sends the full history once and only m2 remains to be marked.
  const api = toApiMessages(conv.messages)
  assert.deepEqual(
    api.map((m) => m.content),
    ['a', 'b', 'A']
  )
  assert.deepEqual(
    pendingUserMessages(conv).map((m) => m.id),
    ['m2']
  )
})

test('markSentSynced marks exactly the sent messages and appends no reply', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = appendUserMessage(conv, { id: 'm2', content: 'b', now: 250 })
  conv = markSentSynced(conv, ['m1'], 300)
  const [m1, m2] = conv.messages
  assert.equal(conv.messages.length, 2)
  assert.equal(m1.syncStatus, 'synced')
  assert.equal(m1.syncedAt, 300)
  assert.equal(m2.syncStatus, 'pending')
  assert.equal(conv.isOffline, false)
  assert.equal(conv.updatedAt, 300)
})

test('markSentSynced ignores assistant ids in the sent set', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = applyAssistantReply(conv, ['m1'], { id: 'r1', content: 'A', now: 300 })
  conv = appendUserMessage(conv, { id: 'm2', content: 'b', now: 400 })
  conv = markSentSynced(conv, ['r1', 'm2'], 500)
  const reply = conv.messages.find((m) => m.id === 'r1')
  const m2 = conv.messages.find((m) => m.id === 'm2')
  assert.equal(reply.syncStatus, undefined)
  assert.equal(m2.syncStatus, 'synced')
})

test('runHelpPassInfo: no marker → no tools', () => {
  const conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'hi', now: 200 })
  assert.deepEqual(runHelpPassInfo(conv.messages), { toolsChatId: undefined })
})

test('runHelpPassInfo: trigger present → tools (the skill rides every such pass)', () => {
  const conv = appendUserMessage(emptyConversation, {
    id: 'm1',
    content: 'trigger',
    now: 200,
    runHelp: { chatId: 'chat-7' }
  })
  assert.deepEqual(runHelpPassInfo(conv.messages), { toolsChatId: 'chat-7' })
})

test('runHelpPassInfo: delivered trigger → tools on the follow-up pass too', () => {
  let conv = appendUserMessage(emptyConversation, {
    id: 'm1',
    content: 'trigger',
    now: 200,
    runHelp: { chatId: 'chat-7' }
  })
  conv = applyAssistantReply(conv, ['m1'], { id: 'r1', content: 'A', now: 300 })
  conv = appendUserMessage(conv, { id: 'm2', content: 'follow-up', now: 400 })
  assert.deepEqual(runHelpPassInfo(conv.messages), { toolsChatId: 'chat-7' })
})

test('runHelpPassInfo: the last marker wins when several triggers exist', () => {
  let conv = appendUserMessage(emptyConversation, {
    id: 'm1',
    content: 'first',
    now: 200,
    runHelp: { chatId: 'chat-7' }
  })
  conv = appendUserMessage(conv, {
    id: 'm2',
    content: 'second',
    now: 300,
    runHelp: { chatId: 'chat-9' }
  })
  assert.equal(runHelpPassInfo(conv.messages).toolsChatId, 'chat-9')
})

// --- turn lifecycle: dispatch → steering → settle, and the crash sweep -----

test('markSyncing moves exactly the dispatched messages pending → syncing', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = appendUserMessage(conv, { id: 'm2', content: 'b', now: 250 })
  conv = markSyncing(conv, ['m1'])
  assert.deepEqual(
    conv.messages.map((m) => [m.id, m.syncStatus]),
    [
      ['m1', 'syncing'],
      ['m2', 'pending']
    ]
  )
  // Non-existent ids and assistant messages are untouched.
  conv = applyAssistantReply(conv, ['m1'], { id: 'r1', content: 'A', now: 300 })
  const after = markSyncing(conv, ['r1', 'nope'])
  assert.equal(after.messages.find((m) => m.id === 'r1').syncStatus, undefined)
})

test('revertToPending returns aborted-before-dispatch messages to the queue', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = markSyncing(conv, ['m1'])
  conv = revertToPending(conv, ['m1'])
  const [m1] = conv.messages
  assert.equal(m1.syncStatus, 'pending')
  assert.equal('syncedAt' in m1, false)
})

test('settleTurnOutcome: sent + consumed steering synced, unconsumed back to pending', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = markSyncing(conv, ['m1'])
  // Two steering blocks were pushed mid-turn; the turn consumed the first.
  conv = appendUserMessage(conv, { id: 's1', content: 'actually X', now: 250 })
  conv = appendUserMessage(conv, { id: 's2', content: 'and also Y', now: 260 })
  conv = markSyncing(conv, ['s1', 's2'])

  conv = settleTurnOutcome(conv, {
    sentIds: ['m1'],
    consumedSteerIds: ['s1'],
    unconsumedSteerIds: ['s2'],
    reply: { id: 'r1', content: 'A', now: 300 },
    now: 300
  })
  assert.deepEqual(
    conv.messages.map((m) => [m.id, m.syncStatus ?? 'synced']),
    [
      ['m1', 'synced'],
      ['s1', 'synced'],
      ['s2', 'pending'],
      ['r1', 'synced']
    ]
  )
  // The unconsumed steering message keeps its queue position and metadata.
  const s2 = conv.messages.find((m) => m.id === 's2')
  assert.equal(s2.queuedAt, 260)
  assert.equal(conv.isOffline, false)
  assert.equal(conv.updatedAt, 300)
})

test('settleTurnOutcome without a reply closes the turn without appending', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = markSyncing(conv, ['m1'])
  conv = settleTurnOutcome(conv, {
    sentIds: ['m1'],
    consumedSteerIds: [],
    unconsumedSteerIds: [],
    reply: null,
    now: 300
  })
  assert.equal(conv.messages.length, 1)
  assert.equal(conv.messages[0].syncStatus, 'synced')
})

test('mergeSteerContents: trims, drops empties, joins with one blank line', () => {
  assert.equal(mergeSteerContents(['  do X  ', '', '  ']), 'do X')
  assert.equal(mergeSteerContents(['do X', 'and Y']), 'do X\n\nand Y')
})

test('settleInterruptedTurn closes a crashed turn: syncing → synced + one marker', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = markSyncing(conv, ['m1'])
  // A message queued while the crashed turn ran was never sent.
  conv = appendUserMessage(conv, { id: 'm2', content: 'b', now: 250 })

  const settled = settleInterruptedTurn(conv, 3000)
  assert.notEqual(settled, null)
  assert.deepEqual(
    settled.messages.map((m) => [m.id, m.syncStatus ?? 'synced']),
    [
      ['m1', 'synced'],
      ['m2', 'pending'],
      [`${3000}-interrupted`, 'synced']
    ]
  )
  assert.match(settled.messages[2].content, /restarted/)
  assert.equal(settled.messages[2].role, 'assistant')
  assert.equal(settled.updatedAt, 3000)

  // No syncing messages left → nothing to settle (idempotent, no marker spam).
  assert.equal(settleInterruptedTurn(settled, 4000), null)
})

test('settleInterruptedTurn leaves a clean conversation untouched', () => {
  let conv = appendUserMessage(emptyConversation, { id: 'm1', content: 'a', now: 200 })
  conv = applyAssistantReply(conv, ['m1'], { id: 'r1', content: 'A', now: 300 })
  assert.equal(settleInterruptedTurn(conv, 4000), null)
})
