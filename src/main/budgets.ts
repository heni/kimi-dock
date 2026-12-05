// Budget registry: the named resource-control parameters of the offline
// chat (design doc 2026-11-29 §8). One table is the single source of truth
// for L0 (code defaults), L1 validation (settings.json overrides) and the
// L2 editor (Settings renders its rows from this table, served over IPC).
// Pure (no Electron, no fs) — unit tests compile this module with the
// project's tsc and run it under node:test (see npm run test:unit).
//
// Rules implemented here (design doc §2/§5/§8): no nameless numbers — every
// limit has a name, a default and a range; L1/L2 values outside the range
// are clamped WITH a visible warning (never a silent fallback); mutual
// constraints hold after resolution: serviceBudgetPerChatMB is at least the
// sum of the per-layer limits, and contextWarnSoft stays below
// contextWarnHard.

export type BudgetAxis = 'disk' | 'context' | 'tasks'

export type BudgetKind =
  | 'bool' // on/off switches (diskBounds.enabled)
  | 'int' // counts, bytes, seconds
  | 'ratio' // 0..1 thresholds
  | 'float' // calibration-style factors

export interface BudgetParam {
  name: string
  axis: BudgetAxis
  kind: BudgetKind
  def: number | boolean
  min: number
  max: number
  unit: string // display unit for the L2 editor
}

const KIB = 1024
const MIB = 1024 * 1024

