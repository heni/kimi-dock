/*
 * Unit tests for the service log sink (src/main/logSink.ts): append-only
 * lines, size-based rotation with the named archive count, limit updates.
 * Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { createLogSink } from '../.tmp/unit-build/main/logSink.js'

let tmpCounter = 0
function makeLogFile() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `logsink-test-${process.pid}-${tmpCounter++}-`))
  return path.join(dir, 'service.log')
}

test('a log line carries an ISO stamp, the category and a single line', () => {
  const file = makeLogFile()
  const sink = createLogSink(file, { maxBytes: 1024 * 1024, keepFiles: 2 })
  sink.log('disk', 'rotated 2 file(s)')
  const content = fs.readFileSync(file, 'utf8')
  assert.match(
    content,
    /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z \[disk\] rotated 2 file\(s\)\n$/
  )
})

test('control characters collapse into one greppable line', () => {
  const file = makeLogFile()
  const sink = createLogSink(file, { maxBytes: 1024 * 1024, keepFiles: 2 })
  sink.log('stream', 'line one\nline two\ttabbed')
  const lines = fs.readFileSync(file, 'utf8').split('\n')
  assert.equal(lines.length, 2) // content + trailing empty
  assert.ok(lines[0].includes('line one | line two | tabbed'))
})

test('exceeding maxBytes rotates the active file to .1', () => {
  const file = makeLogFile()
  const sink = createLogSink(file, { maxBytes: 80, keepFiles: 2 })
  sink.log('a', 'x'.repeat(60))
  assert.ok(fs.existsSync(file))
  assert.ok(!fs.existsSync(`${file}.1`))
  sink.log('b', 'y'.repeat(60)) // 60 + 60 > 80 → rotate first
  assert.ok(fs.existsSync(`${file}.1`))
  const archived = fs.readFileSync(`${file}.1`, 'utf8')
  assert.ok(archived.includes('[a]'))
  const active = fs.readFileSync(file, 'utf8')
  assert.ok(active.includes('[b]'))
})

test('rotation keeps at most keepFiles archives and shifts the order', () => {
  const file = makeLogFile()
  const sink = createLogSink(file, { maxBytes: 70, keepFiles: 2 })
  for (const tag of ['one', 'two', 'three', 'four']) {
    sink.log(tag, 'z'.repeat(50))
  }
  assert.ok(!fs.existsSync(`${file}.3`), 'no archive beyond keepFiles')
  const a1 = fs.readFileSync(`${file}.1`, 'utf8')
  const a2 = fs.readFileSync(`${file}.2`, 'utf8')
  assert.ok(a1.includes('[three]'), `.1 is the newest archive, got: ${a1}`)
  assert.ok(a2.includes('[two]'), `.2 is the older archive, got: ${a2}`)
  assert.ok(fs.readFileSync(file, 'utf8').includes('[four]'))
})

test('setLimits widens the budget and stops rotating', () => {
  const file = makeLogFile()
  const sink = createLogSink(file, { maxBytes: 70, keepFiles: 2 })
  sink.log('a', 'x'.repeat(60))
  sink.log('b', 'y'.repeat(60))
  assert.ok(fs.existsSync(`${file}.1`))
  sink.setLimits({ maxBytes: 1024 * 1024, keepFiles: 2 })
  sink.log('c', 'z'.repeat(60))
  sink.log('d', 'w'.repeat(60))
  const active = fs.readFileSync(file, 'utf8')
  assert.ok(active.includes('[b]') && active.includes('[c]') && active.includes('[d]'))
})

test('an empty category falls back to general', () => {
  const file = makeLogFile()
  const sink = createLogSink(file, { maxBytes: 1024, keepFiles: 1 })
  sink.log('', 'hello')
  assert.ok(fs.readFileSync(file, 'utf8').includes('[general]'))
})
