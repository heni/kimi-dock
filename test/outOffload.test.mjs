/*
 * Unit tests for the `.out/` offload layer (src/main/outOffload.ts):
 * pointer naming, monotonic counters, head/tail slices and the
 * deterministic rotation (TTL → count → bytes, oldest first, young-file
 * protection). Real temp directories — no Electron.
 * Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { offloadToOut, rotateOutLayer, makeSlices } from '../.tmp/unit-build/main/outOffload.js'

const budgets = (over = {}) => ({
  outMaxFiles: 50,
  outMaxMB: 64,
  outTTLDays: 7,
  youngFileProtectionMinutes: 60,
  ...over
})

let counter = 0
function makeChat() {
  return fs.mkdtempSync(path.join(os.tmpdir(), `out-test-${process.pid}-${counter++}-`))
}

const listOut = (chatDir) =>
  fs
    .readdirSync(path.join(chatDir, '.out'))
    .filter((name) => !name.startsWith('.'))
    .sort()

test('offload writes .out/<date>-<seq>.txt and returns a pointer with slices', () => {
  const chatDir = makeChat()
  const result = offloadToOut(chatDir, 'full output here', budgets())
  assert.match(result.pointer, /^\.out\/\d{8}-1\.txt$/)
  assert.equal(result.bytes, 16)
  assert.equal(result.slices.head, 'full output here')
  assert.equal(result.slices.tail, '')
  assert.equal(fs.readFileSync(path.join(chatDir, result.pointer), 'utf8'), 'full output here')
})

test('the sequence is monotonic across writes', () => {
  const chatDir = makeChat()
  const first = offloadToOut(chatDir, 'a', budgets())
  const second = offloadToOut(chatDir, 'b', budgets())
  assert.match(first.pointer, /-1\.txt$/)
  assert.match(second.pointer, /-2\.txt$/)
  assert.deepEqual(listOut(chatDir), [path.basename(first.pointer), path.basename(second.pointer)])
})

test('slices carry head and tail for long content', () => {
  const content = `${'h'.repeat(5000)}${'m'.repeat(5000)}${'t'.repeat(5000)}`
  const slices = makeSlices(content)
  assert.equal(slices.head, 'h'.repeat(4096))
  assert.equal(slices.tail, 't'.repeat(4096))
})

test('rotation removes files older than the TTL', () => {
  const chatDir = makeChat()
  const old = offloadToOut(chatDir, 'old', budgets({ outTTLDays: 7 }))
  const oldAbs = path.join(chatDir, old.pointer)
  const eightDaysAgo = new Date(Date.now() - 8 * 24 * 60 * 60 * 1000)
  fs.utimesSync(oldAbs, eightDaysAgo, eightDaysAgo)
  const fresh = offloadToOut(chatDir, 'fresh', budgets({ outTTLDays: 7 }))
  assert.deepEqual(listOut(chatDir), [path.basename(fresh.pointer)])
})

test('the count cap removes the oldest files, young files survive', () => {
  const chatDir = makeChat()
  const now = new Date()
  const outDir = path.join(chatDir, '.out')
  fs.mkdirSync(outDir)
  const names = []
  for (let i = 0; i < 4; i++) {
    const name = `20261130-${i + 1}.txt`
    fs.writeFileSync(path.join(outDir, name), `c${i}`)
    const older = new Date(now.getTime() - (4 - i) * 60 * 1000) // oldest = lowest name
    fs.utimesSync(path.join(outDir, name), older, older)
    names.push(name)
  }
  const removed = rotateOutLayer(
    chatDir,
    budgets({ outMaxFiles: 3, youngFileProtectionMinutes: 0 }),
    now
  )
  assert.deepEqual(removed, [names[0]])
  assert.deepEqual(listOut(chatDir), names.slice(1))
})

test('young files are never rotated even beyond every cap', () => {
  const chatDir = makeChat()
  const now = new Date()
  const outDir = path.join(chatDir, '.out')
  fs.mkdirSync(outDir)
  for (let i = 0; i < 5; i++) {
    fs.writeFileSync(path.join(outDir, `20261130-${i + 1}.txt`), 'x'.repeat(1024))
    // All fresh: well inside the 60-minute protection window.
  }
  const removed = rotateOutLayer(
    chatDir,
    budgets({ outMaxFiles: 2, youngFileProtectionMinutes: 60 }),
    now
  )
  assert.deepEqual(removed, [])
  assert.equal(listOut(chatDir).length, 5)
})

test('the byte cap removes oldest files until under the limit', () => {
  const chatDir = makeChat()
  const now = new Date()
  const outDir = path.join(chatDir, '.out')
  fs.mkdirSync(outDir)
  const names = []
  for (let i = 0; i < 4; i++) {
    const name = `20261130-${i + 1}.txt`
    fs.writeFileSync(path.join(outDir, name), 'y'.repeat(1024))
    const older = new Date(now.getTime() - (4 - i) * 60 * 1000)
    fs.utimesSync(path.join(outDir, name), older, older)
    names.push(name)
  }
  const removed = rotateOutLayer(
    chatDir,
    budgets({ outMaxMB: 1 / 1024, youngFileProtectionMinutes: 0 }), // 1 KiB cap
    now
  )
  // 4 KiB total against a 1 KiB cap: the three oldest go, one stays.
  assert.equal(removed.length, 3)
  assert.deepEqual(listOut(chatDir), [names[3]])
})

test('rotation on a chat without .out/ is a no-op, not an error', () => {
  const chatDir = makeChat()
  assert.deepEqual(rotateOutLayer(chatDir, budgets(), new Date()), [])
})
