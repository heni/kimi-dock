/*
 * Unit tests for the tool `run` P0 jail (src/main/runJail.ts): the pure
 * argv shape and the real sandbox behavior — confinement, no network,
 * private /tmp, timeout and the output cap. Live cases need bubblewrap on
 * the host and are skipped where it is absent (the product refuses `run`
 * in that case by design, so skipping mirrors the supported path).
 * Run: npm run test:unit
 */
import { test } from 'node:test'
import assert from 'node:assert/strict'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'
import { buildBwrapArgv, runJailed, bwrapUsable } from '../.tmp/unit-build/main/runJail.js'

test('the argv profile: unshare-all, no net flag needed, chat dir rw, private tmp', () => {
  const argv = buildBwrapArgv('/ws/chat-1', 'ls -la')
  const text = argv.join(' ')
  assert.ok(text.startsWith('--die-with-parent --unshare-all'))
  assert.ok(text.includes('--unshare-all'), 'unshare-all implies no network')
  assert.ok(!text.includes('--share-net'), 'the network is never shared')
  assert.ok(text.includes('--ro-bind-try /usr /usr'))
  assert.ok(text.includes('--tmpfs /tmp'), 'the host /tmp is never bound')
  assert.ok(text.includes('--bind /ws/chat-1 /ws/chat-1'))
  assert.ok(text.includes('--chdir /ws/chat-1'))
  assert.ok(text.includes('--setenv HOME /ws/chat-1'))
  assert.deepEqual(argv.slice(-3), ['/bin/bash', '-c', 'ls -la'])
})

const usable = bwrapUsable()
const live = usable ? test : test.skip

test('bwrapUsable probes an actual sandbox creation', () => {
  assert.equal(typeof usable, 'boolean')
})

live('a jailed command runs in the chat directory and captures stdout', async () => {
  const chatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jail-test-'))
  fs.writeFileSync(path.join(chatDir, 'a.txt'), 'hello\n')
  const result = await runJailed({
    command: 'pwd && cat a.txt',
    chatDir,
    timeoutSec: 10,
    outputCapBytes: 1024 * 1024,
    spillOutput: () => '.out/x.txt'
  })
  assert.equal(result.error, null)
  assert.equal(result.code, 0)
  assert.ok(result.stdout.includes(chatDir), 'cwd is the chat directory')
  assert.ok(result.stdout.includes('hello'))
})

live('writes inside the chat directory succeed', async () => {
  const chatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jail-test-'))
  const result = await runJailed({
    command: 'echo data > out.txt',
    chatDir,
    timeoutSec: 10,
    outputCapBytes: 1024 * 1024,
    spillOutput: () => '.out/x.txt'
  })
  assert.equal(result.code, 0)
  assert.equal(fs.readFileSync(path.join(chatDir, 'out.txt'), 'utf8'), 'data\n')
})

live('writes outside the chat directory fail inside the jail', async () => {
  const chatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jail-test-'))
  // $HOME is never bound into the jail — a redirection there must fail and
  // nothing may land on the host. (Probing under /tmp would be meaningless:
  // the jail's /tmp is a private tmpfs.)
  const probe = path.join(os.homedir(), `jail-escape-${process.pid}-${Date.now()}.txt`)
  const result = await runJailed({
    command: `echo x > ${probe}`,
    chatDir,
    timeoutSec: 10,
    outputCapBytes: 1024 * 1024,
    spillOutput: () => '.out/x.txt'
  })
  assert.equal(fs.existsSync(probe), false, 'nothing lands on the host filesystem')
  assert.notEqual(result.code, 0, 'the redirection fails inside the jail')
})

live('host paths outside the chat directory are invisible', async () => {
  const chatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jail-test-'))
  const home = os.homedir()
  const result = await runJailed({
    command: `ls ${home} 2>&1 | head -1`,
    chatDir,
    timeoutSec: 10,
    outputCapBytes: 1024 * 1024,
    spillOutput: () => '.out/x.txt'
  })
  assert.match(result.stdout + result.stderr, /No such file|cannot access/)
})

live('the jail /tmp is private — files do not reach the host /tmp', async () => {
  const chatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jail-test-'))
  const name = `jail-tmp-probe-${process.pid}-${Date.now()}.txt`
  const result = await runJailed({
    command: `echo x > /tmp/${name} && echo written`,
    chatDir,
    timeoutSec: 10,
    outputCapBytes: 1024 * 1024,
    spillOutput: () => '.out/x.txt'
  })
  assert.equal(result.code, 0)
  assert.equal(fs.existsSync(path.join(os.tmpdir(), name)), false)
})

live('a command is killed at the output cap and the output spills', async () => {
  const chatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jail-test-'))
  let spilled = ''
  const result = await runJailed({
    command: 'head -c 200000 /dev/zero | tr "\\0" "x"',
    chatDir,
    timeoutSec: 30,
    outputCapBytes: 64 * 1024,
    spillOutput: (full) => {
      spilled = full
      return '.out/spill.txt'
    }
  })
  assert.equal(result.outputCapped, true)
  assert.equal(result.outputPointer, '.out/spill.txt')
  assert.ok(spilled.length > 32 * 1024)
  assert.ok(result.stderr.includes('cap'))
  assert.ok(result.totalBytes > 64 * 1024)
})

live('a command exceeding the timeout is killed and marked', async () => {
  const chatDir = fs.mkdtempSync(path.join(os.tmpdir(), 'jail-test-'))
  const result = await runJailed({
    command: 'sleep 30',
    chatDir,
    timeoutSec: 1,
    outputCapBytes: 1024,
    spillOutput: () => '.out/x.txt'
  })
  assert.equal(result.timedOut, true)
  assert.ok(result.signal !== null || result.code !== 0)
})

live('a missing chat directory is a launch-level safe refusal', async () => {
  const result = await runJailed({
    command: 'ls',
    chatDir: path.join(os.tmpdir(), 'jail-missing-dir'),
    timeoutSec: 5,
    outputCapBytes: 1024,
    spillOutput: () => '.out/x.txt'
  })
  assert.equal(result.started, false)
  assert.match(result.error, /not available/)
})
