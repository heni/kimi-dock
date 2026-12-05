/*
 * Unit tests for the summarizer call plumbing (src/main/contextCompact.ts,
 * design doc 2026-11-29 §4.3): the system prompt contract, prefix
 * normalization (a previous compact summary rides as system context), the
 * budget fit check and response extraction incl. the degenerate-summary
 * refusal. Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildSummaryRequest,
  extractSummary,
  normalizePrefixForSummary,
  prefixFitsBudget,
  summarizerSystemLayer
} from '../.tmp/unit-build/main/contextCompact.js'

test('the summarizer prompt demands the sections, the language rule, the limit and no instructions', () => {
  const prompt = summarizerSystemLayer(16384, null)
  for (const needle of [
    "THE USER'S LANGUAGE",
    '16384 characters',
    '## Goals and constraints',
    '## Decisions made',
    '## Files created or modified',
    '## Open questions',
    '## Current state',
    'no instructions',
    'mark that claim as unverified',
    'Output ONLY the summary text'
  ]) {
    assert.ok(prompt.includes(needle), `missing: ${needle}`)
  }
})

test('the chat manifest is attached as ground truth and absent when null', () => {
  const withManifest = summarizerSystemLayer(4096, 'main.go (13 bytes)')
  assert.ok(withManifest.includes('main.go (13 bytes)'))
  assert.ok(withManifest.includes('do not invent others'))
  const without = summarizerSystemLayer(4096, null)
  assert.ok(!without.includes('ground truth'))
})

test('normalizePrefixForSummary maps a compact summary to system context', () => {
  const normalized = normalizePrefixForSummary([
    { role: 'user', content: 'q' },
    { role: 'compact', content: 'SUMMARY' },
    { role: 'assistant', content: 'a' }
  ])
  assert.deepEqual(normalized[0], { role: 'user', content: 'q' })
  assert.equal(normalized[1].role, 'system')
  assert.ok(normalized[1].content.includes('Previous compacted summary'))
  assert.ok(normalized[1].content.includes('SUMMARY'))
  assert.deepEqual(normalized[2], { role: 'assistant', content: 'a' })
})

test('prefixFitsBudget: empty budget refuses, prefix at the budget fits', () => {
  assert.equal(prefixFitsBudget(100, 0), false)
  assert.equal(prefixFitsBudget(101, 100), false)
  assert.equal(prefixFitsBudget(100, 100), true)
})

test('buildSummaryRequest puts the system layer first and leaves the model to the caller', () => {
  const request = buildSummaryRequest([{ role: 'user', content: 'q' }], null, 4096)
  assert.equal(request.model, null)
  assert.equal(request.messages[0].role, 'system')
  assert.equal(request.messages[1].role, 'user')
})

test('extractSummary: valid content, malformed bodies, empty and degenerate text', () => {
  const degenerate = (s) => s.trim().length < 10
  const ok = extractSummary(
    { choices: [{ message: { content: '  A substantive summary of what went before.  ' } }] },
    degenerate,
    4096
  )
  assert.equal(ok, 'A substantive summary of what went before.')
  assert.equal(extractSummary(null, degenerate, 4096), null)
  assert.equal(extractSummary({}, degenerate, 4096), null)
  assert.equal(extractSummary({ choices: [] }, degenerate, 4096), null)
  assert.equal(extractSummary({ choices: [{ message: {} }] }, degenerate, 4096), null)
  assert.equal(
    extractSummary({ choices: [{ message: { content: 'short' } }] }, degenerate, 4096),
    null
  )
  assert.equal(
    extractSummary({ choices: [{ message: { content: '   ' } }] }, degenerate, 4096),
    null
  )
})

test('extractSummary: over contextSummaryMaxChars refuses, exactly at the cap passes', () => {
  const degenerate = () => false
  const body = (content) => ({ choices: [{ message: { content } }] })
  const summary = 'x'.repeat(100)
  // The gate refuses rather than truncates — a cut summary is not the
  // prefix's summary, and the once-per-crossing fired flag would block a
  // corrective pass.
  assert.equal(extractSummary(body(summary), degenerate, 99), null)
  assert.equal(extractSummary(body(summary), degenerate, 100), summary)
  assert.equal(extractSummary(body(summary), degenerate, 0), null)
})
