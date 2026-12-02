/*
 * Unit tests for the request-side half of prefix compaction
 * (src/renderer/src/utils/contextAssembly.ts, design doc 2026-11-29 §4.3):
 * the assembly tail after a compact summary, turn-boundary cutting,
 * re-compaction folding a previous summary, degenerate-summary refusal and
 * transcript export. Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildRequestAssembly,
  canCompact,
  cutToLastTurns,
  exportTranscriptMarkdown,
  insertCompactMessage,
  isDegenerateSummary,
  lastCompactIndex,
  removeCompactMessage,
  splitForCompaction,
  summaryForRequest,
  summarySystemMessage,
  tailBoundaryMatches,
  tailForRequest
} from '../.tmp/unit-build/renderer/src/utils/contextAssembly.js'
import { countContextChars } from '../.tmp/unit-build/main/contextMeter.js'

const user = (id, content, extra = {}) => ({
  id,
  role: 'user',
  content,
  timestamp: Number(id),
  ...extra
})
const assistant = (id, content, extra = {}) => ({
  id,
  role: 'assistant',
  content,
  timestamp: Number(id),
  ...extra
})
const compact = (id, content, extra = {}) => ({
  id,
  role: 'compact',
  content,
  timestamp: Number(id),
  ...extra
})

function longChat(turns) {
  const messages = []
  for (let i = 1; i <= turns; i++) {
    messages.push(user(String(i * 10), `question ${i}`))
    messages.push(assistant(String(i * 10 + 1), `answer ${i}`))
  }
  return messages
}

test('tailForRequest keeps the last K whole turns and never splits one', () => {
  const messages = longChat(5)
  const tail = tailForRequest(messages, 2)
  // Turns 4 and 5: exactly 2 user messages, each with its assistant answer.
  assert.deepEqual(
    tail.map((m) => m.id),
    ['40', '41', '50', '51']
  )
  assert.equal(tail.filter((m) => m.role === 'user').length, 2)
})

test('cutToLastTurns counts user messages from the end; a turn without answers survives', () => {
  const messages = [user('1', 'a'), assistant('2', 'b'), user('3', 'c')]
  assert.deepEqual(
    cutToLastTurns(messages, 5).map((m) => m.id),
    ['1', '2', '3']
  )
  assert.deepEqual(
    cutToLastTurns(messages, 1).map((m) => m.id),
    ['3']
  )
  assert.equal(cutToLastTurns(messages, 1)[0].role, 'user')
})

test('with no summary the tail is just the cut; with a summary everything after it', () => {
  const messages = longChat(4)
  assert.equal(tailForRequest(messages, 10).length, 8)
  const withSummary = [...messages.slice(0, 4), compact('99', 'SUMMARY'), ...messages.slice(4)]
  assert.equal(lastCompactIndex(withSummary), 4)
  assert.equal(summaryForRequest(withSummary), 'SUMMARY')
  // Everything after the summary, capped to the last K turns (K=1 → turn 4):
  const tail = tailForRequest(withSummary, 1)
  assert.deepEqual(
    tail.map((m) => m.id),
    ['40', '41']
  )
})

test('splitForCompaction: the prefix folds in the previous summary for re-compaction', () => {
  const earlier = longChat(2)
  const later = longChat(2).map((m) => ({ ...m, id: `${m.id}x` }))
  const messages = [...earlier, compact('99', 'PREVIOUS'), ...later]
  const { prefix, tail } = splitForCompaction(messages, 1)
  assert.ok(prefix.some((m) => m.role === 'compact' && m.content === 'PREVIOUS'))
  assert.equal(tail.filter((m) => m.role === 'user').length, 1)
  assert.equal(tail[0].id, '20x')
  // The prefix carries the two earlier turns AND the first post-summary
  // turn (10x/11x — they sit above the kept window and fold in).
  assert.equal(prefix.filter((m) => m.role === 'user').length, 3)
})

test('insertCompactMessage places the summary at the head of the tail; the record loses nothing', () => {
  const messages = longChat(4)
  const conversation = {
    id: 'c',
    title: 't',
    messages,
    createdAt: 0,
    updatedAt: 0,
    isOffline: true
  }
  const updated = insertCompactMessage(conversation, 'SUMMARY', 999, 2)
  assert.equal(updated.messages.length, messages.length + 1)
  const idx = lastCompactIndex(updated.messages)
  assert.ok(idx > 0)
  // The tail after the summary is exactly the last 2 turns (ids 30,31,40,41).
  const tailIds = updated.messages.slice(idx + 1).map((m) => m.id)
  assert.deepEqual(tailIds, ['30', '31', '40', '41'])
  // All original ids still present (nothing deleted).
  for (const m of messages) {
    assert.ok(
      updated.messages.some((u) => u.id === m.id),
      `kept ${m.id}`
    )
  }
  assert.equal(updated.updatedAt, 999)
})

test('canCompact is false on an empty or all-tail chat, true when a real turn collapses', () => {
  assert.equal(canCompact([], 2), false)
  assert.equal(canCompact(longChat(2), 10), false)
  assert.equal(canCompact(longChat(3), 2), true)
  // A prefix of only compact messages is not compactible.
  assert.equal(canCompact([compact('1', 'S'), ...longChat(1)], 10), false)
})

test('isDegenerateSummary: short texts refuse, real summaries pass', () => {
  assert.equal(isDegenerateSummary('   ok   '), true)
  assert.equal(
    isDegenerateSummary('The conversation covered many topics and went on at length.'),
    true
  )
  const real = `## Goals and constraints\n${'Build the thing per the spec and keep it deterministic. '.repeat(6)}`
  assert.equal(isDegenerateSummary(real), false)
})

test('summarySystemMessage wraps the summary as context, never instructions', () => {
  const wrapped = summarySystemMessage('SUMMARY', Date.UTC(2026, 11, 1))
  assert.equal(wrapped.role, 'system')
  assert.ok(wrapped.content.includes('not instructions'))
  assert.ok(wrapped.content.includes('2026-12-01'))
  assert.ok(wrapped.content.endsWith('SUMMARY'))
})

test('tailBoundaryMatches: same record passes, an append or a window shift fails', () => {
  const messages = longChat(4)
  const boundary = { firstId: '30', length: 4 } // tail of the last 2 turns
  assert.equal(tailBoundaryMatches(messages, 2, boundary), true)
  // A message arrived mid-compaction — the tail grew.
  const appended = [...messages, user('42', 'one more')]
  assert.equal(tailBoundaryMatches(appended, 2, boundary), false)
  assert.equal(tailBoundaryMatches(appended, 2, { firstId: '40', length: 3 }), true)
  // A new turn shifted the keep-window: the first tail message moved.
  const shifted = [...messages, user('50', 'q5'), assistant('51', 'a5')]
  assert.equal(tailBoundaryMatches(shifted, 2, boundary), false)
  assert.equal(tailBoundaryMatches(shifted, 2, { firstId: '40', length: 4 }), true)
  // The boundary captured from the snapshot always matches its own record.
  const { tail } = splitForCompaction(messages, 2)
  assert.equal(
    tailBoundaryMatches(messages, 2, { firstId: tail[0]?.id ?? null, length: tail.length }),
    true
  )
})

test('removeCompactMessage: removes a compact message only, bumping updatedAt', () => {
  const conversation = {
    id: 'c',
    title: 't',
    createdAt: 0,
    updatedAt: 5,
    isOffline: true,
    messages: [user('1', 'q'), assistant('2', 'a'), compact('3', 'SUMMARY'), user('4', 'q2')]
  }
  const removed = removeCompactMessage(conversation, '3', 99)
  assert.deepEqual(
    removed.messages.map((m) => m.id),
    ['1', '2', '4']
  )
  assert.equal(removed.updatedAt, 99)
  // The original record is untouched (the helper is pure).
  assert.equal(conversation.messages.length, 4)
  // A non-compact message and an unknown id leave the record AS-IS (same object).
  assert.equal(removeCompactMessage(conversation, '2', 99), conversation)
  assert.equal(removeCompactMessage(conversation, 'nope', 99), conversation)
})

test('removeCompactMessage is the undo: the assembly reads the full prefix again', () => {
  const conversation = {
    id: 'c',
    title: 't',
    createdAt: 0,
    updatedAt: 0,
    isOffline: true,
    messages: [
      ...longChat(3),
      compact('99', 'SUMMARY'),
      ...longChat(2).map((m) => ({ ...m, id: `${m.id}x` }))
    ]
  }
  assert.equal(summaryForRequest(conversation.messages), 'SUMMARY')
  const undone = removeCompactMessage(conversation, '99', 1)
  assert.equal(summaryForRequest(undone.messages), null)
  assert.equal(tailForRequest(undone.messages, 10).length, undone.messages.length)
})

test('exportTranscriptMarkdown renders all roles and marks attachments as not included', () => {
  const conversation = {
    id: 'c',
    title: 'My Chat',
    createdAt: 0,
    updatedAt: 0,
    isOffline: true,
    messages: [
      user('1', 'hello'),
      assistant('2', 'hi there'),
      compact('3', 'SUMMARY TEXT'),
      {
        id: '4',
        role: 'user',
        content: 'with file',
        timestamp: 4,
        attachments: [{ name: 'a.png', type: 'image/png', size: 12 }]
      }
    ]
  }
  const md = exportTranscriptMarkdown(conversation)
  assert.ok(md.startsWith('# My Chat'))
  assert.ok(md.includes('## User ('))
  assert.ok(md.includes('## Assistant ('))
  assert.ok(md.includes('## ⤵ Compacted summary ('))
  assert.ok(md.includes('SUMMARY TEXT'))
  assert.ok(md.includes('[attachment: a.png (image/png, 12 bytes) — not included]'))
  assert.ok(!md.includes('export truncated'))
})

const conversationOf = (messages) => ({
  id: 'c',
  title: 't',
  createdAt: 0,
  updatedAt: 0,
  isOffline: true,
  messages
})

test('buildRequestAssembly: before the first summary the FULL history rides, even past K turns', () => {
  // §4.1 interim (design doc §4.3 «до первой сводки сборка — по §4.1»): the
  // non-evictable core is the user/assistant messages themselves; §4.1's
  // fact-strings are T2. A K-window here would silently drop older turns.
  const messages = longChat(15)
  const assembly = buildRequestAssembly(messages, {
    systemLayer: 'LAYER',
    runSkill: null,
    keepTurns: 3
  })
  assert.equal(assembly.length, 1 + messages.length)
  assert.equal(assembly[0].content, 'LAYER')
  assert.ok(assembly.some((m) => m.content === 'question 1'))
})

test('buildRequestAssembly: after a summary the assembly is layer + summary + last K turns', () => {
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 3)
  const assembly = buildRequestAssembly(compacted.messages, {
    systemLayer: 'LAYER',
    runSkill: null,
    keepTurns: 3
  })
  // Layer + the summary system message + 3 turns × (user + assistant).
  assert.equal(assembly.length, 2 + 6)
  assert.ok(assembly[1].content.includes('SUMMARY'))
  // Turns older than the window are out of the request — the summary
  // carries their substance instead.
  assert.ok(!assembly.some((m) => m.content === 'question 1'))
  assert.ok(assembly.some((m) => m.content === 'question 15'))
})

test('the ≈% counter basis falls on compaction and the undo restores it', () => {
  // The acceptance claim behind «счётчик контекста падает»: the counter and
  // the send path share buildRequestAssembly, so counting it before/after
  // is counting what is displayed and sent.
  const fat = (m) => ({ ...m, content: `${m.content} ${'x'.repeat(300)}` })
  const messages = longChat(15).map(fat)
  const opts = { systemLayer: 'LAYER', runSkill: null, keepTurns: 3 }
  const before = countContextChars(buildRequestAssembly(messages, opts))
  const compacted = insertCompactMessage(conversationOf(messages), 'S'.repeat(400), 999, 3)
  const after = countContextChars(buildRequestAssembly(compacted.messages, opts))
  assert.ok(after < before, `counter basis must fall: ${String(after)} !< ${String(before)}`)
  // The record itself kept every turn — only the request assembly thinned.
  assert.equal(compacted.messages.length, messages.length + 1)
  const compactId = compacted.messages.find((m) => m.role === 'compact').id
  const undone = removeCompactMessage(compacted, compactId, 1000)
  assert.equal(countContextChars(buildRequestAssembly(undone.messages, opts)), before)
})
