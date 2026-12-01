/*
 * Unit tests for the interim context meter (src/main/contextMeter.ts):
 * the deterministic char count, the safe-refusal gate at ≥ the budget,
 * the chars-per-token autocalibration (sliding average, clamp [2;8]) and
 * the ≈ token display estimate. Pure module — no Electron, no fs.
 * Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  countContextChars,
  gateContext,
  ContextCalibrator,
  clampCharsPerToken,
  estimateTokens,
  CHARS_PER_TOKEN_MIN,
  CHARS_PER_TOKEN_MAX
} from '../.tmp/unit-build/main/contextMeter.js'

test('countContextChars sums every string in the message tree', () => {
  const messages = [
    { role: 'system', content: 'abcd' },
    { role: 'user', content: 'ef' },
    {
      role: 'assistant',
      content: null,
      tool_calls: [{ function: { name: 'read', arguments: '{"path":"ghi"}' } }]
    },
    { role: 'tool', tool_call_id: 'c1', content: 'j' }
  ]
  // The meter walks the whole payload — roles and structural keys included:
  // that is exactly what the gate must price. 4+2+4+13+2+1 (content/tool
  // fields) + 6+4+9+4 (roles) + 4 (tool_calls) + 8 (function) = 50.
  assert.equal(countContextChars(messages), 50)
  assert.equal(countContextChars([]), 0)
})

test('the gate passes below the budget and refuses at exactly 100%', () => {
  const under = gateContext({ messagesChars: 900, toolSchemasChars: 50, budgetChars: 1000 })
  assert.equal(under.ok, true)
  assert.equal(under.ratio, 0.95)
  const at = gateContext({ messagesChars: 950, toolSchemasChars: 50, budgetChars: 1000 })
  assert.equal(at.ok, false)
  assert.equal(at.usedChars, 1000)
  const over = gateContext({ messagesChars: 1200, toolSchemasChars: 50, budgetChars: 1000 })
  assert.equal(over.ok, false)
  assert.ok(over.ratio > 1)
})

test('a non-positive budget refuses everything (degenerate config guard)', () => {
  const verdict = gateContext({ messagesChars: 1, toolSchemasChars: 1, budgetChars: 0 })
  assert.equal(verdict.ok, false)
})

test('calibration clamps each observation to [2; 8] chars per token', () => {
  assert.equal(clampCharsPerToken(0.5), CHARS_PER_TOKEN_MIN)
  assert.equal(clampCharsPerToken(100), CHARS_PER_TOKEN_MAX)
  assert.equal(clampCharsPerToken(4), 4)
  assert.equal(clampCharsPerToken(Number.NaN), 4)
  const calibrator = new ContextCalibrator()
  calibrator.observe(1000, 10) // 100 chars/token → clamped to 8
  assert.equal(calibrator.charsPerToken, 8)
  calibrator.observe(12, 10) // 1.2 → clamped to 2
  assert.ok(calibrator.charsPerToken < 8)
})

test('calibration is a sliding average over the recent window', () => {
  const calibrator = new ContextCalibrator(4)
  calibrator.observe(400, 100) // 4.0
  assert.ok(Math.abs(calibrator.charsPerToken - 4) < 0.01)
  for (let i = 0; i < 10; i++) calibrator.observe(200, 100) // 2.0 each
  assert.ok(
    Math.abs(calibrator.charsPerToken - 2) < 0.3,
    'recent dense samples pull the average down'
  )
  // Degenerate observations are ignored.
  calibrator.observe(0, 0)
  assert.ok(calibrator.charsPerToken >= CHARS_PER_TOKEN_MIN)
})

test('estimateTokens rounds to ~5% and uses the calibrated coefficient', () => {
  assert.equal(estimateTokens(4000, 4), 1000)
  assert.equal(estimateTokens(4000, 8), 500)
  const estimate = estimateTokens(4111, 4)
  assert.ok(Math.abs(estimate - 1000) <= 50)
})
