// The service log sink (design doc 2026-11-29 §7 + RC-D.16): main's
// operational log — stream starts, refusals, jail failures, rotation and
// backstop events, process-registry actions, budget clamps. Append-only
// file in userData with size-based rotation (the named budgets logMaxMB /
// logKeepFiles from the registry; the log itself is outside the disk axis
// budgets by design). The sink NEVER throws: a log failure must not break
// the operation being logged — the console is the documented fallback.
//
// Pure Node (no Electron) — unit tests run this against real temp dirs.

import fs from 'fs'

export interface LogSinkLimits {
  maxBytes: number // logMaxMB in bytes
  keepFiles: number // logKeepFiles: rotated archives .1 … .<keepFiles>
}

export interface LogSink {
  readonly filePath: string
  log(category: string, message: string): void
  // The budgets are user-overridable (L1/L2): main re-applies the resolved
  // limits on every settings change.
  setLimits(limits: LogSinkLimits): void
}

// A single log line stays greppable: control characters collapse to one
// line. The bound caps a pathological payload (a rotation list with
// thousands of names), not a resource budget.
const LINE_TRUNCATE_CHARS = 32 * 1024

export function createLogSink(filePath: string, limits: LogSinkLimits): LogSink {
  let current = { ...limits }

  const archivePath = (n: number): string => `${filePath}.${String(n)}`

  // Rotation shift, oldest first: the archive at .keepFiles is dropped,
  // every other archive moves one number up, the active file becomes .1.
  // Missing files at any step are fine (a short log history).
  const shiftArchives = (): void => {
    try {
      fs.unlinkSync(archivePath(current.keepFiles))
    } catch {
      // no such archive — nothing to drop
    }
    for (let i = current.keepFiles - 1; i >= 1; i--) {
      try {
        fs.renameSync(archivePath(i), archivePath(i + 1))
      } catch {
        // archive i does not exist
      }
    }
    try {
      fs.renameSync(filePath, archivePath(1))
    } catch {
      // the active file vanished mid-rotation — start fresh
    }
  }

  const writeLine = (line: string): void => {
    let size = 0
    try {
      size = fs.statSync(filePath).size
    } catch {
      size = 0 // no file yet
    }
    if (size + line.length > current.maxBytes) shiftArchives()
    try {
      fs.appendFileSync(filePath, line, 'utf8')
    } catch (error) {
      // The log must never break the logged operation — the documented
      // fallback for a log failure is the console (RC-D.16 записка).
      console.error('[service-log] write failed:', (error as Error).message, '|', line.trimEnd())
    }
  }

  return {
    filePath,
    setLimits(limits: LogSinkLimits): void {
      current = { ...limits }
    },
    log(category: string, message: string): void {
      const safeCategory = category.replace(/[\]\n\r]+/g, '_').slice(0, 64) || 'general'
      let safeMessage = String(message).replace(/[\n\r\t]+/g, ' | ')
      if (safeMessage.length > LINE_TRUNCATE_CHARS) {
        safeMessage = `${safeMessage.slice(0, LINE_TRUNCATE_CHARS)} … [truncated]`
      }
      const stamp = new Date().toISOString()
      writeLine(`${stamp} [${safeCategory}] ${safeMessage}\n`)
    }
  }
}
