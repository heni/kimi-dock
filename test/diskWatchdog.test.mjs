/*
 * Unit tests for the disk watchdog (src/main/diskWatchdog.ts): the disk
 * axis of the resource-control framework — counters, the pre-write quota
 * for initiated writes, write-then-enforce for machine writes, the fixed
 * rotation order (TTL → layer caps → per-chat budget → global backstop),
 * young-file protection, pointer pinning/verification, sweeps. All against
 * REAL temporary workspace directories: no Electron, no network, no LLM.
 * Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  DiskWatchdog,
  SERVICE_LAYERS,
  rotateServiceLayer
} from '../.tmp/unit-build/main/diskWatchdog.js'

let tmpCounter = 0
function makeWorkspace() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `watchdog-test-${process.pid}-${tmpCounter++}-`))
}

function makeTempDir() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `watchdog-temp-${process.pid}-${tmpCounter++}-`))
}

const budgets = (over = {}) => ({
  diskBoundsEnabled: true,
  serviceBudgetPerChatMB: 1,
  outMaxMB: 1,
  outMaxFiles: 3,
  outTTLDays: 7,
  snapshotsMaxMB: 1,
  snapshotsMaxCount: 2,
  toolsMaxMB: 1,
  toolsMaxFiles: 3,
  workspaceServiceBudgetMB: 2,
  sweepReapTempHours: 24,
  // One minute: the fixture files age in minutes — a 60-minute window would
  // make every fixture "young" and un-rotatable.
  youngFileProtectionMinutes: 1,
  ...over
})

const DAY_MS = 24 * 60 * 60 * 1000

// Lay out a chat directory: layers → file name → {size, ageMs}. Sizes are
// real bytes (the file is filled), ages come from mtime (utimes).
function makeChat(ws, id, layers = {}) {
  const dir = path.join(ws, id)
  fs.mkdirSync(dir, { recursive: true })
  const now = Date.now()
  for (const [layer, files] of Object.entries(layers)) {
    const layerDir = path.join(dir, layer)
    fs.mkdirSync(layerDir, { recursive: true })
    for (const [name, spec] of Object.entries(files)) {
      const abs = path.join(layerDir, name)
      fs.writeFileSync(abs, 'x'.repeat(spec.size ?? 10), 'utf8')
      const mtime = new Date(now - (spec.ageMs ?? 0))
      fs.utimesSync(abs, mtime, mtime)
    }
  }
  return dir
}

function layerFiles(ws, id, layer) {
  const layerDir = path.join(ws, id, layer)
  try {
    return fs
      .readdirSync(layerDir)
      .filter((n) => !n.startsWith('.'))
      .sort()
  } catch {
    return []
  }
}

function makeWatchdog(ws, opts = {}) {
  const events = []
  const wd = new DiskWatchdog({
    workspaceRoot: () => ws,
    budgets: () => budgets(opts.budgetsOver),
    tempDir: opts.tempDir ?? makeTempDir(),
    now: opts.now,
    onEvent: (e) => events.push(e),
    ...opts.extra
  })
  return { wd, events }
}

test('usageForChat counts service layers only, oldest-first listing aside', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', {
    '.out': { 'a.txt': { size: 100 }, 'b.txt': { size: 200 } },
    '.snapshots': { s1: { size: 300 } },
    '.tools': { 't.sh': { size: 50 } }
  })
  fs.writeFileSync(path.join(ws, 'chat-1', 'main.go'), 'package main', 'utf8')
  const { wd } = makeWatchdog(ws)
  const usage = wd.usageForChat('chat-1')
  assert.equal(usage.layers['.out'].bytes, 300)
  assert.equal(usage.layers['.out'].files, 2)
  assert.equal(usage.layers['.snapshots'].bytes, 300)
  assert.equal(usage.layers['.tools'].bytes, 50)
  assert.equal(usage.totalBytes, 650)
  assert.equal(usage.totalFiles, 4) // the user artifact is not counted
  assert.deepEqual(SERVICE_LAYERS, ['.out', '.snapshots', '.tools'])
})

test('usageForChat on a missing chat reads zero, not an error', () => {
  const ws = makeWorkspace()
  const { wd } = makeWatchdog(ws)
  const usage = wd.usageForChat('never-written')
  assert.equal(usage.totalBytes, 0)
  assert.equal(usage.totalFiles, 0)
})

test('checkInitiatedWrite passes inside the budgets and refuses over the .tools layer cap BEFORE the write', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', { '.tools': { 'big.sh': { size: 900 * 1024 } } })
  const { wd } = makeWatchdog(ws)
  assert.equal(wd.checkInitiatedWrite('chat-1', 100 * 1024), null) // 1.0M within 1M? exactly at — pass
  const refusal = wd.checkInitiatedWrite('chat-1', 200 * 1024)
  assert.ok(refusal !== null)
  assert.ok(refusal.includes('.tools/'), `names the layer: ${refusal}`)
  assert.ok(refusal.includes('would exceed'), 'names the boundary')
})

test('checkInitiatedWrite refuses over the per-chat service budget', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', {
    '.out': { 'o.txt': { size: 600 * 1024 } },
    '.tools': { 't.sh': { size: 100 * 1024 } }
  })
  const { wd } = makeWatchdog(ws) // chat cap 1 MB; adding 400 KB breaks it
  const refusal = wd.checkInitiatedWrite('chat-1', 400 * 1024)
  assert.ok(refusal !== null)
  assert.ok(refusal.includes('service budget'), `names the chat budget: ${refusal}`)
})

test('enforceChat rotates the .out layer by count cap, oldest first, young files protected', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', {
    '.out': {
      'oldest.txt': { size: 10, ageMs: 4 * 60 * 1000 },
      'old.txt': { size: 10, ageMs: 3 * 60 * 1000 },
      'mid.txt': { size: 10, ageMs: 2 * 60 * 1000 },
      'young.txt': { size: 10, ageMs: 30 * 1000 } // inside the 60-minute protection
    }
  })
  const { wd } = makeWatchdog(ws) // outMaxFiles 3, young protection 1 min
  const removed = wd.enforceChat('chat-1')
  assert.deepEqual(removed, ['.out/oldest.txt'])
  assert.deepEqual(layerFiles(ws, 'chat-1', '.out'), ['mid.txt', 'old.txt', 'young.txt'])
})

test('enforceChat applies the TTL to .out and keeps the pinned pointer alive', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', {
    '.out': {
      'pinned.txt': { size: 10, ageMs: 30 * DAY_MS },
      'stale.txt': { size: 10, ageMs: 30 * DAY_MS }
    }
  })
  const { wd } = makeWatchdog(ws) // outTTLDays 7
  wd.pinPointer('chat-1', 'pinned.txt')
  const removed = wd.enforceChat('chat-1')
  assert.deepEqual(removed, ['.out/stale.txt'])
  assert.deepEqual(layerFiles(ws, 'chat-1', '.out'), ['pinned.txt'])
})

test('enforceChat evicts by recovery cost when the per-chat budget breaks: .out before .tools', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', {
    '.out': { 'o1.txt': { size: 400 * 1024, ageMs: 2 * 60 * 1000 } },
    '.snapshots': { s1: { size: 400 * 1024, ageMs: 2 * 60 * 1000 } },
    '.tools': { 't1.sh': { size: 400 * 1024, ageMs: 2 * 60 * 1000 } }
  })
  const { wd } = makeWatchdog(ws, { budgetsOver: { serviceBudgetPerChatMB: 1 } }) // 1.2M total vs 1M cap
  const removed = wd.enforceChat('chat-1')
  assert.deepEqual(removed, ['.out/o1.txt'])
  assert.equal(wd.usageForChat('chat-1').totalBytes, 800 * 1024)
})

test('enforceChat respects diskBounds.enabled=false: no rotation, counters alive', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', {
    '.out': {
      'a.txt': { size: 10, ageMs: 30 * DAY_MS },
      'b.txt': { size: 10, ageMs: 30 * DAY_MS },
      'c.txt': { size: 10, ageMs: 30 * DAY_MS },
      'd.txt': { size: 10, ageMs: 30 * DAY_MS }
    }
  })
  const { wd } = makeWatchdog(ws, { budgetsOver: { diskBoundsEnabled: false } })
  const removed = wd.enforceChat('chat-1')
  assert.deepEqual(removed, [])
  assert.equal(wd.usageForChat('chat-1').totalBytes, 40)
})

test('enforceGlobal rotates orphan directories first, then by layer cost and LRU', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'live-chat', {
    '.tools': { 'keep.sh': { size: 900 * 1024, ageMs: 10 * 60 * 1000 } }
  })
  makeChat(ws, 'orphan-chat', {
    '.out': { 'o-old.txt': { size: 600 * 1024, ageMs: 5 * 60 * 1000 } },
    '.snapshots': { 's-new': { size: 600 * 1024, ageMs: 60 * 1000 } }
  })
  const { wd, events } = makeWatchdog(ws, { budgetsOver: { workspaceServiceBudgetMB: 1 } })
  wd.setKnownChats(new Set(['live-chat']))
  const summary = wd.fullWalk()
  assert.deepEqual(summary.orphans, ['orphan-chat'])
  // 2.1M vs 1M cap: the orphan's oldest .out goes first (600 KB), then the
  // orphan's snapshot (600 KB) — still 900 KB over → live-chat untouched
  // would leave 900 KB + … count precisely:
  assert.ok(events.some((e) => e.kind === 'backstop'))
  assert.deepEqual(layerFiles(ws, 'orphan-chat', '.out'), [])
  assert.deepEqual(layerFiles(ws, 'orphan-chat', '.snapshots'), [])
  assert.deepEqual(layerFiles(ws, 'live-chat', '.tools'), ['keep.sh'])
  assert.ok(wd.totalServiceBytes() <= 1 * 1024 * 1024)
})

test('sweepTick enforces dirty chats and reaps output temp files older than sweepReapTempHours', () => {
  const ws = makeWorkspace()
  const tempDir = makeTempDir()
  // 3 days old — past young protection (1 min), inside TTL (7 days).
  makeChat(ws, 'chat-1', {
    '.out': {
      'a.txt': { size: 10, ageMs: 4 * 60 * 1000 },
      'b.txt': { size: 10, ageMs: 3 * 60 * 1000 },
      'c.txt': { size: 10, ageMs: 2 * 60 * 1000 },
      'young.txt': { size: 10, ageMs: 30 * 1000 }
    }
  })
  const fresh = path.join(tempDir, 'kimi-dock-spool-fresh.txt')
  const stale = path.join(tempDir, 'kimi-dock-spool-stale.txt')
  const other = path.join(tempDir, 'somebody-else.txt')
  fs.writeFileSync(fresh, 'x')
  fs.writeFileSync(stale, 'x')
  fs.writeFileSync(other, 'x')
  const old = new Date(Date.now() - 48 * 3600 * 1000)
  fs.utimesSync(stale, old, old)
  const { wd } = makeWatchdog(ws, { tempDir })
  wd.invalidateChat('chat-1') // simulate a write since the last tick
  const result = wd.sweepTick()
  assert.equal(result.chats, 1)
  assert.equal(result.reapedTemp, 1)
  assert.ok(fs.existsSync(fresh))
  assert.ok(!fs.existsSync(stale))
  assert.ok(fs.existsSync(other), 'files outside the spool prefix are never reaped')
  // Count cap 3 over 4 files → the oldest non-young went; the young file
  // survives inside the protection window.
  assert.deepEqual(layerFiles(ws, 'chat-1', '.out'), ['b.txt', 'c.txt', 'young.txt'])
})

test('fullWalk drops caches for deleted chats and re-counts external edits', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', { '.out': { 'a.txt': { size: 100 } } })
  makeChat(ws, 'chat-2', { '.out': { 'b.txt': { size: 200 } } })
  const { wd } = makeWatchdog(ws)
  wd.fullWalk()
  assert.equal(wd.totalServiceBytes(), 300)
  // An external write lands where the watchdog is not looking:
  fs.writeFileSync(path.join(ws, 'chat-1', '.out', 'external.txt'), 'z'.repeat(50))
  fs.rmSync(path.join(ws, 'chat-2'), { recursive: true, force: true })
  wd.fullWalk()
  assert.equal(wd.totalServiceBytes(), 150, 'external edit counted, deleted chat dropped')
})

test('verifyPointer: ok, rotated-away, externally modified, unknown pointers', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', { '.out': { 'live.txt': { size: 100 } } })
  const { wd } = makeWatchdog(ws)
  assert.deepEqual(
    wd.verifyPointer('chat-1', '.out/live.txt'),
    { ok: true },
    'unknown pointer passes'
  )
  wd.notePointer('chat-1', 'live.txt', 100)
  assert.deepEqual(wd.verifyPointer('chat-1', '.out/live.txt'), { ok: true })
  fs.writeFileSync(path.join(ws, 'chat-1', '.out', 'live.txt'), 'z'.repeat(120))
  const modified = wd.verifyPointer('chat-1', '.out/live.txt')
  assert.equal(modified.ok, false)
  assert.ok('reason' in modified && modified.reason.includes('changed outside the app'))
  fs.unlinkSync(path.join(ws, 'chat-1', '.out', 'live.txt'))
  const gone = wd.verifyPointer('chat-1', '.out/live.txt')
  assert.equal(gone.ok, false)
  assert.ok('reason' in gone && gone.reason.includes('rotated away'))
})

test('rotateServiceLayer honours a pinned name only for TTL, not for the count cap', () => {
  const layerDir = path.join(makeWorkspace(), '.out')
  fs.mkdirSync(layerDir, { recursive: true })
  const now = Date.now()
  for (const [name, ageMs] of [
    ['pinned.txt', 30 * DAY_MS],
    ['a.txt', 20 * DAY_MS],
    ['b.txt', 10 * DAY_MS]
  ]) {
    const abs = path.join(layerDir, name)
    fs.writeFileSync(abs, 'x')
    const mtime = new Date(now - ageMs)
    fs.utimesSync(abs, mtime, mtime)
  }
  const removed = rotateServiceLayer(layerDir, {
    ttlDays: 7,
    maxFiles: 2,
    maxMB: 1024,
    youngMs: 0,
    nowMs: now,
    pinned: new Set(['pinned.txt'])
  })
  // TTL skips the pin but removes nothing else (a/b are 20/10 days — also
  // past TTL): both die; then the count cap is satisfied (1 ≤ 2).
  assert.deepEqual(removed.sort(), ['a.txt', 'b.txt'])
  assert.deepEqual(
    fs
      .readdirSync(layerDir)
      .filter((n) => !n.startsWith('.'))
      .sort(),
    ['pinned.txt']
  )
})

test('lowering the budget and calling enforceAll rotates in the same operation', () => {
  const ws = makeWorkspace()
  makeChat(ws, 'chat-1', {
    '.out': { 'o1.txt': { size: 900 * 1024, ageMs: 2 * 3600 * 1000 } },
    '.tools': { 't1.sh': { size: 200 * 1024, ageMs: 2 * 3600 * 1000 } }
  })
  // Within the current budgets nothing rotates:
  const calm = makeWatchdog(ws, { budgetsOver: { serviceBudgetPerChatMB: 2 } })
  calm.wd.usageForChat('chat-1')
  assert.deepEqual(calm.wd.enforceChat('chat-1'), [])
  assert.equal(calm.wd.usageForChat('chat-1').totalBytes, 1100 * 1024)
  // The user lowers the chat budget in Settings → the same operation
  // enforces it: the cheapest layer (.out/) goes first.
  const tighter = makeWatchdog(ws, { budgetsOver: { serviceBudgetPerChatMB: 0.2 } })
  tighter.wd.usageForChat('chat-1')
  const removed = tighter.wd.enforceAll()
  assert.equal(removed, 1)
  assert.deepEqual(layerFiles(ws, 'chat-1', '.out'), [], 'the .out layer went first')
  assert.ok(tighter.wd.totalServiceBytes() <= 0.2 * 1024 * 1024 + 1)
})
