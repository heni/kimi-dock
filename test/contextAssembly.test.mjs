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

test('splitForCompaction: re-compaction prefixes from the previous summary, not from index 0', () => {
  const earlier = longChat(2)
  const later = longChat(2).map((m) => ({ ...m, id: `${m.id}x` }))
  const messages = [...earlier, compact('99', 'PREVIOUS'), ...later]
  const { prefix, tail } = splitForCompaction(messages, 1)
  // The prefix STARTS AT the marker — the summarizer gets the previous
  // summary's text plus the turns since…
  assert.equal(prefix[0].role, 'compact')
  assert.equal(prefix[0].content, 'PREVIOUS')
  assert.deepEqual(
    prefix.map((m) => m.id),
    ['99', '10x', '11x']
  )
  // …and the turns the earlier summary already folded stay out — record
  // growth alone no longer inflates the collapsed region.
  assert.ok(!prefix.some((m) => m.id === '10'))
  assert.equal(tail.filter((m) => m.role === 'user').length, 1)
  assert.equal(tail[0].id, '20x')
})

test('splitForCompaction: the first compaction prefixes from index 0', () => {
  const { prefix, tail } = splitForCompaction(longChat(4), 2)
  assert.equal(prefix.length, 4) // the two oldest turns, no marker to start at
  assert.equal(prefix[0].id, '10')
  assert.equal(tail[0].id, '30')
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

test('canCompact is false right after a compaction — nothing new beyond the freshness tail', () => {
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 3)
  assert.equal(canCompact(compacted.messages, 3), false)
  // One more turn and there is something to fold again.
  const grown = [...compacted.messages, ...longChat(1).map((m) => ({ ...m, id: `${m.id}n` }))]
  assert.equal(canCompact(grown, 3), true)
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
  const boundary = { firstId: '30', length: 4, markerId: null } // tail of the last 2 turns
  assert.equal(tailBoundaryMatches(messages, 2, boundary), true)
  // A message arrived mid-compaction — the tail grew.
  const appended = [...messages, user('42', 'one more')]
  assert.equal(tailBoundaryMatches(appended, 2, boundary), false)
  assert.equal(tailBoundaryMatches(appended, 2, { firstId: '40', length: 3, markerId: null }), true)
  // A new turn shifted the keep-window: the first tail message moved.
  const shifted = [...messages, user('50', 'q5'), assistant('51', 'a5')]
  assert.equal(tailBoundaryMatches(shifted, 2, boundary), false)
  assert.equal(tailBoundaryMatches(shifted, 2, { firstId: '40', length: 4, markerId: null }), true)
  // The boundary captured from the snapshot always matches its own record.
  const { tail } = splitForCompaction(messages, 2)
  assert.equal(
    tailBoundaryMatches(messages, 2, {
      firstId: tail[0]?.id ?? null,
      length: tail.length,
      markerId: null
    }),
    true
  )
})

test('tailBoundaryMatches: deleting the newest summary mid-compaction moves the boundary', () => {
  // The undo during a re-compaction: the post-marker segment holds ≥ K
  // turns, so the K-window itself does NOT move — only the marker id pins
  // the regime the in-flight summary was computed against.
  const messages = [
    ...longChat(4),
    compact('99', 'SUMMARY'),
    ...longChat(2).map((m) => ({ ...m, id: `${m.id}x` }))
  ]
  const tail = tailForRequest(messages, 2)
  const boundary = { firstId: tail[0]?.id ?? null, length: tail.length, markerId: '99' }
  assert.equal(tailBoundaryMatches(messages, 2, boundary), true)
  const undone = removeCompactMessage(conversationOf(messages), '99', 1000)
  // Same firstId and length — a window-only check would wave the insert
  // through and re-fold the turns the delete just restored.
  assert.equal(tailBoundaryMatches(undone.messages, 2, boundary), false)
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
    runSkill: null
  })
  assert.equal(assembly.length, 1 + messages.length)
  assert.equal(assembly[0].content, 'LAYER')
  assert.ok(assembly.some((m) => m.content === 'question 1'))
})

test('buildRequestAssembly: after a summary the assembly is layer + summary + EVERYTHING after it', () => {
  // keepTurns=3 is the freshness boundary at compaction time: the summarizer
  // saw turns 1–12, turns 13–15 stayed verbatim. Five new turns arrive after.
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 3)
  const later = [
    ...compacted.messages,
    ...longChat(5).map((m) => ({ ...m, id: `${m.id}n`, content: `${m.content} new` }))
  ]
  const assembly = buildRequestAssembly(later, {
    systemLayer: 'LAYER',
    runSkill: null
  })
  // Layer + the summary system message + (3 freshness + 5 new) turns × 2.
  assert.equal(assembly.length, 2 + 16)
  assert.ok(assembly[1].content.includes('SUMMARY'))
  // Turns folded into the summary are out of the request…
  assert.ok(!assembly.some((m) => m.content === 'question 1'))
  // …and every turn after the summary rides verbatim, uncapped.
  assert.ok(assembly.some((m) => m.content === 'question 15'))
  assert.ok(assembly.some((m) => m.content === 'question 5 new'))
})

