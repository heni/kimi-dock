// The unified process registry (design doc 2026-11-29 §6.1): ONE main-process
// registry for the tool `run` (jailed) and the run panel — global
// concurrency, per-turn kill routing, and the pidfile-backed reaper with
// pid+start-time verification (a pid can be reused by an innocent process
// after a crash or an OS reboot — matching BOTH is what makes the kill
// safe).
//
//  - canStart() → spawn → register() is atomic: main is single-threaded and
//    no await sits between the gate and the registration, so the global
//    `runMaxConcurrentGlobal` count cannot race.
//  - Kill policy is injected by the source (group SIGKILL for the jailed
//    tool runs, the panel's own SIGTERM→SIGKILL for its restarts): the
//    registry routes (killByTurn / killAll) but does not own signal policy.
//  - The pidfile in userData is written on every change; at startup (and on
//    sweeps) entries that are older than `orphanProcessGraceMin` AND whose
//    pid+start-time still identify the recorded process are strays from a
//    crashed run — killed and logged. Entries inside the grace window are
//    left alone: the user may have detached the process on purpose.
//
// Pure Node (no Electron) — unit tests inject the /proc and kill seams.

import fs from 'fs'

export interface ProcRecord {
  id: string
  pid: number
  startTicks: number | null // /proc/<pid>/stat field 22 — the pid-reuse guard
  chatId: string
  turnId: string | null // tool runs carry the stream's requestId; panel runs null
  command: string
  source: 'tool' | 'panel'
  startedAt: number
  kill: () => void
}

export interface ProcRegistryOptions {
  pidfilePath: string
  // The named budget orphanProcessGraceMin in ms — injected resolved.
  graceMs: () => number
  log: (category: string, message: string) => void
  now?: () => number
  // Linux /proc seam: field 22 (start time in clock ticks since boot).
  // Null when the process is gone or /proc is unreadable.
  readStartTicks?: (pid: number) => number | null
  killPid?: (pid: number, signal: 'SIGKILL') => void
}

export interface ProcRegistry {
  activeCount(): number
  // Refusal text when the global concurrency budget is spent, else null.
  canStart(maxConcurrent: number): string | null
  register(rec: ProcRecord): void
  unregister(id: string): void
  killByTurn(turnId: string, reason: string): number
  killAll(reason: string): void
  list(): readonly ProcRecord[]
  // Reap processes that outlived a crash: read the pidfile, verify
  // pid+start-time, kill the strays past the grace window.
  reapStrays(): { checked: number; reaped: number }
}

const readProcStartTicks = (pid: number): number | null => {
  try {
    const stat = fs.readFileSync(`/proc/${String(pid)}/stat`, 'utf8')
    const close = stat.lastIndexOf(')')
    if (close < 0) return null
    const rest = stat.slice(close + 2).split(' ')
    // rest[0] is field 3 (state); field 22 (starttime) is rest[19].
    const ticks = Number(rest[19])
    return Number.isFinite(ticks) ? ticks : null
  } catch {
    return null // gone, or /proc unreadable — the entry is dropped, not killed
  }
}

interface PidfileEntry {
  id: string
  pid: number
  startTicks: number | null
  chatId: string
  turnId: string | null
  command: string
  source: 'tool' | 'panel'
  startedAt: number
}

