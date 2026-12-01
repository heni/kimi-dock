/*
 * Unit tests for the unified process registry (src/main/procRegistry.ts):
 * the global concurrency gate, per-turn kill routing, the pidfile and the
 * startup/sweep reaper with pid+start-time verification (the pid-reuse
 * guard). The /proc and kill seams are injected — no real processes are
 * harmed. Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createProcRegistry } from '../.tmp/unit-build/main/procRegistry.js'

let tmpCounter = 0
function makePidfilePath() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `procreg-test-${process.pid}-${tmpCounter++}-`))
  return path.join(dir, 'process-registry.json')
}

const GRACE_MS = 10 * 60 * 1000

function makeRegistry(over = {}) {
  const logs = []
  const killed = []
  const state = {
    ticks: new Map(), // pid → startTicks (the fake /proc)
    now: 1_000_000,
    pidfilePath: makePidfilePath()
  }
  const registry = createProcRegistry({
    pidfilePath: state.pidfilePath,
    graceMs: () => GRACE_MS,
    log: (_category, message) => logs.push(message),
    now: () => state.now,
    readStartTicks: (pid) => state.ticks.get(pid) ?? null,
    killPid: (pid, signal) => {
      killed.push([pid, signal])
      state.ticks.delete(pid) // the process dies
    },
    ...over
  })
  return { registry, logs, killed, state }
}

function reg(id, pid, over = {}) {
  return {
    id,
    pid,
    startTicks: null,
    chatId: 'chat-1',
    turnId: null,
    command: 'echo hi',
    source: 'panel',
    startedAt: 1_000_000,
    kill: () => {},
    ...over
  }
}

test('canStart passes below the global limit and refuses at it, naming the budget', () => {
  const { registry } = makeRegistry()
  assert.equal(registry.canStart(4), null)
  for (const pid of [11, 12, 13, 14]) registry.register(reg(`p${pid}`, pid))
  const refusal = registry.canStart(4)
  assert.ok(refusal !== null)
  assert.ok(refusal.includes('runMaxConcurrentGlobal=4'), `names the budget: ${refusal}`)
  assert.equal(registry.activeCount(), 4)
  registry.unregister('p11')
  assert.equal(registry.canStart(4), null)
  assert.equal(registry.activeCount(), 3)
})

test('register captures the start-time identity via the /proc seam', () => {
  const { registry, state } = makeRegistry()
  state.ticks.set(42, 777)
  registry.register(reg('a', 42))
  const entry = registry.list().find((r) => r.id === 'a')
  assert.equal(entry.startTicks, 777)
})

test('killByTurn routes to the matching turn only', () => {
  const { registry, killed } = makeRegistry()
  registry.register(reg('t1', 21, { turnId: 'req-A', kill: () => killed.push([21, 'closure']) }))
  registry.register(reg('t2', 22, { turnId: 'req-B', kill: () => killed.push([22, 'closure']) }))
  registry.register(reg('t3', 23, { turnId: null, kill: () => killed.push([23, 'closure']) }))
  const n = registry.killByTurn('req-A', 'turn deadline')
  assert.equal(n, 1)
  assert.deepEqual(killed, [[21, 'closure']])
})

test('killAll kills every live record', () => {
  const { registry, killed } = makeRegistry()
  registry.register(reg('a', 31, { kill: () => killed.push(31) }))
  registry.register(reg('b', 32, { kill: () => killed.push(32) }))
  registry.killAll('app quit')
  assert.deepEqual(killed.sort(), [31, 32])
})

test('the pidfile round-trips without the kill closures', () => {
  const { registry, state } = makeRegistry()
  state.ticks.set(51, 100)
  registry.register(reg('a', 51, { turnId: 'req-X', command: 'make test' }))
  const raw = JSON.parse(fs.readFileSync(state.pidfilePath, 'utf8'))
  assert.equal(raw.version, 1)
  assert.equal(raw.entries.length, 1)
  assert.equal(raw.entries[0].pid, 51)
  assert.equal(raw.entries[0].startTicks, 100)
  assert.equal(raw.entries[0].command, 'make test')
  assert.equal(raw.entries[0].kill, undefined, 'closures never persist')
  registry.unregister('a')
  const after = JSON.parse(fs.readFileSync(state.pidfilePath, 'utf8'))
  assert.equal(after.entries.length, 0)
})

test('reapStrays kills a past-grace stray whose pid+start-time still match', () => {
  const { registry, killed, state } = makeRegistry()
  state.ticks.set(61, 555) // the stray is alive with its recorded identity
  fs.writeFileSync(
    state.pidfilePath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'stray-1',
          pid: 61,
          startTicks: 555,
          chatId: 'chat-9',
          turnId: 'req-old',
          command: 'sleep 300',
          source: 'tool',
          startedAt: 1_000_000 - GRACE_MS - 1000
        }
      ]
    })
  )
  const result = registry.reapStrays()
  assert.deepEqual(result, { checked: 1, reaped: 1 })
  assert.deepEqual(killed, [[61, 'SIGKILL']])
  assert.ok(!fs.existsSync(state.pidfilePath), 'empty after reap')
})

test('reapStrays does NOT kill when the pid was reused (start-time mismatch)', () => {
  const { registry, killed, state, logs } = makeRegistry()
  state.ticks.set(62, 999) // a DIFFERENT process owns the pid now
  fs.writeFileSync(
    state.pidfilePath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'stray-2',
          pid: 62,
          startTicks: 555,
          chatId: 'chat-9',
          turnId: null,
          command: 'sleep 300',
          source: 'panel',
          startedAt: 1_000_000 - GRACE_MS - 1000
        }
      ]
    })
  )
  const result = registry.reapStrays()
  assert.deepEqual(result, { checked: 1, reaped: 0 })
  assert.deepEqual(killed, [])
  assert.ok(
    logs.some((l) => l.includes('reused')),
    'the pid-reuse guard is logged'
  )
})

test('reapStrays keeps entries inside the grace window for a later pass', () => {
  const { registry, killed, state } = makeRegistry()
  state.ticks.set(63, 777)
  fs.writeFileSync(
    state.pidfilePath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'fresh',
          pid: 63,
          startTicks: 777,
          chatId: 'chat-9',
          turnId: null,
          command: 'long task',
          source: 'panel',
          startedAt: 1_000_000 - 1000 // inside the grace window
        }
      ]
    })
  )
  const result = registry.reapStrays()
  assert.deepEqual(result, { checked: 1, reaped: 0 })
  assert.deepEqual(killed, [])
  const kept = JSON.parse(fs.readFileSync(state.pidfilePath, 'utf8'))
  assert.equal(kept.entries.length, 1, 'the entry survives for the next pass')
  // Later, past the grace window, with the same identity → reaped:
  state.now = 1_000_000 + GRACE_MS + 2000
  const second = registry.reapStrays()
  assert.deepEqual(second, { checked: 1, reaped: 1 })
  assert.deepEqual(killed, [[63, 'SIGKILL']])
})

test('reapStrays drops entries whose process is already gone, silently', () => {
  const { registry, killed, state } = makeRegistry()
  // 64 is not in state.ticks → readStartTicks returns null → gone.
  fs.writeFileSync(
    state.pidfilePath,
    JSON.stringify({
      version: 1,
      entries: [
        {
          id: 'gone',
          pid: 64,
          startTicks: 555,
          chatId: 'chat-9',
          turnId: null,
          command: 'sleep 1',
          source: 'tool',
          startedAt: 1_000_000 - GRACE_MS - 1000
        }
      ]
    })
  )
  const result = registry.reapStrays()
  assert.deepEqual(result, { checked: 1, reaped: 0 })
  assert.deepEqual(killed, [])
  assert.ok(!fs.existsSync(state.pidfilePath))
})

test('reapStrays skips records the live registry still owns', () => {
  const { registry, killed, state } = makeRegistry()
  state.ticks.set(65, 888)
  registry.register(reg('live', 65, { turnId: 'req-now' }))
  const result = registry.reapStrays() // pidfile holds the live record
  assert.deepEqual(result, { checked: 1, reaped: 0 })
  assert.deepEqual(killed, [])
  assert.ok(registry.activeCount() === 1, 'the live record stays registered')
})

test('reapStrays with no pidfile is a no-op', () => {
  const { registry } = makeRegistry()
  assert.deepEqual(registry.reapStrays(), { checked: 0, reaped: 0 })
})