test('no blind zone: a freshness-tail turn never falls out of the assembly', () => {
  // The 3.10.6 sliding K-window dropped turns the summarizer never saw (they
  // were inside the freshness tail at compaction time) once K newer turns
  // arrived. The invariant: every turn is either folded into a summary or
  // present verbatim.
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 3)
  const later = [
    ...compacted.messages,
    ...longChat(10).map((m) => ({ ...m, id: `${m.id}n`, content: `${m.content} new` }))
  ]
  const assembly = buildRequestAssembly(later, {
    systemLayer: 'LAYER',
    runSkill: null
  })
  // Turn 13 was in the freshness tail at compaction (not summarized); ten
  // newer turns have arrived since — it must still be in the request.
  assert.ok(assembly.some((m) => m.content === 'question 13'))
})

test('the ≈% counter basis falls on compaction and the undo restores it', () => {
  // The acceptance claim behind «счётчик контекста падает»: the counter and
  // the send path share buildRequestAssembly, so counting it before/after
  // is counting what is displayed and sent.
  const fat = (m) => ({ ...m, content: `${m.content} ${'x'.repeat(300)}` })
  const messages = longChat(15).map(fat)
  const opts = { systemLayer: 'LAYER', runSkill: null }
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

// --- Edge cases of the two-regime assembly (3.10.7) -------------------------

test('edge: an empty chat assembles to just the system layer', () => {
  assert.deepEqual(buildRequestAssembly([], { systemLayer: 'LAYER', runSkill: null }), [
    { role: 'system', content: 'LAYER' }
  ])
  const armed = buildRequestAssembly([], { systemLayer: 'LAYER', runSkill: 'SKILL' })
  assert.deepEqual(armed, [
    { role: 'system', content: 'LAYER' },
    { role: 'system', content: 'SKILL' }
  ])
})

test('edge: canCompact at the exact K boundary — K turns refuse, K+1 compacts', () => {
  // keepTurns=3: three turns are exactly the freshness tail — nothing older
  // exists to summarize.
  assert.equal(canCompact(longChat(3), 3), false)
  assert.equal(canCompact(longChat(4), 3), true)
})

test('edge: the freshness boundary is exact — the turn before it folds, the turn at it stays', () => {
  // 15 turns, keepTurns=3: the summarizer saw turns 1–12; 13–15 are the
  // freshness tail.
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 3)
  const assembly = buildRequestAssembly(compacted.messages, {
    systemLayer: 'LAYER',
    runSkill: null
  })
  assert.ok(!assembly.some((m) => m.content === 'question 12'), 'turn 12 folded into the summary')
  assert.ok(
    assembly.some((m) => m.content === 'question 13'),
    'turn 13 rides verbatim'
  )
})

test('edge: the compact marker never splits a turn — it lands right before a user message', () => {
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 3)
  const idx = compacted.messages.findIndex((m) => m.role === 'compact')
  assert.equal(compacted.messages[idx + 1].role, 'user')
  assert.equal(compacted.messages[idx - 1].role, 'assistant')
})

test('edge: the newest (pending) message is always in the assembly, both regimes', () => {
  const pendingMsg = user('900', 'pending question', { syncStatus: 'pending' })
  const pre = buildRequestAssembly([...longChat(15), pendingMsg], {
    systemLayer: 'LAYER',
    runSkill: null
  })
  assert.ok(pre.some((m) => m.content === 'pending question'))
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 3)
  const post = buildRequestAssembly([...compacted.messages, pendingMsg], {
    systemLayer: 'LAYER',
    runSkill: null
  })
  assert.ok(post.some((m) => m.content === 'pending question'))
})

test('edge: keepTurns=1 keeps only the last turn at compaction; everything after rides', () => {
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 1)
  const grown = [
    ...compacted.messages,
    ...longChat(2).map((m) => ({ ...m, id: `${m.id}n`, content: `${m.content} new` }))
  ]
  const assembly = buildRequestAssembly(grown, { systemLayer: 'LAYER', runSkill: null })
  assert.ok(!assembly.some((m) => m.content === 'question 14'), 'turn 14 folded')
  assert.ok(
    assembly.some((m) => m.content === 'question 15'),
    'the one freshness turn'
  )
  assert.ok(assembly.some((m) => m.content === 'question 2 new'))
})