export function createProcRegistry(opts: ProcRegistryOptions): ProcRegistry {
  const readTicks = opts.readStartTicks ?? readProcStartTicks
  const killPid = opts.killPid ?? ((pid: number, signal: 'SIGKILL') => process.kill(pid, signal))
  const now = (): number => (opts.now ? opts.now() : Date.now())
  const live = new Map<string, ProcRecord>()

  const savePidfile = (): void => {
    const entries: PidfileEntry[] = [...live.values()].map(
      ({ id, pid, startTicks, chatId, turnId, command, source, startedAt }) => ({
        id,
        pid,
        startTicks,
        chatId,
        turnId,
        command,
        source,
        startedAt
      })
    )
    try {
      const tmp = `${opts.pidfilePath}.tmp`
      fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries }), 'utf8')
      fs.renameSync(tmp, opts.pidfilePath)
    } catch {
      // best effort — the reaper treats a missing pidfile as "nothing to reap"
    }
  }

  return {
    activeCount(): number {
      return live.size
    },

    canStart(maxConcurrent: number): string | null {
      if (live.size < maxConcurrent) return null
      return (
        `Refused: the global run concurrency limit (runMaxConcurrentGlobal=${String(maxConcurrent)}) is reached — ` +
        `${String(live.size)} process(es) running. Retry when one finishes, or stop one from the run panel.`
      )
    },

    register(rec: ProcRecord): void {
      const startTicks = readTicks(rec.pid)
      live.set(rec.id, { ...rec, startTicks })
      opts.log(
        'proc',
        `register ${rec.source} pid=${String(rec.pid)} chat=${rec.chatId} cmd=${rec.command.slice(0, 120)}`
      )
      savePidfile()
    },

    unregister(id: string): void {
      const rec = live.get(id)
      if (!rec) return
      live.delete(id)
      opts.log('proc', `unregister ${rec.source} pid=${String(rec.pid)} chat=${rec.chatId}`)
      savePidfile()
    },

    killByTurn(turnId: string, reason: string): number {
      let killed = 0
      for (const rec of live.values()) {
        if (rec.turnId !== turnId) continue
        try {
          rec.kill()
          killed += 1
          opts.log('proc', `kill by turn (${reason}) pid=${String(rec.pid)} chat=${rec.chatId}`)
        } catch {
          // already gone
        }
      }
      return killed
    },

    killAll(reason: string): void {
      for (const rec of live.values()) {
        try {
          rec.kill()
        } catch {
          // already gone
        }
      }
      if (live.size > 0) opts.log('proc', `kill all (${reason}): ${String(live.size)} process(es)`)
    },

    list(): readonly ProcRecord[] {
      return [...live.values()]
    },

    reapStrays(): { checked: number; reaped: number } {
      let raw: string
      try {
        raw = fs.readFileSync(opts.pidfilePath, 'utf8')
      } catch {
        return { checked: 0, reaped: 0 } // no pidfile — nothing to reap
      }
      let entries: PidfileEntry[] = []
      try {
        const parsed: unknown = JSON.parse(raw)
        if (
          parsed !== null &&
          typeof parsed === 'object' &&
          Array.isArray((parsed as { entries?: unknown }).entries)
        ) {
          entries = (parsed as { entries: PidfileEntry[] }).entries
        }
      } catch {
        return { checked: 0, reaped: 0 } // corrupt pidfile — drop it
      }
      let reaped = 0
      const remaining: PidfileEntry[] = []
      for (const entry of entries) {
        // A record the live registry knows is a current process, not a stray.
        if (live.has(entry.id)) {
          remaining.push(entry)
          continue
        }
        if (now() - entry.startedAt < opts.graceMs()) {
          // Inside the grace window the user may have detached the process
          // on purpose — keep the entry for a later pass to re-check.
          remaining.push(entry)
          continue
        }
        const ticks = readTicks(entry.pid)
        if (ticks === null) continue // gone — drop the entry silently
        if (entry.startTicks !== null && ticks !== entry.startTicks) {
          opts.log(
            'proc',
            `pid ${String(entry.pid)} reused by another process — not killing (start-time mismatch)`
          )
          continue
        }
        try {
          killPid(entry.pid, 'SIGKILL')
          reaped += 1
          opts.log(
            'proc',
            `reaped stray ${entry.source} pid=${String(entry.pid)} cmd=${entry.command.slice(0, 120)}`
          )
        } catch {
          // died between check and kill
        }
      }
      // Keep the entries still under observation; drop the file when none.
      if (remaining.length > 0) {
        try {
          const tmp = `${opts.pidfilePath}.tmp`
          fs.writeFileSync(tmp, JSON.stringify({ version: 1, entries: remaining }), 'utf8')
          fs.renameSync(tmp, opts.pidfilePath)
        } catch {
          // best effort
        }
      } else {
        try {
          fs.unlinkSync(opts.pidfilePath)
        } catch {
          // already gone
        }
      }
      return { checked: entries.length, reaped }
    }
  }
}
