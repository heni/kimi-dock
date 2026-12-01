// Offload of oversized tool outputs into the `.out/` hidden class (design
// doc 2026-11-28 §4 «выгрузка больших выводов» + §8 machine writes): the
// full content lands in `.out/<stamp>-<seq>.txt`, the model receives a
// header with the pointer plus head/tail slices, and reads on with the
// ordinary `read`. Machine writes are write-then-enforce: after each write
// the layer is rotated to its named budgets. The rotation rules themselves
// (TTL → count → bytes, young-file protection) are the generic service-layer
// rotation of the disk watchdog (T1-3) — this module owns the `.out/` write
// shape (names, slices, pointer) and delegates enforcement.
//
// Pure Node (no Electron) — unit tests run this against real temp dirs.

import fs from 'fs'
import path from 'path'
import { rotateServiceLayer } from './diskWatchdog.js'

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

// Deterministic rotation of the `.out/` layer (design doc §8 rules 2/3):
// TTL by mtime, then the file-count cap, then the byte cap — oldest first;
// files inside the young-file protection window are never touched. Returns
// the names removed. The generic rules live in the disk watchdog; this
// wrapper pins the `.out/` budget names.
export function rotateOutLayer(
  chatDir: string,
  budgets: OutLayerBudgets,
  now: Date = new Date()
): string[] {
  return rotateServiceLayer(path.join(chatDir, '.out'), {
    ttlDays: budgets.outTTLDays,
    maxFiles: budgets.outMaxFiles,
    maxMB: budgets.outMaxMB,
    youngMs: budgets.youngFileProtectionMinutes * 60 * 1000,
    nowMs: now.getTime()
  })
}
