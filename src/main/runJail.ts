// Tool `run` P0 layer 2: the kernel jail (design doc 2026-11-28 §4, P0).
// bubblewrap sandbox: no network, the chat directory read-write at its real
// path, system directories read-only, a private /tmp, --die-with-parent.
// Missing bwrap or a sandbox that fails to start is a SAFE REFUSAL, never a
// degraded unjailed run. The analysis layer (runPrecheck.ts) fronts this;
// the jail is the hard boundary.
//
// buildBwrapArgv is pure (unit-tested on argv shape). runJailed does real
// spawns — unit tests run it against the host's bwrap and skip when bwrap
// is absent.

import { spawn, spawnSync } from 'child_process'
import fs from 'fs'
import os from 'os'

export interface JailRunOptions {
  command: string
  // Absolute path to the chat directory. Must exist; realpath'd here so the
  // bind source is loop-free.
  chatDir: string
  timeoutSec: number
  // Combined stdout+stderr budget. Exceeding it hard-stops the process
  // (one-phase stop, design doc 2026-11-29 A.5); the recorded output is the
  // head up to the cap and `outputPointer` names the spill file.
  outputCapBytes: number
  // Spills the recorded (cap-bounded) output to `.out/`; returns the
  // workspace-relative pointer. Called only when the cap was hit.
  spillOutput: (full: string) => string
  // The unified process registry (design doc 2026-11-29 §6.1) learns the pid
  // here — right after the spawn, in the same synchronous stretch.
  onSpawned?: (pid: number) => void
}

export interface JailRunResult {
  started: boolean // false: bwrap itself failed to launch
  error: string | null // launch-level failure (safe-refusal text)
  code: number | null
  signal: string | null
  stdout: string
  stderr: string
  totalBytes: number // bytes produced before the stop, counted to the end
  outputPointer: string | null
  timedOut: boolean
  outputCapped: boolean
}

// The argv up to (not including) the command: sandbox profile + chat dir
// bind + env. FHS profile (this fork targets Ubuntu): /usr, /bin, /sbin,
// /lib, /lib64 and /etc read-only (ro-bind-try — absent dirs are skipped),
// /lib included because merged-/usr systems resolve the dynamic loader at
// /lib/ld-linux-*.so.1; /tmp a fresh tmpfs (the shared host /tmp is a
// cross-chat leak channel, excluded by design); /dev and /proc minimal; the
// chat directory bound rw at its real path, HOME pinned to it.
function bwrapBaseArgv(chatDirReal: string): string[] {
  return [
    '--die-with-parent',
    '--unshare-all',
    '--ro-bind-try',
    '/usr',
    '/usr',
    '--ro-bind-try',
    '/bin',
    '/bin',
    '--ro-bind-try',
    '/sbin',
    '/sbin',
    '--ro-bind-try',
    '/lib',
    '/lib',
    '--ro-bind-try',
    '/lib64',
    '/lib64',
    '--ro-bind-try',
    '/etc',
    '/etc',
    '--tmpfs',
    '/tmp',
    '--dev',
    '/dev',
    '--proc',
    '/proc',
    '--bind',
    chatDirReal,
    chatDirReal,
    '--chdir',
    chatDirReal,
    '--setenv',
    'HOME',
    chatDirReal,
    '--setenv',
    'TMPDIR',
    '/tmp',
    '--setenv',
    'PATH',
    '/usr/bin:/bin'
  ]
}

export function buildBwrapArgv(chatDirReal: string, command: string): string[] {
  return [...bwrapBaseArgv(chatDirReal), '--', '/bin/bash', '-c', command]
}

// SIGKILL the whole process group (bwrap supervisor + the sandbox init share
// the group; one-phase stop, design doc 2026-11-29 A.5). Grace timers are
// for interactive consoles — a jailed batch command gets none. Exported for
// the process registry's per-turn kill routing (§6.1): the registry stores
// this as the record's kill closure.
export function killProcessGroup(pid: number): void {
  try {
    process.kill(-pid, 'SIGKILL')
  } catch {
    // already gone
  }
}

