/*
 * Unit tests for the budget registry (src/main/budgets.ts).
 * Run: npm run test:unit
 *
 * Covers the L1 validation contract (design doc 2026-11-29 §8): defaults are
 * complete and in range; out-of-range overrides are clamped WITH a warning
 * (never silently); wrong types keep the default with a warning; unknown
 * keys are ignored; mutual constraints hold after resolution.
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BUDGET_PARAMS,
  resolveBudgets,
  sanitizeBudgets,
  coerceBudgets
} from '../.tmp/unit-build/main/budgets.js'

test('the registry holds every parameter in range of its own default', () => {
  assert.ok(BUDGET_PARAMS.length >= 35, `expected the full §8 table, got ${BUDGET_PARAMS.length}`)
  const names = new Set(BUDGET_PARAMS.map((p) => p.name))
  assert.equal(names.size, BUDGET_PARAMS.length, 'parameter names must be unique')
  for (const param of BUDGET_PARAMS) {
    assert.ok(
      param.def >= param.min && param.def <= param.max,
      `${param.name}: default ${String(param.def)} outside ${String(param.min)}…${String(param.max)}`
    )
  }
  // The §8 anchors, verbatim.
  const byName = new Map(BUDGET_PARAMS.map((p) => [p.name, p]))
  assert.equal(byName.get('serviceBudgetPerChatMB').def, 256)
  assert.equal(byName.get('contextBudgetChars').def, 960000)
  assert.equal(byName.get('runMaxOutputBytes').def, 1024 * 1024)
  assert.equal(byName.get('turnMaxIterations').def, 30)
  assert.equal(byName.get('diskBounds.enabled').def, true)
  assert.equal(byName.get('stateSnapshotMaxEntries').def, 100)
  assert.equal(byName.get('stateSnapshotMaxEntries').min, 10)
  assert.equal(byName.get('stateSnapshotMaxEntries').max, 1000)
})

test('no overrides → defaults, no warnings', () => {
  const { values, warnings } = resolveBudgets(undefined)
  assert.deepEqual(warnings, [])
  for (const param of BUDGET_PARAMS) {
    assert.equal(values[param.name], param.def)
  }
})

test('a valid override wins; everything else stays default', () => {
  const { values, warnings } = resolveBudgets({ turnMaxIterations: 10 })
  assert.equal(values.turnMaxIterations, 10)
  assert.equal(values.turnMaxDurationSec, 600)
  assert.deepEqual(warnings, [])
})

test('an out-of-range value is clamped with a warning, not silently', () => {
  const { values, warnings } = resolveBudgets({ sweepIntervalMinutes: 9999 })
  assert.equal(values.sweepIntervalMinutes, 60)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /sweepIntervalMinutes/)
  assert.match(warnings[0], /set to 60/)
})

test('a wrong type keeps the default with a warning', () => {
  const { values, warnings } = resolveBudgets({ turnMaxIterations: 'six', diskBounds: 1 })
  assert.equal(values.turnMaxIterations, 30)
  assert.deepEqual(warnings, [`turnMaxIterations: not a number — kept the default (30)`])
})

test('a wrong-typed bool keeps the default with a warning', () => {
  const { values, warnings } = resolveBudgets({ 'diskBounds.enabled': 'yes' })
  assert.equal(values['diskBounds.enabled'], true)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /not a boolean/)
})

test('unknown keys are ignored without a warning', () => {
  const { values, warnings } = resolveBudgets({ typoMaxMB: 5 })
  assert.equal(values.typoMaxMB, undefined)
  assert.deepEqual(warnings, [])
})

test('mutual constraint: service budget below the layers sum is raised', () => {
  const { values, warnings } = resolveBudgets({ serviceBudgetPerChatMB: 32 })
  // 64 + 128 + 32 = 224
  assert.equal(values.serviceBudgetPerChatMB, 224)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /raised to 224/)
})

test('mutual constraint: soft warning must stay below the hard one', () => {
  const { values, warnings } = resolveBudgets({ contextWarnSoft: 0.9, contextWarnHard: 0.9 })
  assert.ok(values.contextWarnSoft < 0.9)
  assert.equal(values.contextWarnHard, 0.9)
  assert.equal(warnings.length, 1)
  assert.match(warnings[0], /contextWarnSoft/)
})

test('the soft/hard fix respects the soft parameter own range', () => {
  // hard clamped to its minimum 0.8; soft must land below it and not below 0.5
  const { values } = resolveBudgets({ contextWarnSoft: 0.9, contextWarnHard: 0.1 })
  assert.equal(values.contextWarnHard, 0.8)
  assert.equal(values.contextWarnSoft, 0.75)
})

test('non-record overrides act as absent', () => {
  for (const junk of [null, 'x', 42, [1]]) {
    const { values, warnings } = resolveBudgets(junk)
    assert.deepEqual(warnings, [])
    assert.equal(values.turnMaxIterations, 30)
  }
})

test('sanitizeBudgets: rejects non-records and wrong value types', () => {
  assert.equal(sanitizeBudgets(null), null)
  assert.equal(sanitizeBudgets('x'), null)
  assert.equal(sanitizeBudgets({ turnMaxIterations: 'six' }), null)
  assert.equal(sanitizeBudgets({ 'diskBounds.enabled': 1 }), null)
})

test('sanitizeBudgets: keeps valid values, drops unknown keys, keeps out-of-range ones for clamping', () => {
  const sanitized = sanitizeBudgets({
    turnMaxIterations: 99,
    unknownKey: 1,
    sweepIntervalMinutes: 5
  })
  assert.deepEqual(sanitized, { turnMaxIterations: 99, sweepIntervalMinutes: 5 })
  // Out-of-range survives sanitizing (save succeeds) and is clamped at resolve time.
  const { values, warnings } = resolveBudgets(sanitized)
  assert.equal(values.turnMaxIterations, 40)
  assert.equal(warnings.length, 1)
})

test('coerceBudgets: one wrong-typed key cannot discard the other overrides', () => {
  const coerced = coerceBudgets({
    turnMaxIterations: 10,
    'diskBounds.enabled': false,
    sweepIntervalMinutes: 'fast',
    typoMaxMB: 5
  })
  assert.deepEqual(coerced, { turnMaxIterations: 10, 'diskBounds.enabled': false })
})

test('coerceBudgets: keeps out-of-range values for clamping at resolve time', () => {
  const coerced = coerceBudgets({ turnMaxIterations: 99 })
  assert.deepEqual(coerced, { turnMaxIterations: 99 })
  const { values, warnings } = resolveBudgets(coerced)
  assert.equal(values.turnMaxIterations, 40)
  assert.equal(warnings.length, 1)
})

test('coerceBudgets: non-record input coerces to no overrides', () => {
  for (const junk of [null, 'x', 42, [1]]) {
    assert.deepEqual(coerceBudgets(junk), {})
  }
})
