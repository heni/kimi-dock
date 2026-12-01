// Offload of oversized tool outputs into the `.out/` hidden class (design
// doc 2026-11-28 §4 «выгрузка больших выводов» + §8 rule 1 machine writes):
// the full content lands in `.out/<stamp>-<seq>.txt`, the model receives a
// header with the pointer plus head/tail slices, and reads on with the
// ordinary `read`. Machine writes are write-then-enforce: after each write
// the layer is rotated to its named budgets (TTL, file count, bytes, with
// young-file protection). The full disk watchdog generalizes this to all
// service layers in T1-3; this module owns the `.out/` layer's deterministic
// core.
//
// Pure Node (no Electron) — unit tests run this against real temp dirs.

import fs from 'fs'
import path from 'path'

export interface OutLayerBudgets {
  outMaxFiles: number
  outMaxMB: number
  outTTLDays: number
  youngFileProtectionMinutes: number
}

// Head/tail slices returned to the model alongside the pointer, so the
// immediate answer carries substance without the full bulk.
export interface OffloadSlices {
  head: string
  tail: string
}

export interface OffloadResult {
  pointer: string // workspace-relative: .out/<stamp>-<seq>.txt
  bytes: number
  slices: OffloadSlices
}

const SLICE_CHARS = 4 * 1024
// Rotation never deletes a file younger than the budget's protection window,
// and never strands the file it just wrote: enforcement is best-effort under
// those guards, and the spill is reported honestly either way.
const SEQ_FILE = '.seq'

const dayStamp = (now: Date): string => {
  const p = (n: number): string => String(n).padStart(2, '0')
  return String(now.getFullYear()) + p(now.getMonth() + 1) + p(now.getDate())
}

// Visible (non-dot) .out files with their stats, oldest first.
function listOutFiles(outDir: string): Array<{ name: string; size: number; mtimeMs: number }> {
  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(outDir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: Array<{ name: string; size: number; mtimeMs: number }> = []
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.') || !dirent.isFile()) continue
    try {
      const stat = fs.statSync(path.join(outDir, dirent.name))
      files.push({ name: dirent.name, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      // vanished mid-listing — skip
    }
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs)
  return files
}

// Next sequence number: a small dot-counter file inside `.out/`, rewritten
// atomically (tmp + rename). Crash-mid-write leaves a stale counter — a
// repeated name gets overwritten, never a wrong pointer. The counter is
// monotonic across days; the date stamp keeps names sortable.
function nextSeq(outDir: string): number {
  let seq = 0
  try {
    const raw = fs.readFileSync(path.join(outDir, SEQ_FILE), 'utf8').trim()
    const parsed = Number.parseInt(raw, 10)
    if (Number.isFinite(parsed) && parsed >= 0) seq = parsed
  } catch {
    // no counter yet
  }
  seq += 1
  const tmp = path.join(outDir, `${SEQ_FILE}.tmp`)
  fs.writeFileSync(tmp, String(seq), 'utf8')
  fs.renameSync(tmp, path.join(outDir, SEQ_FILE))
  return seq
}

export const makeSlices = (content: string): OffloadSlices => ({
  head: content.slice(0, SLICE_CHARS),
  tail: content.length > SLICE_CHARS ? content.slice(-SLICE_CHARS) : ''
})

// Write `content` into `<chatDir>/.out/`, rotate the layer to the budgets,
// return the pointer. The chat directory must exist (callers create it for
// machine writes; `write` tool refusals keep user writes out of `.out/`).
export function offloadToOut(
  chatDir: string,
  content: string,
  budgets: OutLayerBudgets,
  now: Date = new Date()
): OffloadResult {
  const outDir = path.join(chatDir, '.out')
  fs.mkdirSync(outDir, { recursive: true })
  const stamp = dayStamp(now)
  const seq = nextSeq(outDir)
  const name = `${stamp}-${String(seq)}.txt`
  const target = path.join(outDir, name)
  fs.writeFileSync(target, content, 'utf8')
  rotateOutLayer(chatDir, budgets, now)
  return {
    pointer: `.out/${name}`,
    bytes: Buffer.byteLength(content, 'utf8'),
    slices: makeSlices(content)
  }
}

// Deterministic rotation (design doc §8 rule 2/3): TTL by mtime, then count
// cap, then byte cap — oldest first; files inside the young-file protection
// window are never touched. Returns the names removed.
export function rotateOutLayer(
  chatDir: string,
  budgets: OutLayerBudgets,
  now: Date = new Date()
): string[] {
  const outDir = path.join(chatDir, '.out')
  const removed: string[] = []
  const protectionMs = budgets.youngFileProtectionMinutes * 60 * 1000
  const ttlMs = budgets.outTTLDays * 24 * 60 * 60 * 1000
  const byteCap = budgets.outMaxMB * 1024 * 1024
  let files = listOutFiles(outDir)
  const isYoung = (f: { mtimeMs: number }): boolean => now.getTime() - f.mtimeMs < protectionMs

  // TTL: age beats everything (design doc §8 rule 4 order).
  for (const f of files) {
    if (now.getTime() - f.mtimeMs > ttlMs && !isYoung(f)) {
      try {
        fs.unlinkSync(path.join(outDir, f.name))
        removed.push(f.name)
      } catch {
        // already gone
      }
    }
  }
  files = listOutFiles(outDir)

  // Count cap, oldest first, young files protected.
  let overflow = files.length - budgets.outMaxFiles
  for (const f of files) {
    if (overflow <= 0) break
    if (isYoung(f)) continue
    try {
      fs.unlinkSync(path.join(outDir, f.name))
      removed.push(f.name)
    } catch {
      // already gone
    }
    overflow -= 1
  }
  files = listOutFiles(outDir)

  // Byte cap, oldest first, young files protected.
  let total = files.reduce((sum, f) => sum + f.size, 0)
  for (const f of files) {
    if (total <= byteCap) break
    if (isYoung(f)) continue
    try {
      fs.unlinkSync(path.join(outDir, f.name))
      removed.push(f.name)
    } catch {
      // already gone
    }
    total -= f.size
  }
  return removed
}