// The §8 table, verbatim. Values are canonical units (bytes, seconds, chars)
// with the unit label carried for display.
export const BUDGET_PARAMS: readonly BudgetParam[] = [
  // --- disk axis ---
  { name: 'diskBounds.enabled', axis: 'disk', kind: 'bool', def: true, min: 0, max: 1, unit: '' },
  {
    name: 'serviceBudgetPerChatMB',
    axis: 'disk',
    kind: 'int',
    def: 256,
    min: 32,
    max: 4096,
    unit: 'MB'
  },
  { name: 'outMaxMB', axis: 'disk', kind: 'int', def: 64, min: 1, max: 1024, unit: 'MB' },
  { name: 'outMaxFiles', axis: 'disk', kind: 'int', def: 50, min: 1, max: 500, unit: 'files' },
  { name: 'outTTLDays', axis: 'disk', kind: 'int', def: 7, min: 1, max: 90, unit: 'days' },
  { name: 'snapshotsMaxMB', axis: 'disk', kind: 'int', def: 128, min: 8, max: 1024, unit: 'MB' },
  {
    name: 'snapshotsMaxCount',
    axis: 'disk',
    kind: 'int',
    def: 20,
    min: 1,
    max: 200,
    unit: 'snapshots'
  },
  { name: 'toolsMaxMB', axis: 'disk', kind: 'int', def: 32, min: 1, max: 256, unit: 'MB' },
  { name: 'toolsMaxFiles', axis: 'disk', kind: 'int', def: 30, min: 1, max: 200, unit: 'files' },
  { name: 'journalMaxRuns', axis: 'disk', kind: 'int', def: 10, min: 1, max: 100, unit: 'runs' },
  {
    name: 'journalTailBytes',
    axis: 'disk',
    kind: 'int',
    def: 8 * KIB,
    min: 1,
    max: 64 * KIB,
    unit: 'bytes'
  },
  {
    name: 'workspaceServiceBudgetMB',
    axis: 'disk',
    kind: 'int',
    def: 2048,
    min: 256,
    max: 65536,
    unit: 'MB'
  },
  { name: 'diskWarnRatio', axis: 'disk', kind: 'ratio', def: 0.8, min: 0.5, max: 0.95, unit: '' },
  { name: 'sweepIntervalMinutes', axis: 'disk', kind: 'int', def: 5, min: 1, max: 60, unit: 'min' },
  {
    name: 'sweepFullWalkIntervalHours',
    axis: 'disk',
    kind: 'int',
    def: 24,
    min: 1,
    max: 168,
    unit: 'hours'
  },
  {
    name: 'sweepReapTempHours',
    axis: 'disk',
    kind: 'int',
    def: 24,
    min: 1,
    max: 168,
    unit: 'hours'
  },
  {
    name: 'youngFileProtectionMinutes',
    axis: 'disk',
    kind: 'int',
    def: 60,
    min: 0,
    max: 1440,
    unit: 'min'
  },
  { name: 'logMaxMB', axis: 'disk', kind: 'int', def: 8, min: 1, max: 64, unit: 'MB' },
  { name: 'logKeepFiles', axis: 'disk', kind: 'int', def: 2, min: 1, max: 10, unit: 'files' },
  // --- context axis ---
  {
    name: 'contextBudgetChars',
    axis: 'context',
    kind: 'int',
    def: 960000,
    min: 100000,
    max: 4000000,
    unit: 'chars'
  },
  {
    name: 'contextCharsPerToken',
    axis: 'context',
    kind: 'float',
    def: 4,
    min: 2,
    max: 8,
    unit: 'chars/token'
  },
  {
    name: 'contextWarnSoft',
    axis: 'context',
    kind: 'ratio',
    def: 0.8,
    min: 0.5,
    max: 0.9,
    unit: ''
  },
  {
    name: 'contextWarnHard',
    axis: 'context',
    kind: 'ratio',
    def: 0.95,
    min: 0.8,
    max: 0.99,
    unit: ''
  },
  {
    name: 'transcriptWirePairsKeepTurns',
    axis: 'context',
    kind: 'int',
    def: 10,
    min: 2,
    max: 30,
    unit: 'turns'
  },
  {
    name: 'transcriptMaxMessages',
    axis: 'context',
    kind: 'int',
    def: 5000,
    min: 500,
    max: 50000,
    unit: 'messages'
  },
  { name: 'transcriptMaxMB', axis: 'context', kind: 'int', def: 10, min: 1, max: 100, unit: 'MB' },
  {
    name: 'transcriptWarnRatio',
    axis: 'context',
    kind: 'ratio',
    def: 0.8,
    min: 0.5,
    max: 0.95,
    unit: ''
  },
  {
    name: 'transcriptFactsBudgetRatio',
    axis: 'context',
    kind: 'ratio',
    def: 0.25,
    min: 0.1,
    max: 0.5,
    unit: ''
  },
  {
    name: 'contextSummaryMaxChars',
    axis: 'context',
    kind: 'int',
    def: 16 * KIB,
    min: 2 * KIB,
    max: 64 * KIB,
    unit: 'chars'
  },
  {
    name: 'contextAutoCompact',
    axis: 'context',
    kind: 'bool',
    def: true,
    min: 0,
    max: 1,
    unit: ''
  },
  {
    name: 'readMaxBytes',
    axis: 'context',
    kind: 'int',
    def: 16 * KIB,
    min: 1 * KIB,
    max: 256 * KIB,
    unit: 'bytes'
  },
  {
    name: 'searchMaxResultBytes',
    axis: 'context',
    kind: 'int',
    def: 16 * KIB,
    min: 1 * KIB,
    max: 256 * KIB,
    unit: 'bytes'
  },
  {
    name: 'rulesMaxBytes',
    axis: 'context',
    kind: 'int',
    def: 32 * KIB,
    min: 1 * KIB,
    max: 256 * KIB,
    unit: 'bytes'
  },
  {
    name: 'messageMaxChars',
    axis: 'context',
    kind: 'int',
    def: 32 * KIB,
    min: 1 * KIB,
    max: 256 * KIB,
    unit: 'chars'
  },
  {
    name: 'stateSnapshotMaxEntries',
    axis: 'context',
    kind: 'int',
    def: 100,
    min: 10,
    max: 1000,
    unit: 'entries'
  },
  // --- tasks axis ---
  {
    name: 'turnMaxIterations',
    axis: 'tasks',
    kind: 'int',
    def: 30,
    min: 1,
    max: 40,
    unit: 'iterations'
  },
  {
    name: 'runDefaultTimeoutSec',
    axis: 'tasks',
    kind: 'int',
    def: 120,
    min: 1,
    max: 600,
    unit: 'sec'
  },
  {
    name: 'turnMaxDurationSec',
    axis: 'tasks',
    kind: 'int',
    def: 600,
    min: 60,
    max: 3600,
    unit: 'sec'
  },
  {
    name: 'runMaxOutputBytes',
    axis: 'tasks',
    kind: 'int',
    def: 1 * MIB,
    min: 64 * KIB,
    max: 16 * MIB,
    unit: 'bytes'
  },
  {
    name: 'runMaxConcurrentGlobal',
    axis: 'tasks',
    kind: 'int',
    def: 4,
    min: 1,
    max: 16,
    unit: 'processes'
  },
  {
    name: 'streamStallTimeoutSec',
    axis: 'tasks',
    kind: 'int',
    def: 120,
    min: 10,
    max: 600,
    unit: 'sec'
  },
  {
    name: 'orphanProcessGraceMin',
    axis: 'tasks',
    kind: 'int',
    def: 10,
    min: 0,
    max: 120,
    unit: 'min'
  },
  {
    name: 'notificationDedupMinutes',
    axis: 'tasks',
    kind: 'int',
    def: 5,
    min: 0,
    max: 60,
    unit: 'min'
  }
]