export async function runJailed(opts: JailRunOptions): Promise<JailRunResult> {
  const result: JailRunResult = {
    started: false,
    error: null,
    code: null,
    signal: null,
    stdout: '',
    stderr: '',
    totalBytes: 0,
    outputPointer: null,
    timedOut: false,
    outputCapped: false
  }
  let chatDirReal: string
  try {
    chatDirReal = fs.realpathSync(opts.chatDir)
  } catch (error) {
    result.error = `chat directory is not available: ${(error as Error).message}`
    return result
  }

  const child = spawn('bwrap', buildBwrapArgv(chatDirReal, opts.command), {
    detached: true, // own process group: the stop reaches the whole sandbox
    stdio: ['ignore', 'pipe', 'pipe'],
    env: { PATH: process.env.PATH ?? '/usr/bin:/bin' }
  })
  if (child.pid !== undefined) opts.onSpawned?.(child.pid)

  let settled = false
  const stdoutParts: string[] = []
  const stderrParts: string[] = []
  // The spill string is bounded by the cap plus one chunk of slack: a
  // screaming process is killed at the group, but a final chunk can race in.
  const SPILL_SLACK_BYTES = 64 * 1024
  let recorded = 0
  let stopRequested = false

  return await new Promise<JailRunResult>((resolve) => {
    const finish = (): void => {
      if (settled) return
      settled = true
      clearTimeout(timer)
      result.stdout = stdoutParts.join('')
      result.stderr = stderrParts.join('')
      if (result.outputCapped) {
        result.outputPointer = opts.spillOutput(result.stdout + result.stderr)
        result.stderr +=
          `\n[output exceeded the ${String(opts.outputCapBytes)}-byte cap — the process was stopped; ` +
          `the recorded output is at ${result.outputPointer}]\n`
      }
      resolve(result)
    }

    const requestStop = (capped: boolean): void => {
      if (stopRequested) return
      stopRequested = true
      if (capped) result.outputCapped = true
      if (child.pid !== undefined) killProcessGroup(child.pid)
    }

    const onData = (parts: string[], chunk: Buffer): void => {
      result.totalBytes += chunk.length
      if (recorded < opts.outputCapBytes + SPILL_SLACK_BYTES) {
        const text = chunk.toString('utf8')
        parts.push(text)
        recorded += Buffer.byteLength(text, 'utf8')
      }
      if (result.totalBytes > opts.outputCapBytes) requestStop(true)
    }
    child.stdout?.on('data', (chunk: Buffer) => onData(stdoutParts, chunk))
    child.stderr?.on('data', (chunk: Buffer) => onData(stderrParts, chunk))

    const timer = setTimeout(
      () => {
        result.timedOut = true
        requestStop(false)
      },
      Math.max(1, opts.timeoutSec) * 1000
    )

    child.on('error', (error) => {
      // bwrap missing from PATH, or the kernel refused the sandbox: a safe
      // refusal, never a fallback to an unjailed run.
      result.error = `sandbox failed to start: ${error.message}`
      finish()
    })

    child.on('exit', (code, signal) => {
      result.code = code
      result.signal = signal
      result.started = true
      finish()
    })
  })
}

// The real capability probe: can THIS kernel actually create the sandbox
// (user namespaces enabled)? Runs once at startup; a negative answer makes
// the `run` tool refuse upfront with a named boundary instead of failing
// per-call. Uses the same bind profile as a real run — including /lib for
// the dynamic loader (merged-/usr systems resolve the ELF interpreter at
// /lib/ld-linux-*.so.1).
export function bwrapUsable(): boolean {
  try {
    const result = spawnSync(
      'bwrap',
      [...bwrapBaseArgv(fs.realpathSync(os.tmpdir())), '--', '/bin/true'],
      { encoding: 'utf8' }
    )
    return result.status === 0
  } catch {
    return false
  }
}
