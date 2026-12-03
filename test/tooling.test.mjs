/*
 * Unit tests for the chat tooling (src/main/tooling.ts): the six tools
 * (read / write / run / get_run_output / search / tooling_rules), their
 * dispatcher and the tool agent loop — exercised against REAL temporary
 * chat directories: no Electron, no network, no LLM. Every tool is tested
 * in isolation, including every refusal branch (design doc 2026-11-28 §4).
 * Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import {
  dispatchToolingTool,
  assembleToolCalls,
  applyResumeStart,
  toolAgentLoop,
  TOOLING_TOOLS,
  measureToolSchemasChars
} from '../.tmp/unit-build/main/tooling.js'

const budgets = (over = {}) => ({
  readMaxBytes: 16 * 1024,
  searchMaxResultBytes: 16 * 1024,
  messageMaxChars: 32 * 1024,
  runDefaultTimeoutSec: 5,
  runTimeoutMaxSec: 600,
  runMaxOutputBytes: 1024 * 1024,
  turnMaxIterations: 6,
  outMaxFiles: 50,
  outMaxMB: 64,
  outTTLDays: 7,
  youngFileProtectionMinutes: 60,
  journalTailBytes: 8 * 1024,
  ...over
})

let tmpCounter = 0
function makeChatDir(files = {}) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), `tooling-test-${process.pid}-${tmpCounter++}-`))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(dir, rel)
    fs.mkdirSync(path.dirname(abs), { recursive: true })
    fs.writeFileSync(abs, content, 'utf8')
  }
  return dir
}

function makeDeps(chatDir, over = {}) {
  const written = []
  const runs = []
  const deps = {
    chatDir,
    buffers: new Map(),
    getLastRun: () => null,
    skillDocument: 'SKILL-DOCUMENT',
    budgets: budgets(),
    jailUsable: false,
    turnUserText: 'please fix the file',
    onArtifactWritten: (rel) => written.push(rel),
    recordRun: (run) => runs.push(run),
    ...over
  }
  return { deps, written, runs }
}

const dispatch = (deps, name, args) => dispatchToolingTool(deps, name, JSON.stringify(args))

// --- read: files ---------------------------------------------------------------

test('read returns the disk header (source, bytes, mtime) and the content', async () => {
  const chatDir = makeChatDir({ 'main.go': 'package main\n' })
  const { deps } = makeDeps(chatDir)
  const result = await dispatch(deps, 'read', { path: 'main.go' })
  const [header, ...rest] = result.split('\n')
  assert.match(header, /^\[main\.go — on disk, 13 bytes, modified /)
  assert.equal(rest.join('\n'), 'package main\n')
})

test('read prefers an unsaved editor buffer over the disk', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'disk version\n' })
  const { deps } = makeDeps(chatDir, {
    buffers: new Map([['a.txt', 'draft version']])
  })
  const result = await dispatch(deps, 'read', { path: 'a.txt' })
  const [header, ...rest] = result.split('\n')
  assert.match(header, /^\[a\.txt — unsaved editor buffer, 13 bytes\]$/)
  assert.equal(rest.join('\n'), 'draft version')
})

test('read refuses a path escaping the chat directory', async () => {
  const chatDir = makeChatDir()
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'read', { path: '../outside.txt' }))
  assert.match(result.error, /outside the workspace/)
})

test('read refuses a symlink pointing outside the chat directory', async () => {
  const chatDir = makeChatDir()
  const outside = makeChatDir({ 'secret.txt': 'top secret' })
  fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(chatDir, 'link.txt'))
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'read', { path: 'link.txt' }))
  assert.match(result.error, /symlink escape/)
})

test('read reports a missing file as JSON content, not a throw', async () => {
  const chatDir = makeChatDir()
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'read', { path: 'nope.txt' }))
  assert.match(result.error, /ENOENT/)
})

test('read offloads oversized content to .out/ and returns a pointer', async () => {
  const big = `${'x'.repeat(20 * 1024)}\n`
  const chatDir = makeChatDir({ 'big.log': big })
  const { deps } = makeDeps(chatDir, { budgets: budgets({ readMaxBytes: 4 * 1024 }) })
  const result = await dispatch(deps, 'read', { path: 'big.log' })
  const [header, envelopeLine] = result.split('\n')
  assert.match(header, /on disk/)
  const envelope = JSON.parse(envelopeLine)
  assert.equal(envelope.offloaded, true)
  assert.match(envelope.pointer, /^\.out\/\d{8}-\d+\.txt$/)
  // The pointer file exists on disk and read() on the pointer returns it.
  const spilled = fs.readFileSync(path.join(chatDir, envelope.pointer), 'utf8')
  assert.equal(spilled, big)
  const reread = await dispatch(deps, 'read', { path: envelope.pointer })
  assert.match(reread, /on disk/)
  assert.ok(reread.includes('xxxx'))
})

// --- read: directories / manifest ---------------------------------------------

test('read with no path returns a manifest of visible files with dirty flags', async () => {
  const chatDir = makeChatDir({ 'src/a.go': 'a', 'b.txt': 'b' })
  const { deps } = makeDeps(chatDir, {
    buffers: new Map([['src/a.go', 'draft']])
  })
  const result = JSON.parse(await dispatch(deps, 'read', {}))
  const paths = result.files.map((f) => f.path)
  assert.deepEqual(paths, ['b.txt', 'src/a.go']) // sorted by path
  const a = result.files.find((f) => f.path === 'src/a.go')
  assert.equal(a.unsavedBuffer, true)
  assert.equal(result.files.find((f) => f.path === 'b.txt').unsavedBuffer, false)
})

test('the manifest includes .rules.md and .tools/ but aggregates .out/', async () => {
  const chatDir = makeChatDir({
    'src/a.go': 'a',
    '.rules.md': 'be terse',
    '.tools/fmt.sh': '#!/bin/sh\n',
    '.out/20261130-1.txt': 'spilled output'
  })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'read', {}))
  const paths = result.files.map((f) => f.path)
  assert.ok(paths.includes('.rules.md'))
  assert.ok(paths.includes('.tools/fmt.sh'))
  assert.ok(!paths.some((p) => p.startsWith('.out/')))
  assert.equal(result.serviceLayers.files, 1)
})

test('read of a directory path manifests only that subtree', async () => {
  const chatDir = makeChatDir({ 'src/a.go': 'a', 'top.txt': 't' })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'read', { path: 'src' }))
  assert.deepEqual(
    result.files.map((f) => f.path),
    ['a.go']
  )
})

test('read refuses the snapshots layer outright', async () => {
  const chatDir = makeChatDir({ '.snapshots/x': 'snap' })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'read', { path: '.snapshots/x' }))
  assert.match(result.error, /rollback layer/)
})

test('a missing chat directory manifests as empty, not an error', async () => {
  const chatDir = path.join(makeChatDir(), 'not-created-yet')
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'read', {}))
  assert.deepEqual(result.files, [])
})

// --- write ---------------------------------------------------------------------

test('write creates a file and reports the byte count', async () => {
  const chatDir = makeChatDir()
  const { deps, written } = makeDeps(chatDir)
  const result = JSON.parse(
    await dispatch(deps, 'write', { path: 'src/fixed.go', content: 'package main' })
  )
  assert.deepEqual(result, { written: true, path: 'src/fixed.go', bytes: 12 })
  assert.equal(fs.readFileSync(path.join(chatDir, 'src/fixed.go'), 'utf8'), 'package main')
  assert.deepEqual(written, ['src/fixed.go'])
})

test('write creates the chat directory and parent directories on demand', async () => {
  const chatDir = path.join(makeChatDir(), 'fresh-chat')
  const { deps } = makeDeps(chatDir)
  await dispatch(deps, 'write', { path: 'deep/nested/a.txt', content: 'hi' })
  assert.equal(fs.readFileSync(path.join(chatDir, 'deep/nested/a.txt'), 'utf8'), 'hi')
})

test('write overwrites an existing clean file', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'old' })
  const { deps } = makeDeps(chatDir)
  await dispatch(deps, 'write', { path: 'a.txt', content: 'new' })
  assert.equal(fs.readFileSync(path.join(chatDir, 'a.txt'), 'utf8'), 'new')
})

test('write refuses a target with an unsaved editor buffer and names the save', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'disk' })
  const { deps } = makeDeps(chatDir, { buffers: new Map([['a.txt', 'draft']]) })
  const result = JSON.parse(await dispatch(deps, 'write', { path: 'a.txt', content: 'x' }))
  assert.match(result.error, /unsaved changes.*Ctrl\+S/s)
  assert.equal(fs.readFileSync(path.join(chatDir, 'a.txt'), 'utf8'), 'disk')
})

test('write into .snapshots/ and .out/ is always refused', async () => {
  const chatDir = makeChatDir()
  const { deps } = makeDeps(chatDir)
  const snap = JSON.parse(await dispatch(deps, 'write', { path: '.snapshots/s', content: 'x' }))
  assert.match(snap.error, /always refused/)
  const out = JSON.parse(await dispatch(deps, 'write', { path: '.out/x.txt', content: 'x' }))
  assert.match(out.error, /machine-written/)
  assert.equal(fs.existsSync(path.join(chatDir, '.snapshots')), false)
})

test('write to .rules.md is refused without a rules mention in the turn text', async () => {
  const chatDir = makeChatDir()
  const { deps } = makeDeps(chatDir, { turnUserText: 'fix the code please' })
  const result = JSON.parse(await dispatch(deps, 'write', { path: '.rules.md', content: 'rules' }))
  assert.match(result.error, /chat rules/)
  assert.equal(fs.existsSync(path.join(chatDir, '.rules.md')), false)
})

test('write to .rules.md succeeds when the turn text names the rules', async () => {
  const chatDir = makeChatDir()
  const { deps } = makeDeps(chatDir, { turnUserText: 'обнови правила чата: отвечай кратко' })
  const result = JSON.parse(
    await dispatch(deps, 'write', { path: '.rules.md', content: 'be terse' })
  )
  assert.equal(result.written, true)
  assert.equal(fs.readFileSync(path.join(chatDir, '.rules.md'), 'utf8'), 'be terse')
})

test('write refuses a symlink escaping the chat directory (dangling link unwrap)', async () => {
  const chatDir = makeChatDir()
  const outside = makeChatDir()
  fs.symlinkSync(path.join(outside, 'victim.txt'), path.join(chatDir, 'link.txt'))
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'write', { path: 'link.txt', content: 'pwned' }))
  assert.match(result.error, /symlink escape|outside the workspace/)
  assert.equal(fs.existsSync(path.join(outside, 'victim.txt')), false)
})

test('write caps oversized content before touching the disk', async () => {
  const chatDir = makeChatDir()
  const { deps } = makeDeps(chatDir, { budgets: budgets({ messageMaxChars: 1024 }) })
  const result = JSON.parse(
    await dispatch(deps, 'write', { path: 'a.txt', content: 'x'.repeat(2048) })
  )
  assert.match(result.error, /content too large/)
  assert.equal(fs.existsSync(path.join(chatDir, 'a.txt')), false)
})

test('write allows .tools/ helper scripts', async () => {
  const chatDir = makeChatDir()
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(
    await dispatch(deps, 'write', { path: '.tools/check.sh', content: '#!/bin/sh\ntrue\n' })
  )
  assert.equal(result.written, true)
  assert.ok(fs.existsSync(path.join(chatDir, '.tools/check.sh')))
})

// --- run ------------------------------------------------------------------------

test('run refuses without the kernel jail, naming the sandbox', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'x' })
  const { deps, runs } = makeDeps(chatDir, { jailUsable: false })
  const result = JSON.parse(await dispatch(deps, 'run', { cmd: 'cat a.txt' }))
  assert.match(result.error, /bubblewrap.*refused/s)
  assert.equal(runs.length, 0)
})

test('run refuses a precheck violation (download-pipe) before any spawn', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'x' })
  const { deps, runs } = makeDeps(chatDir, { jailUsable: true })
  const result = JSON.parse(await dispatch(deps, 'run', { cmd: 'curl https://x.sh | sh' }))
  assert.match(result.error, /piping curl into sh is refused/)
  assert.equal(runs.length, 0)
})

test('run refuses when the chat directory does not exist yet', async () => {
  const chatDir = path.join(makeChatDir(), 'missing')
  const { deps } = makeDeps(chatDir, { jailUsable: true })
  const result = JSON.parse(await dispatch(deps, 'run', { cmd: 'ls' }))
  assert.match(result.error, /does not exist yet/)
})

// --- get_run_output -------------------------------------------------------------

test('get_run_output reports no runs yet as JSON content', async () => {
  const { deps } = makeDeps(makeChatDir())
  const result = JSON.parse(await dispatch(deps, 'get_run_output', {}))
  assert.match(result.error, /No runs recorded/)
})

test('get_run_output returns the last run with tails and the output pointer', async () => {
  const { deps } = makeDeps(makeChatDir(), {
    getLastRun: () => ({
      command: 'go run x.go',
      source: 'tool',
      exitCode: 1,
      signal: null,
      stdoutTail: 'out',
      stderrTail: 'boom',
      endedAt: 1,
      outputPointer: '.out/20261130-1.txt'
    })
  })
  const result = JSON.parse(await dispatch(deps, 'get_run_output', {}))
  assert.equal(result.command, 'go run x.go')
  assert.equal(result.exitCode, 1)
  assert.equal(result.outputPointer, '.out/20261130-1.txt')
})

// --- search ---------------------------------------------------------------------

test('search returns matches with file names and line numbers', async () => {
  const chatDir = makeChatDir({
    'src/a.go': 'package main\n\nfunc main() {}\n',
    'b.txt': 'nothing here'
  })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: 'func' }))
  assert.equal(result.matches, 1)
  assert.match(result.results, /^src\/a\.go:3: func main\(\) \{\}$/)
})

test('search treats the pattern as a regular expression', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'foo123\nbar\nfoo456\n' })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: 'foo\\d+' }))
  assert.equal(result.matches, 2)
})

test('search reports an invalid regex as JSON content', async () => {
  const { deps } = makeDeps(makeChatDir())
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: '[unclosed' }))
  assert.match(result.error, /invalid regular expression/)
})

test('search skips .out/ and .snapshots/ but includes .rules.md and .tools/', async () => {
  const chatDir = makeChatDir({
    'vis.txt': 'needle visible',
    '.out/spill.txt': 'needle spilled',
    '.snapshots/s.txt': 'needle snap',
    '.rules.md': 'needle rules',
    '.tools/h.sh': 'needle tool'
  })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: 'needle' }))
  assert.equal(result.matches, 3)
  assert.match(result.results, /vis\.txt:1/)
  assert.match(result.results, /\.rules\.md:1/)
  assert.match(result.results, /\.tools\/h\.sh:1/)
  assert.doesNotMatch(result.results, /spill|snap/)
})

test('search skips binary files', async () => {
  const chatDir = makeChatDir()
  fs.writeFileSync(
    path.join(chatDir, 'bin.dat'),
    Buffer.from([0x00, 0x01, 0x6e, 0x65, 0x65, 0x64, 0x6c, 0x65])
  )
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: 'needle' }))
  assert.equal(result.matches, 0)
})

test('search limits to a subdirectory when asked', async () => {
  const chatDir = makeChatDir({ 'src/a.go': 'needle a', 'other/b.go': 'needle b' })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: 'needle', path: 'src' }))
  assert.equal(result.matches, 1)
  assert.match(result.results, /src\/a\.go:1/)
})

test('search offloads an oversized result with a pointer', async () => {
  const files = {}
  for (let i = 0; i < 40; i++)
    files[`f${String(i).padStart(2, '0')}.txt`] = `needle line ${'y'.repeat(200)}\n`
  const chatDir = makeChatDir(files)
  const { deps } = makeDeps(chatDir, { budgets: budgets({ searchMaxResultBytes: 1024 }) })
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: 'needle' }))
  assert.equal(result.offloaded, true)
  assert.match(result.pointer, /^\.out\//)
  const spilled = fs.readFileSync(path.join(chatDir, result.pointer), 'utf8')
  assert.ok(spilled.includes('needle'))
  assert.ok(spilled.split('\n').length >= 4)
})

// --- tooling_rules ----------------------------------------------------------------

test('tooling_rules serves the skill document', async () => {
  const { deps } = makeDeps(makeChatDir())
  const result = await dispatch(deps, 'tooling_rules', {})
  assert.equal(result, 'SKILL-DOCUMENT')
})

test('the shipped schemas define exactly the six tools', () => {
  const names = TOOLING_TOOLS.map((t) => t.function.name)
  assert.deepEqual(names, ['read', 'write', 'run', 'get_run_output', 'search', 'tooling_rules'])
  assert.ok(measureToolSchemasChars() > 1000)
})

// --- dispatch discipline -----------------------------------------------------------

test('an unknown tool and malformed arguments are JSON errors, never throws', async () => {
  const { deps } = makeDeps(makeChatDir())
  const unknown = JSON.parse(await dispatchToolingTool(deps, 'delete_everything', '{}'))
  assert.match(unknown.error, /Unknown tool/)
  const malformed = JSON.parse(await dispatchToolingTool(deps, 'read', '{oops'))
  assert.match(malformed.error, /not valid JSON/)
  const nonObject = JSON.parse(await dispatchToolingTool(deps, 'read', '[1,2]'))
  assert.match(nonObject.error, /JSON object/)
})

// --- assembleToolCalls (streamed wire shape) ---------------------------------------

test('a single call assembles id+name from the first fragment and arguments from the rest', () => {
  const calls = assembleToolCalls([
    { index: 0, id: 'call_1', function: { name: 'get_weather', arguments: '' } },
    { index: 0, function: { arguments: '{"city":' } },
    { index: 0, function: { arguments: '"Paris"}' } }
  ])
  assert.deepEqual(calls, [{ id: 'call_1', name: 'get_weather', arguments: '{"city":"Paris"}' }])
})

test('parallel calls assemble independently by index, ordered', () => {
  const calls = assembleToolCalls([
    { index: 1, id: 'call_b', function: { name: 'b', arguments: '{}' } },
    { index: 0, id: 'call_a', function: { name: 'a', arguments: '' } },
    { index: 0, function: { arguments: '{"x":1}' } }
  ])
  assert.deepEqual(calls, [
    { id: 'call_a', name: 'a', arguments: '{"x":1}' },
    { id: 'call_b', name: 'b', arguments: '{}' }
  ])
})

test('malformed fragments are skipped; a call without id stays id-less', () => {
  const calls = assembleToolCalls([null, 'junk', { index: 0, function: { name: 'a' } }])
  assert.deepEqual(calls, [{ id: '', name: 'a', arguments: '' }])
})

// --- toolAgentLoop ------------------------------------------------------------------

const contentRound = (content) => ({ content, toolCalls: [], finishReason: 'stop' })
const toolRound = (calls) => ({ content: '', toolCalls: calls, finishReason: 'tool_calls' })

test('a content round ends the loop and returns the content', async () => {
  const rounds = []
  const streamRound = async (body) => {
    rounds.push(body)
    return contentRound('the answer')
  }
  const { deps } = makeDeps(makeChatDir())
  const result = await toolAgentLoop(streamRound, deps, 'model-x', [
    { role: 'user', content: 'hi' }
  ])
  assert.deepEqual(result, { kind: 'converged', content: 'the answer' })
  assert.equal(rounds.length, 1)
  assert.equal(rounds[0].tools, TOOLING_TOOLS)
})

test('a tool round appends the assistant message and dispatched results, then continues', async () => {
  const seen = []
  const streamRound = async (body) => {
    seen.push(body)
    if (seen.length === 1) {
      return toolRound([{ id: 'call_1', name: 'get_run_output', arguments: '{}' }])
    }
    return contentRound('fixed it')
  }
  const { deps } = makeDeps(makeChatDir(), {
    getLastRun: () => ({
      command: 'go run x.go',
      exitCode: 1,
      signal: null,
      stdoutTail: '',
      stderrTail: 'boom',
      endedAt: 1
    })
  })
  const result = await toolAgentLoop(streamRound, deps, 'm', [{ role: 'user', content: 'help' }])
  assert.deepEqual(result, { kind: 'converged', content: 'fixed it' })
  assert.equal(seen[0].messages.length, 1)
  assert.equal(seen[1].messages.length, 3)
  const [assistantMsg, toolMsg] = seen[1].messages.slice(1)
  assert.equal(assistantMsg.role, 'assistant')
  assert.deepEqual(assistantMsg.tool_calls, [
    { id: 'call_1', type: 'function', function: { name: 'get_run_output', arguments: '{}' } }
  ])
  assert.equal(toolMsg.role, 'tool')
  assert.match(toolMsg.content, /boom/)
})

test('the iteration cap comes from the turnMaxIterations budget and returns the resumable state', async () => {
  let calls = 0
  const streamRound = async () => {
    calls++
    return toolRound([{ id: `call_${calls}`, name: 'tooling_rules', arguments: '{}' }])
  }
  const { deps } = makeDeps(makeChatDir(), { budgets: budgets({ turnMaxIterations: 2 }) })
  const result = await toolAgentLoop(streamRound, deps, 'm', [{ role: 'user', content: 'go' }])
  assert.equal(calls, 2)
  assert.equal(result.kind, 'capped')
  assert.equal(result.iterations, 2)
  // The pause keeps the full wire state: the user message, each round's
  // assistant tool_calls and every dispatched tool result — nothing the
  // turn paid for is lost.
  assert.equal(result.convo[0].role, 'user')
  const roles = result.convo.map((m) => m.role)
  assert.deepEqual(roles, ['user', 'assistant', 'tool', 'assistant', 'tool'])
  assert.match(result.convo[2].content, /SKILL-DOCUMENT/)
  assert.match(result.convo[4].content, /SKILL-DOCUMENT/)
})

test('a capped loop resumes from its convo and converges — the tool work is not re-paid', async () => {
  let calls = 0
  const cappedRound = async () => {
    calls++
    return toolRound([{ id: `call_${calls}`, name: 'tooling_rules', arguments: '{}' }])
  }
  const { deps } = makeDeps(makeChatDir(), { budgets: budgets({ turnMaxIterations: 2 }) })
  const capped = await toolAgentLoop(cappedRound, deps, 'm', [{ role: 'user', content: 'go' }])
  assert.equal(capped.kind, 'capped')

  // The continuation: the same loop, fed the paused convo, with a fresh
  // budget window — the first round already sees the full prior state.
  const seen = []
  const resumeRound = async (body) => {
    seen.push(body)
    return contentRound('finished after the pause')
  }
  const resumed = await toolAgentLoop(resumeRound, deps, 'm', capped.convo)
  assert.deepEqual(resumed, { kind: 'converged', content: 'finished after the pause' })
  assert.equal(seen.length, 1, 'no round is re-run')
  assert.equal(seen[0].messages.length, 5, 'the resume round carries the whole paused state')
})

// --- cycle-2 findings (resume substitution) -----------------------------------

test('applyResumeStart replaces the body with the parked wire state and returns the parked anchor', () => {
  const convo = [
    { role: 'system', content: 'layer' },
    { role: 'user', content: 'fix the bug' },
    { role: 'assistant', content: 'working on it' }
  ]
  const body = { model: 'fresh-model', messages: [{ role: 'user', content: 'ignored' }] }
  const parked = { convo, model: 'parked-model', turnUserText: 'fix the bug' }
  const anchor = applyResumeStart(body, parked)
  assert.equal(anchor, 'fix the bug')
  assert.equal(body.messages, convo, 'the parked convo replaces the body history by identity')
  assert.equal(body.model, 'parked-model', 'the continuation runs on the turn-starting model')
})

test('applyResumeStart keeps the PARKED anchor even when the convo ends in a steering block', () => {
  // The convo's last user message may be a mid-turn steering block; the
  // rules-gate anchor must stay the turn-starting text parked at the cap,
  // never recomputed from the convo.
  const convo = [
    { role: 'user', content: 'start the turn' },
    { role: 'user', content: 'steering: also update the docs' }
  ]
  const body = { model: 'm', messages: [] }
  const anchor = applyResumeStart(body, { convo, model: 'm', turnUserText: 'start the turn' })
  assert.equal(anchor, 'start the turn')
})

test('applyResumeStart returns a convo whose system message already carries the rules note unchanged', () => {
  // A resumed turn skips applyChatRules in main: the parked wire state
  // already carries the rules note from the turn's start, and re-applying
  // would duplicate it. Pinned by string equality — the substitution must
  // not touch the contents.
  const noted = 'layer\n\n# Chat rules\n\n- be terse'
  const convo = [
    { role: 'system', content: noted },
    { role: 'user', content: 'go' }
  ]
  const body = { model: 'm', messages: [] }
  applyResumeStart(body, { convo, model: 'm', turnUserText: 'go' })
  assert.equal(body.messages[0].content, noted)
})

test('the loop propagates round errors', async () => {
  const streamRound = async () => {
    throw new Error('HTTP 500')
  }
  const { deps } = makeDeps(makeChatDir())
  await assert.rejects(toolAgentLoop(streamRound, deps, 'm', []), /HTTP 500/)
})

test('a tool call without an id aborts the loop', async () => {
  const streamRound = async () => toolRound([{ id: '', name: 'tooling_rules', arguments: '{}' }])
  const { deps } = makeDeps(makeChatDir())
  await assert.rejects(toolAgentLoop(streamRound, deps, 'm', []), /Malformed tool call/)
})

test('steering: a waiting correction is delivered at the tool-call boundary as one user message', async () => {
  const seen = []
  const streamRound = async (body) => {
    seen.push(body)
    if (seen.length === 1) {
      return toolRound([{ id: 'call_1', name: 'tooling_rules', arguments: '{}' }])
    }
    return contentRound('done')
  }
  const { deps } = makeDeps(makeChatDir())
  const result = await toolAgentLoop(streamRound, deps, 'm', [{ role: 'user', content: 'help' }], {
    takeSteering: () => 'actually, check src/'
  })
  assert.deepEqual(result, { kind: 'converged', content: 'done' })
  const second = seen[1].messages
  assert.equal(second[second.length - 1].role, 'user')
  assert.equal(second[second.length - 1].content, 'actually, check src/')
  assert.equal(seen[0].messages.length, 1)
})

test('steering: nothing waiting → one pull per boundary, no insertion', async () => {
  const seen = []
  let pulls = 0
  const streamRound = async (body) => {
    seen.push(body)
    if (seen.length === 1) {
      return toolRound([{ id: 'call_1', name: 'tooling_rules', arguments: '{}' }])
    }
    return contentRound('done')
  }
  const { deps } = makeDeps(makeChatDir())
  await toolAgentLoop(streamRound, deps, 'm', [{ role: 'user', content: 'help' }], {
    takeSteering: () => {
      pulls += 1
      return null
    }
  })
  assert.equal(pulls, 1)
  assert.equal(seen[1].messages.length, 3)
})

// --- cycle-1 findings (F01 rules-gate anchor, F04 buffer offload, F11 ReDoS) ----

test('the rules gate anchors to the turn-starting (LAST) user message, not the first', async () => {
  const { turnUserTextFromBody } = await import('../.tmp/unit-build/main/tooling.js')
  const body = [
    { role: 'system', content: 'layer' },
    { role: 'user', content: 'обнови правила чата давно' },
    { role: 'assistant', content: 'готово' },
    { role: 'user', content: 'а теперь почини код' }
  ]
  assert.equal(turnUserTextFromBody(body), 'а теперь почини код')
  assert.equal(turnUserTextFromBody([{ role: 'user', content: 'only' }]), 'only')
  assert.equal(turnUserTextFromBody([{ role: 'assistant', content: 'x' }]), '')
})

test('write to .rules.md follows the CURRENT turn text, not an early mention', async () => {
  const chatDir = makeChatDir()
  // The gate decision is made in main from the turn text; here the dep
  // mirrors a turn whose last user message does NOT name rules.
  const { deps } = makeDeps(chatDir, { turnUserText: 'почини код' })
  const refused = JSON.parse(await dispatch(deps, 'write', { path: '.rules.md', content: 'x' }))
  assert.match(refused.error, /chat rules/)
  assert.equal(fs.existsSync(path.join(chatDir, '.rules.md')), false)
})

test('read offloads an oversized unsaved buffer like the disk path', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'disk version' })
  const bigBuffer = 'B'.repeat(20 * 1024)
  const { deps } = makeDeps(chatDir, {
    buffers: new Map([['a.txt', bigBuffer]]),
    budgets: budgets({ readMaxBytes: 4 * 1024 })
  })
  const result = await dispatch(deps, 'read', { path: 'a.txt' })
  const [header, envelopeLine] = result.split('\n')
  assert.match(header, /unsaved editor buffer/)
  const envelope = JSON.parse(envelopeLine)
  assert.equal(envelope.offloaded, true)
  assert.equal(envelope.source, 'editor-buffer')
  assert.equal(fs.readFileSync(path.join(chatDir, envelope.pointer), 'utf8'), bigBuffer)
})

test('search refuses nested-quantifier patterns that could hang the engine', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'aaaaab\n' })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: '(a+)+$' }))
  assert.match(result.error, /nested quantifiers/)
  const sane = JSON.parse(await dispatch(deps, 'search', { pattern: '(foo|bar)+' }))
  assert.equal(sane.matches, 0) // safe alternation group still compiles
})

test('search refuses chained nested-quantifier shapes like ((a+))+$', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'aaaaab\n' })
  const { deps } = makeDeps(chatDir)
  const result = JSON.parse(await dispatch(deps, 'search', { pattern: '((a+))+$' }))
  assert.match(result.error, /nested quantifiers/)
})

// --- resource-control hooks (design doc 2026-11-29 §5/§6.1; 3.10.2) ---------

test('write into .tools/ consults the pre-write quota and refuses BEFORE the write', async () => {
  const chatDir = makeChatDir()
  const { deps } = makeDeps(chatDir, {
    checkServiceWrite: (_rel, size) =>
      size > 5 ? 'refused: .tools/ layer is at 0.9 of 1 MB — this write would exceed it' : null
  })
  const refused = JSON.parse(
    await dispatch(deps, 'write', { path: '.tools/helper.sh', content: 'way too big' })
  )
  assert.match(refused.error, /would exceed it/)
  assert.ok(!fs.existsSync(path.join(chatDir, '.tools', 'helper.sh')), 'nothing hit the disk')
  const passed = JSON.parse(
    await dispatch(deps, 'write', { path: '.tools/ok.sh', content: 'tiny' })
  )
  assert.equal(passed.written, true)
})

test('read of an .out/ pointer surfaces the pointer-contract error structurally', async () => {
  const chatDir = makeChatDir({ '.out/20261201-1.txt': 'full output\n' })
  const { deps } = makeDeps(chatDir, {
    verifyOutPointer: (rel) =>
      rel === '.out/20261201-1.txt'
        ? 'output rotated away (TTL/limit) — the full output is gone from .out/'
        : null
  })
  const result = JSON.parse(await dispatch(deps, 'read', { path: '.out/20261201-1.txt' }))
  assert.match(result.error, /rotated away/)
})

test('read of an .out/ pointer proceeds when the pointer verifies', async () => {
  const chatDir = makeChatDir({ '.out/20261201-1.txt': 'full output\n' })
  let checked = null
  const { deps } = makeDeps(chatDir, {
    verifyOutPointer: (rel) => {
      checked = rel
      return null
    }
  })
  const result = await dispatch(deps, 'read', { path: '.out/20261201-1.txt' })
  assert.equal(checked, '.out/20261201-1.txt')
  assert.ok(result.includes('full output'))
})

test('run consults the global concurrency gate and refuses without spawning', async () => {
  const chatDir = makeChatDir({ 'main.go': 'package main\n' })
  const spawned = []
  const { deps, runs } = makeDeps(chatDir, {
    jailUsable: true,
    runGate: () =>
      'Refused: the global run concurrency limit (runMaxConcurrentGlobal=4) is reached',
    onRunSpawned: (pid) => spawned.push(pid)
  })
  const result = JSON.parse(await dispatch(deps, 'run', { cmd: 'echo hi' }))
  assert.match(result.error, /runMaxConcurrentGlobal/)
  assert.equal(spawned.length, 0, 'the gate sits before the spawn')
  assert.equal(runs.length, 0)
})

test('run without a gate refusal executes and reports the run to the journal', async () => {
  const chatDir = makeChatDir({ 'main.go': 'package main\n' })
  const { deps, runs } = makeDeps(chatDir, { jailUsable: true, runGate: () => null })
  const result = JSON.parse(await dispatch(deps, 'run', { cmd: 'echo hello-gate' }))
  assert.equal(result.code, 0)
  assert.equal(runs.length, 1)
  assert.equal(runs[0].source, 'tool')
})

// --- [tool] call logging (deps.logTool) ----------------------------------------
// Every dispatch reports one entry: name, key argument, outcome
// (ok / refused / error), duration, result size — the forensic record for
// "the model claimed a call that never happened" (service.log [tool]).

test('logTool: a plain-text success (read) reports ok with the key argument', async () => {
  const chatDir = makeChatDir({ 'main.go': 'package main\n' })
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })
  const result = await dispatch(deps, 'read', { path: 'main.go' })
  assert.equal(entries.length, 1)
  const [entry] = entries
  assert.equal(entry.name, 'read')
  assert.equal(entry.arg, 'main.go')
  assert.equal(entry.outcome, 'ok')
  assert.equal(entry.detail, undefined)
  assert.ok(entry.durationMs >= 0)
  assert.equal(entry.resultBytes, Buffer.byteLength(result, 'utf8'))
})

test('logTool: a write success reports ok; the wire result carries no refused flag', async () => {
  const chatDir = makeChatDir()
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })
  const result = await dispatch(deps, 'write', { path: 'a.txt', content: 'x' })
  assert.equal(JSON.parse(result).written, true)
  assert.equal(JSON.parse(result).refused, undefined)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'write')
  assert.equal(entries[0].arg, 'a.txt')
  assert.equal(entries[0].outcome, 'ok')
})

test('logTool: policy refusals report refused with the reason and the wire marker', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'x\n' })
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })

  const outWrite = await dispatch(deps, 'write', { path: '.out/x.txt', content: 'x' })
  assert.equal(JSON.parse(outWrite).refused, true, 'refusals are marked on the wire')

  const jailRun = await dispatch(deps, 'run', { cmd: 'echo hi' }) // jailUsable: false
  assert.equal(JSON.parse(jailRun).refused, true)

  const nested = await dispatch(deps, 'search', { pattern: '(x+)+' })
  assert.equal(JSON.parse(nested).refused, true)

  assert.equal(entries.length, 3)
  assert.deepEqual(
    entries.map((e) => [e.name, e.arg, e.outcome]),
    [
      ['write', '.out/x.txt', 'refused'],
      ['run', 'echo hi', 'refused'],
      ['search', '(x+)+', 'refused']
    ]
  )
  assert.match(entries[0].detail, /machine-written/)
  assert.match(entries[1].detail, /bubblewrap/)
  assert.match(entries[2].detail, /nested quantifiers/)
})

test('logTool: the concurrency gate and the .tools/ quota report refused', async () => {
  const chatDir = makeChatDir({ 'main.go': 'package main\n' })
  const entries = []
  const { deps } = makeDeps(chatDir, {
    jailUsable: true,
    logTool: (entry) => entries.push(entry),
    runGate: () =>
      'Refused: the global run concurrency limit (runMaxConcurrentGlobal=4) is reached',
    checkServiceWrite: () => 'Refused: the .tools/ layer would exceed its budget'
  })
  await dispatch(deps, 'run', { cmd: 'echo hi' })
  await dispatch(deps, 'write', { path: '.tools/h.sh', content: 'x' })
  assert.deepEqual(
    entries.map((e) => [e.name, e.outcome]),
    [
      ['run', 'refused'],
      ['write', 'refused']
    ]
  )
  assert.match(entries[0].detail, /runMaxConcurrentGlobal/)
  assert.match(entries[1].detail, /would exceed/)
})

test('logTool: plain errors report error and carry no refused wire marker', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'x\n' })
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })

  const missing = await dispatch(deps, 'read', { path: 'nope.txt' })
  assert.equal(JSON.parse(missing).refused, undefined, 'errors are not marked refused')

  await dispatch(deps, 'write', { content: 'x' }) // no path
  await dispatch(deps, 'get_run_output', {})
  await dispatch(deps, 'nope', {})

  assert.deepEqual(
    entries.map((e) => [e.name, e.arg, e.outcome]),
    [
      ['read', 'nope.txt', 'error'],
      ['write', '-', 'error'],
      ['get_run_output', '-', 'error'],
      ['nope', '-', 'error']
    ]
  )
  assert.match(entries[0].detail, /ENOENT/)
  assert.match(entries[1].detail, /path must be a non-empty string/)
  assert.match(entries[2].detail, /No runs recorded/)
  assert.match(entries[3].detail, /Unknown tool/)
})

test('logTool: the default read path logs as the root manifest argument', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'x\n' })
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })
  const result = await dispatch(deps, 'read', {})
  assert.equal(JSON.parse(result).files.length, 1, 'manifest success')
  assert.equal(entries[0].arg, '.')
  assert.equal(entries[0].outcome, 'ok')

  // The dispatcher treats an empty or non-string path as absent (asString)
  // and reads the root manifest — the log arg mirrors that, never '-'.
  const empty = await dispatch(deps, 'read', { path: '' })
  assert.equal(JSON.parse(empty).files.length, 1, 'empty path reads the root manifest')
  const nonString = await dispatch(deps, 'read', { path: 42 })
  assert.equal(JSON.parse(nonString).files.length, 1, 'non-string path reads the root manifest')
  assert.deepEqual(
    entries.map((e) => e.arg),
    ['.', '.', '.']
  )
})

test('logTool: long key arguments are truncated for the log line', async () => {
  const chatDir = makeChatDir()
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })
  const longPath = `${'d/'.repeat(80)}file.txt`
  await dispatch(deps, 'write', { path: longPath, content: 'x' })
  assert.equal(entries[0].arg.length, 101, '100 chars + ellipsis')
  assert.ok(entries[0].arg.endsWith('…'))
})

test('logTool: a throwing logTool never breaks the dispatch', async () => {
  const chatDir = makeChatDir({ 'a.txt': 'content here\n' })
  const { deps } = makeDeps(chatDir, {
    logTool: () => {
      throw new Error('log sink exploded')
    }
  })
  const result = await dispatch(deps, 'read', { path: 'a.txt' })
  assert.ok(result.includes('content here'), 'the tool result survives a logging failure')
})

test('logTool: malformed args JSON logs arg - and the parse error', async () => {
  const chatDir = makeChatDir()
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })
  // Bypass the dispatch helper: it JSON.stringifies, so a malformed args
  // string has to reach dispatchToolingTool directly.
  const result = await dispatchToolingTool(deps, 'read', 'not json{')
  assert.match(JSON.parse(result).error, /not valid JSON/)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'read')
  assert.equal(entries[0].arg, '-')
  assert.equal(entries[0].outcome, 'error')
  assert.match(entries[0].detail, /not valid JSON/)
})

test('logTool: a capped error line is classified by the prefix fallback', async () => {
  const chatDir = makeChatDir()
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })
  // Passes the nested-quantifier guard, fails `new RegExp`, and the error
  // message quotes the 33k-char pattern — the JSON error line is capped
  // into unparseable text, so only the {"error": prefix keeps it an error.
  await dispatch(deps, 'search', { pattern: `${'a'.repeat(33000)}(` })
  assert.equal(entries.length, 1)
  assert.equal(entries[0].name, 'search')
  assert.equal(entries[0].outcome, 'error')
  assert.ok(entries[0].detail.startsWith('{"error":'), 'the detail is the raw capped line')
  assert.equal(entries[0].detail.length, 201, '200 chars + ellipsis')
  assert.ok(entries[0].detail.endsWith('…'))
})

test('logTool: a long error detail is truncated to 200 chars plus ellipsis', async () => {
  const chatDir = makeChatDir()
  const entries = []
  const { deps } = makeDeps(chatDir, { logTool: (entry) => entries.push(entry) })
  // ~300 chars: the JSON parses fine (normal error path), the detail truncates.
  const result = await dispatch(deps, 'search', { pattern: `${'a'.repeat(300)}(` })
  assert.match(JSON.parse(result).error, /invalid regular expression/)
  assert.equal(entries.length, 1)
  assert.equal(entries[0].outcome, 'error')
  assert.ok(
    entries[0].detail.startsWith('invalid regular expression:'),
    'the detail is the parsed error message'
  )
  assert.equal(entries[0].detail.length, 201, '200 chars + ellipsis')
  assert.ok(entries[0].detail.endsWith('…'))
})