test('edge: re-compaction — the new summary replaces the old, middle turns fold, later turns ride', () => {
  const first = insertCompactMessage(conversationOf(longChat(15)), 'OLD_SUMMARY', 999, 3)
  const grown = [
    ...first.messages,
    ...longChat(6).map((m) => ({ ...m, id: `${m.id}g`, content: `${m.content} gen2` }))
  ]
  const second = insertCompactMessage(conversationOf(grown), 'NEW_SUMMARY', 2000, 3)
  const assembly = buildRequestAssembly(second.messages, { systemLayer: 'LAYER', runSkill: null })
  // Only the NEW summary rides…
  assert.ok(assembly.some((m) => m.content.includes('NEW_SUMMARY')))
  assert.ok(!assembly.some((m) => m.content.includes('OLD_SUMMARY')))
  // …the first compaction's freshness tail folded into the new summary…
  assert.ok(!assembly.some((m) => m.content === 'question 13'))
  // …gen2 turns before the new freshness tail folded too…
  assert.ok(!assembly.some((m) => m.content === 'question 3 gen2'))
  // …and everything after the new marker rides verbatim.
  assert.ok(assembly.some((m) => m.content === 'question 4 gen2'))
  assert.ok(assembly.some((m) => m.content === 'question 6 gen2'))
  // Exactly two system messages: the layer and the one summary.
  assert.equal(assembly.filter((m) => m.role === 'system').length, 2)
})

test('edge: deleting the NEWER of two summaries falls back to the older regime, losing nothing', () => {
  const first = insertCompactMessage(conversationOf(longChat(15)), 'OLD_SUMMARY', 999, 3)
  const grown = [
    ...first.messages,
    ...longChat(6).map((m) => ({ ...m, id: `${m.id}g`, content: `${m.content} gen2` }))
  ]
  const second = insertCompactMessage(conversationOf(grown), 'NEW_SUMMARY', 2000, 3)
  const newerId = second.messages.find((m) => m.role === 'compact' && m.id.startsWith('2000')).id
  const undone = removeCompactMessage(second, newerId, 3000)
  const assembly = buildRequestAssembly(undone.messages, { systemLayer: 'LAYER', runSkill: null })
  // The older summary is the regime again; every turn after it rides
  // verbatim — including the turns the newer summary had folded.
  assert.ok(assembly.some((m) => m.content.includes('OLD_SUMMARY')))
  assert.ok(!assembly.some((m) => m.content.includes('NEW_SUMMARY')))
  assert.ok(assembly.some((m) => m.content === 'question 13'))
  assert.ok(assembly.some((m) => m.content === 'question 1 gen2'))
})

test('edge: undo after new turns restores the counter basis of the CURRENT full record', () => {
  const fat = (m) => ({ ...m, content: `${m.content} ${'x'.repeat(300)}` })
  const opts = { systemLayer: 'LAYER', runSkill: null }
  const compacted = insertCompactMessage(
    conversationOf(longChat(15).map(fat)),
    'S'.repeat(400),
    999,
    3
  )
  const grown = [
    ...compacted.messages,
    ...longChat(4).map((m) => ({ ...m, id: `${m.id}n`, content: `${m.content} new` }))
  ]
  const compactId = grown.find((m) => m.role === 'compact').id
  const undone = removeCompactMessage(conversationOf(grown), compactId, 1000)
  const restored = buildRequestAssembly(undone.messages, opts)
  // Full-history regime again: the oldest and the newest turns both ride…
  assert.ok(restored.some((m) => m.content.includes('question 1')))
  assert.ok(restored.some((m) => m.content.includes('question 4 new')))
  // …and the counted basis equals the full current record's, not a window's.
  assert.equal(
    countContextChars(restored),
    countContextChars(
      buildRequestAssembly(
        grown.filter((m) => m.role !== 'compact'),
        opts
      )
    )
  )
})

test('edge: a compact message at the very start is handled — history is everything after it', () => {
  const messages = [compact('1', 'ZZZ'), ...longChat(3)]
  const assembly = buildRequestAssembly(messages, { systemLayer: 'LAYER', runSkill: null })
  assert.equal(assembly.length, 2 + 6)
  assert.ok(assembly[1].content.includes('ZZZ'))
})

test('edge: no message with role compact ever reaches the wire — the summary rides as system', () => {
  const compacted = insertCompactMessage(conversationOf(longChat(15)), 'SUMMARY', 999, 3)
  const assembly = buildRequestAssembly(compacted.messages, {
    systemLayer: 'LAYER',
    runSkill: null
  })
  assert.ok(assembly.every((m) => ['system', 'user', 'assistant'].includes(m.role)))
})