const paramByName = new Map(BUDGET_PARAMS.map((p) => [p.name, p]))

export interface ResolvedBudgets {
  values: Record<string, number | boolean>
  // Every clamp/fix applied to L1/L2 input, in apply order. Surfaced by the
  // L2 editor and logged by main — a silent fallback is a rules violation.
  warnings: string[]
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Resolve the effective budget values: L0 defaults overridden by the given
// L1 record (settings.json "budgets"), validated per parameter. Unknown keys
// are ignored (tolerant load); invalid types keep the default; out-of-range
// values are clamped — both with a warning. Mutual constraints are enforced
// last, also with a warning.
export function resolveBudgets(overrides: unknown): ResolvedBudgets {
  const values: Record<string, number | boolean> = {}
  for (const param of BUDGET_PARAMS) values[param.name] = param.def
  const warnings: string[] = []

  if (isRecord(overrides)) {
    for (const param of BUDGET_PARAMS) {
      if (!(param.name in overrides)) continue
      const raw = overrides[param.name]
      if (param.kind === 'bool') {
        if (typeof raw === 'boolean') {
          values[param.name] = raw
        } else {
          warnings.push(`${param.name}: not a boolean — kept the default (${String(param.def)})`)
        }
        continue
      }
      if (typeof raw !== 'number' || !Number.isFinite(raw)) {
        warnings.push(`${param.name}: not a number — kept the default (${String(param.def)})`)
        continue
      }
      const clamped = Math.min(Math.max(raw, param.min), param.max)
      if (clamped !== raw) {
        warnings.push(
          `${param.name}: ${String(raw)} is outside ${String(param.min)}…${String(param.max)} — set to ${String(clamped)}`
        )
      }
      values[param.name] = clamped
    }
  }

  // Mutual constraints (design doc §5): the per-chat service budget must
  // cover the sum of the layer limits, and the soft warning must stay below
  // the hard one.
  const layersSum =
    (values['outMaxMB'] as number) +
    (values['snapshotsMaxMB'] as number) +
    (values['toolsMaxMB'] as number)
  const serviceBudget = values['serviceBudgetPerChatMB'] as number
  if (serviceBudget < layersSum) {
    values['serviceBudgetPerChatMB'] = layersSum
    warnings.push(
      `serviceBudgetPerChatMB: ${String(serviceBudget)} is below the layers' sum ${String(layersSum)} — raised to ${String(layersSum)}`
    )
  }

  const warnHard = values['contextWarnHard'] as number
  let warnSoft = values['contextWarnSoft'] as number
  if (warnSoft >= warnHard) {
    const softParam = paramByName.get('contextWarnSoft')!
    warnSoft = Math.min(Math.max(warnHard - 0.05, softParam.min), softParam.max)
    values['contextWarnSoft'] = warnSoft
    warnings.push(
      `contextWarnSoft: must stay below contextWarnHard (${String(warnHard)}) — set to ${String(warnSoft)}`
    )
  }

  return { values, warnings }
}

// Strict half of the L1 boundary, used on save (design doc §3: load tolerant,
// save strict): the payload must be a record whose budget values are all of
// the right type. Range violations are NOT rejected — they are clamped by
// resolveBudgets with a warning, so a hand-edited extreme value saves as its
// nearest legal value instead of failing wholesale.
export function sanitizeBudgets(input: unknown): Record<string, number | boolean> | null {
  if (!isRecord(input)) return null
  const sanitized: Record<string, number | boolean> = {}
  for (const [key, value] of Object.entries(input)) {
    const param = paramByName.get(key)
    if (!param) continue
    if (param.kind === 'bool') {
      if (typeof value !== 'boolean') return null
    } else if (typeof value !== 'number' || !Number.isFinite(value)) {
      return null
    }
    sanitized[key] = value
  }
  return sanitized
}

// Tolerant half of the L1 boundary, used on load (design doc §3: load
// tolerant, save strict): keep the valid-typed known keys, drop wrong-typed
// and unknown ones key-by-key — one bad line in a hand-edited settings.json
// must not discard the other overrides. Out-of-range values are kept; the
// resolver clamps them with a warning at use time.
export function coerceBudgets(input: unknown): Record<string, number | boolean> {
  const coerced: Record<string, number | boolean> = {}
  if (!isRecord(input)) return coerced
  for (const [key, value] of Object.entries(input)) {
    const param = paramByName.get(key)
    if (!param) continue
    if (param.kind === 'bool') {
      if (typeof value === 'boolean') coerced[key] = value
    } else if (typeof value === 'number' && Number.isFinite(value)) {
      coerced[key] = value
    }
  }
  return coerced
}
