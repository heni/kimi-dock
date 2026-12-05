/*
 * Unit tests for the [app state] snapshot (src/main/stateSnapshot.ts).
 * Run: npm run test:unit
 *
 * Covers the design contract (design doc 2026-12-05 §6): the block carries
 * the date and the top-level snapshot (F1); hidden classes aggregate to one
 * line each; truncation past the cap is explicit, never silent (Q2); the
 * missing and empty directory states are named; appendStateBlock places the
 * block as the LAST message, role system, without touching the rest of the
 * request (F2).
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { buildStateBlock, appendStateBlock } from '../.tmp/unit-build/main/stateSnapshot.js'

const DATE = { dateLocal: '2026-12-05', timeZone: 'Europe/Moscow' }

test('the block carries the date and timezone', () => {
  const block = buildStateBlock({ ...DATE, state: { kind: 'missing' }, maxEntries: 100 })
  assert.ok(block.includes('Date: 2026-12-05 (Europe/Moscow)'), block)
})

test('a missing chat directory is a named state, not an error', () => {
  const block = buildStateBlock({ ...DATE, state: { kind: 'missing' }, maxEntries: 100 })
  assert.ok(block.includes('does not exist yet'), block)
  assert.ok(!block.includes('top level'), block)
})

test('an existing but empty directory says so', () => {
  const block = buildStateBlock({
    ...DATE,
    state: { kind: 'present', entries: [], hidden: [] },
    maxEntries: 100
  })
  assert.ok(block.includes('empty'), block)
})

test('entries list with kinds and file sizes; directories carry no size', () => {
  const block = buildStateBlock({
    ...DATE,
    state: {
      kind: 'present',
      entries: [
        { name: 'src', isDirectory: true, size: 4096 },
        { name: 'Cargo.toml', isDirectory: false, size: 1234 }
      ],
      hidden: []
    },
    maxEntries: 100
  })
  assert.ok(block.includes('(2 entries)'), block)
  assert.ok(block.includes('- src/ (dir)'), block)
  assert.ok(block.includes('- Cargo.toml (file, 1234 bytes)'), block)
  assert.ok(!block.includes('src/ (dir,'), 'a directory must not show a size')
})

test('hidden classes aggregate to one line each, never expanded', () => {
  const block = buildStateBlock({
    ...DATE,
    state: {
      kind: 'present',
      entries: [{ name: 'a.txt', isDirectory: false, size: 1 }],
      hidden: [
        { name: '.out', isDirectory: true, entries: 3 },
        { name: '.rules.md', isDirectory: false, entries: null }
      ]
    },
    maxEntries: 100
  })
  assert.ok(block.includes('- .out/ (3 entries, hidden service class)'), block)
  assert.ok(block.includes('- .rules.md (hidden)'), block)
})

test('truncation past the cap is explicit and counts the omitted', () => {
  const entries = Array.from({ length: 5 }, (_, i) => ({
    name: `f${String(i)}.txt`,
    isDirectory: false,
    size: i
  }))
  const block = buildStateBlock({
    ...DATE,
    state: { kind: 'present', entries, hidden: [] },
    maxEntries: 2
  })
  assert.ok(block.includes('(5 entries)'), block)
  assert.ok(block.includes('f0.txt') && block.includes('f1.txt'), block)
  assert.ok(!block.includes('f2.txt'), 'entries past the cap must not be listed')
  assert.ok(block.includes('… and 3 more entries — call read() for the full manifest.'), block)
})

test('at the cap exactly there is no truncation marker', () => {
  const entries = Array.from({ length: 2 }, (_, i) => ({
    name: `f${String(i)}.txt`,
    isDirectory: false,
    size: i
  }))
  const block = buildStateBlock({
    ...DATE,
    state: { kind: 'present', entries, hidden: [] },
    maxEntries: 2
  })
  assert.ok(!block.includes('more entries'), block)
})

test('appendStateBlock appends the block as the LAST message, role system', () => {
  const body = {
    messages: [
      { role: 'system', content: 'layer' },
      { role: 'user', content: 'hello' }
    ]
  }
  appendStateBlock(body, 'BLOCK')
  assert.equal(body.messages.length, 3)
  const last = body.messages[2]
  assert.deepEqual(last, { role: 'system', content: 'BLOCK' })
  // The pre-existing messages are untouched (the block is not merged into
  // the layer and does not reorder the history).
  assert.deepEqual(body.messages[0], { role: 'system', content: 'layer' })
  assert.deepEqual(body.messages[1], { role: 'user', content: 'hello' })
})

test('appendStateBlock tolerates a body without a messages array', () => {
  const body = {}
  appendStateBlock(body, 'BLOCK')
  assert.equal(body.messages, undefined)
})
