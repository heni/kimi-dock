/*
 * Unit tests for the AI Ask AI trigger helpers
 * (src/renderer/src/utils/askAiTrigger.ts): the prefill builder, the run-context
 * selector and the unsaved-buffers push.
 * Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  buildAskAiTrigger,
  selectAskAiContext,
  collectToolingBuffers,
  TOOLING_BUFFER_MAX_ENTRIES,
  TOOLING_BUFFER_MAX_CHARS
} from '../.tmp/unit-build/renderer/src/utils/askAiTrigger.js'
import { setDraft, clearAllDrafts } from '../.tmp/unit-build/renderer/src/utils/draftStore.js'

test('a failed run asks to diagnose it, with the command and its source', () => {
  const text = buildAskAiTrigger({
    file: 'src/test.go',
    command: 'go run src/test.go',
    source: 'builtin',
    exitCode: 1,
    signal: null
  })
  assert.equal(
    text,
    'Разберись с последним запуском `src/test.go`: exit 1, команда (built-in): `go run src/test.go`'
  )
})

test('a killed run names the signal instead of an exit code', () => {
  const text = buildAskAiTrigger({
    file: 'a.py',
    command: 'python a.py',
    source: 'free-form',
    exitCode: null,
    signal: 'SIGTERM'
  })
  assert.match(text, /killed \(SIGTERM\)/)
  assert.match(text, /команда \(free-form\)/)
})

test('no run yet says so', () => {
  const text = buildAskAiTrigger({
    file: 'main.go',
    command: 'go run main.go',
    source: 'run-json',
    exitCode: null,
    signal: null
  })
  assert.match(text, /запуск ещё не выполнялся/)
  assert.match(text, /команда \(run\.json\)/)
})

test('a successful run asks to explain the program', () => {
  const text = buildAskAiTrigger({
    file: 'src/test.go',
    command: 'go run src/test.go',
    source: 'builtin',
    exitCode: 0,
    signal: null
  })
  assert.match(text, /^Объясни, что делает программа в `src\/test\.go`/)
  assert.match(text, /exit 0/)
})

test('a long command is capped in the trigger', () => {
  const text = buildAskAiTrigger({
    file: 'a.sh',
    command: `echo ${'x'.repeat(500)}`,
    source: 'free-form',
    exitCode: 1,
    signal: null
  })
  assert.ok(text.length < 400)
  assert.match(text, /…`$/)
})

test('a run in flight says so instead of claiming no runs', () => {
  const text = buildAskAiTrigger({
    file: 'a.py',
    command: 'python a.py',
    source: 'builtin',
    exitCode: null,
    signal: null,
    running: true
  })
  assert.match(text, /запущен и ещё выполняется/)
  assert.doesNotMatch(text, /ещё не выполнялся/)
})

test('an exit code wins over the running flag (branch precedence)', () => {
  const text = buildAskAiTrigger({
    file: 'a.py',
    command: 'python a.py',
    source: 'builtin',
    exitCode: 0,
    signal: null,
    running: true
  })
  assert.match(text, /^Объясни, что делает программа/)
})

test('a dirty file adds the buffer notice to the trigger', () => {
  const text = buildAskAiTrigger({
    file: 'src/test.go',
    command: 'go run src/test.go',
    source: 'builtin',
    exitCode: 1,
    signal: null,
    fileDirty: true
  })
  assert.match(text, /несохранённые изменения в редакторе/)
  assert.match(text, /read вернёт актуальный буфер/)
})

test('a clean file adds no buffer notice (both branches)', () => {
  const failed = buildAskAiTrigger({
    file: 'a.py',
    command: 'python a.py',
    source: 'builtin',
    exitCode: 1,
    signal: null
  })
  const ok = buildAskAiTrigger({
    file: 'a.py',
    command: 'python a.py',
    source: 'builtin',
    exitCode: 0,
    signal: null,
    fileDirty: false
  })
  assert.doesNotMatch(failed, /несохранённые изменения/)
  assert.doesNotMatch(ok, /несохранённые изменения/)
})

// --- collectToolingBuffers ---

test('collectToolingBuffers returns only the chat’s own drafts', () => {
  clearAllDrafts()
  setDraft('c1', 'src/a.go', 'package main // edited', 'package main')
  setDraft('c1', 'b.txt', 'draft b', 'disk b')
  setDraft('c2', 'other.txt', 'other chat', 'x')
  assert.deepEqual(collectToolingBuffers('c1'), {
    'src/a.go': 'package main // edited',
    'b.txt': 'draft b'
  })
  clearAllDrafts()
})

test('collectToolingBuffers skips drafts over the size cap', () => {
  clearAllDrafts()
  setDraft('c1', 'big.txt', 'x'.repeat(TOOLING_BUFFER_MAX_CHARS + 1), 'small')
  setDraft('c1', 'ok.txt', 'fits', 'x')
  assert.deepEqual(collectToolingBuffers('c1'), { 'ok.txt': 'fits' })
  clearAllDrafts()
})

test('collectToolingBuffers caps the entry count', () => {
  clearAllDrafts()
  for (let i = 0; i < TOOLING_BUFFER_MAX_ENTRIES + 5; i++) {
    setDraft('c1', `f${String(i).padStart(3, '0')}.txt`, `content ${i}`, '')
  }
  assert.equal(Object.keys(collectToolingBuffers('c1')).length, TOOLING_BUFFER_MAX_ENTRIES)
  clearAllDrafts()
})

// --- selectAskAiContext ---

const exit = (over = {}) => ({
  code: 1,
  signal: null,
  file: 'a.py',
  command: 'python a.py',
  source: 'builtin',
  ...over
})

test('mid-run: the running command/source, no exit — whatever the previous run was', () => {
  const ctx = selectAskAiContext({
    running: true,
    runningFile: 'a.py',
    runningCtx: { command: 'python edited.py', source: 'free-form' },
    lastExit: exit({ code: 0 }),
    currentFile: 'a.py',
    currentCommand: 'python edited.py',
    currentSource: 'free-form'
  })
  assert.deepEqual(ctx, {
    command: 'python edited.py',
    source: 'free-form',
    exitCode: null,
    signal: null,
    running: true
  })
})

test('exited: the run’s own command and source, not the current line', () => {
  const ctx = selectAskAiContext({
    running: false,
    runningFile: null,
    runningCtx: { command: '', source: 'free-form' },
    lastExit: exit({ code: 2, command: 'python a.py', source: 'run-json' }),
    currentFile: 'a.py',
    currentCommand: 'python edited.py',
    currentSource: 'free-form'
  })
  assert.deepEqual(ctx, {
    command: 'python a.py',
    source: 'run-json',
    exitCode: 2,
    signal: null,
    running: false
  })
})

test('no run for this file: the current line, no exit', () => {
  const ctx = selectAskAiContext({
    running: false,
    runningFile: null,
    runningCtx: { command: '', source: 'free-form' },
    lastExit: exit({ file: 'other.py' }),
    currentFile: 'a.py',
    currentCommand: 'python a.py',
    currentSource: 'builtin'
  })
  assert.deepEqual(ctx, {
    command: 'python a.py',
    source: 'builtin',
    exitCode: null,
    signal: null,
    running: false
  })
})

test('a run in flight for ANOTHER file does not leak: this file’s exit is used', () => {
  const ctx = selectAskAiContext({
    running: true,
    runningFile: 'other.py',
    runningCtx: { command: 'python other.py', source: 'builtin' },
    lastExit: exit({ code: 1 }),
    currentFile: 'a.py',
    currentCommand: 'python a.py',
    currentSource: 'builtin'
  })
  assert.deepEqual(ctx, {
    command: 'python a.py',
    source: 'builtin',
    exitCode: 1,
    signal: null,
    running: false
  })
})

// --- buildFirstArtifactTrigger ---

test('the empty-chat prefill tells the model the directory appears on the first write', async () => {
  const { buildFirstArtifactTrigger } =
    await import('../.tmp/unit-build/renderer/src/utils/askAiTrigger.js')
  const text = buildFirstArtifactTrigger()
  assert.match(text, /write создаст директорию автоматически/)
  assert.match(text, /read без аргументов/)
})
