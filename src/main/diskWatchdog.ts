// The disk watchdog (design doc 2026-11-28 §8 + 2026-11-29 §5): the disk axis
// of the resource-control framework — quota → enforce → sweep → backstop —
// over the service layers of the chat directories (`.out/`, `.snapshots/`,
// `.tools/`). Deterministic, lightweight, no model in the loop.
//
//  - Pre-write quota refuses INITIATED writes (the model's `write` into
//    `.tools/`) BEFORE the write, with the layer/budget named.
//  - MACHINE writes (offloads, spools) are write-then-enforce: the layer is
//    brought under the budgets in the same microtask; the instant over-limit
//    between write and rotation is the only tolerated state, never a
//    sustained one (main is single-threaded — serialization is trivial).
//  - Rotation order is fixed by recovery cost: TTL (`.out/` only) → per-layer
//    caps → per-chat budget → global backstop; layers evict cheapest-first
//    (`.out/` → `.snapshots/` → `.tools/`), LRU (mtime) inside a layer, files
//    inside `youngFileProtectionMinutes` are never touched, the pinned live
//    pointer of a chat is exempt from TTL.
//  - Counters are dual-accounted (RC §2): event increments between sweeps,
//    sweeps return the truth from the filesystem — incremental ticks cover
//    the chats touched since the last tick, full walks cover everything
//    (startup, every sweepFullWalkIntervalHours, and the sleep catch-up).
//
// Pure Node (no Electron) — unit tests run this against real temp dirs.

import fs from 'fs'
import path from 'path'

export type ServiceLayer = '.out' | '.snapshots' | '.tools'

// Recovery-cost order (RC §5): what rotates first is what the chat re-creates
// cheapest — offloads are re-derivable by re-running, snapshots cost a turn's
// work, `.tools/` carries the model's own helper scripts.
export const SERVICE_LAYERS: readonly ServiceLayer[] = ['.out', '.snapshots', '.tools']

const MB = 1024 * 1024

export interface DiskBudgetValues {
  diskBoundsEnabled: boolean
  serviceBudgetPerChatMB: number
  outMaxMB: number
  outMaxFiles: number
  outTTLDays: number
  snapshotsMaxMB: number
  snapshotsMaxCount: number
  toolsMaxMB: number
  toolsMaxFiles: number
  workspaceServiceBudgetMB: number
  sweepReapTempHours: number
  youngFileProtectionMinutes: number
}

export interface LayerUsage {
  files: number
  bytes: number
}

export interface ChatUsage {
  layers: Record<ServiceLayer, LayerUsage>
  totalBytes: number
  totalFiles: number
}

export interface WatchdogEvent {
  kind: 'rotated' | 'backstop' | 'sweep'
  chatId: string | null
  detail: string
}

export interface WatchdogOptions {
  // Throws when the workspace root is not set — sweeps and enforce calls
  // guard on this (a missing workspace simply has nothing to watch).
  workspaceRoot: () => string
  budgets: () => DiskBudgetValues
  tempDir: string
  tempPrefix?: string
  now?: () => number
  onEvent?: (event: WatchdogEvent) => void
}

interface LayerFile {
  name: string // file name inside the layer directory
  size: number
  mtimeMs: number
}

// Visible (non-dot) files of one service layer directory, oldest first.
function listLayerFiles(layerDir: string): LayerFile[] {
  let dirents: fs.Dirent[]
  try {
    dirents = fs.readdirSync(layerDir, { withFileTypes: true })
  } catch {
    return []
  }
  const files: LayerFile[] = []
  for (const dirent of dirents) {
    if (dirent.name.startsWith('.')) continue
    const abs = path.join(layerDir, dirent.name)
    try {
      const stat = dirent.isDirectory() ? null : fs.statSync(abs)
      if (stat === null) continue // service layers hold files, not subtrees
      files.push({ name: dirent.name, size: stat.size, mtimeMs: stat.mtimeMs })
    } catch {
      // vanished mid-listing — skip
    }
  }
  files.sort((a, b) => a.mtimeMs - b.mtimeMs)
  return files
}

export interface LayerRotationCfg {
  ttlDays?: number // `.out/` only — the other layers have no age budget
  maxFiles?: number
  maxMB: number
  youngMs: number
  nowMs: number
  // Pinned names (inside the layer) are exempt from TTL — the live pointer
  // of the chat's journal; the layer/count/byte caps still apply to them.
  pinned?: ReadonlySet<string>
}

// Deterministic rotation of one service layer directory (design doc §8
// rules 2/3): TTL by mtime (pinned exempt), then the count cap, then the
// byte cap — oldest first; young files are never touched. Returns the names
// removed, relative to the layer directory.
export function rotateServiceLayer(layerDir: string, cfg: LayerRotationCfg): string[] {
  const removed: string[] = []
  const isYoung = (f: LayerFile): boolean => cfg.nowMs - f.mtimeMs < cfg.youngMs
  const unlink = (f: LayerFile): void => {
    try {
      fs.unlinkSync(path.join(layerDir, f.name))
      removed.push(f.name)
    } catch {
      // already gone
    }
  }

  // TTL: age beats everything (RC §5 order).
  if (cfg.ttlDays !== undefined) {
    const ttlMs = cfg.ttlDays * 24 * 60 * 60 * 1000
    for (const f of listLayerFiles(layerDir)) {
      if (cfg.pinned?.has(f.name)) continue
      if (cfg.nowMs - f.mtimeMs > ttlMs && !isYoung(f)) unlink(f)
    }
  }

  // Count cap, oldest first, young files protected.
  if (cfg.maxFiles !== undefined) {
    let overflow = listLayerFiles(layerDir).length - cfg.maxFiles
    for (const f of listLayerFiles(layerDir)) {
      if (overflow <= 0) break
      if (isYoung(f)) continue
      unlink(f)
      overflow -= 1
    }
  }

  // Byte cap, oldest first, young files protected.
  {
    const byteCap = cfg.maxMB * MB
    let total = listLayerFiles(layerDir).reduce((sum, f) => sum + f.size, 0)
    for (const f of listLayerFiles(layerDir)) {
      if (total <= byteCap) break
      if (isYoung(f)) continue
      unlink(f)
      total -= f.size
    }
  }
  return removed
}

// A chat directory name is one workspace level, non-dot (same lexical guard
// as the FS gateway's chat-id validation — the watchdog reaches the disk
// directly, so it carries its own).
const isChatDirName = (name: string): boolean =>
  name.length > 0 && !name.startsWith('.') && /^[^/\\]+$/.test(name)

export class DiskWatchdog {
  private readonly usage = new Map<string, ChatUsage>()
  private readonly dirty = new Set<string>()
  private knownChatIds: Set<string> | null = null
  // Session pointer registry: chatId → (.out file name → registered bytes).
  // Ground truth for verifyPointer and the TTL pin; entries prune as the
  // files rotate away.
  private readonly pointers = new Map<string, Map<string, number>>()
  private readonly pinned = new Map<string, string | null>()

  constructor(private readonly opts: WatchdogOptions) {}

  private nowMs(): number {
    return this.opts.now ? this.opts.now() : Date.now()
  }

  private emit(kind: WatchdogEvent['kind'], chatId: string | null, detail: string): void {
    this.opts.onEvent?.({ kind, chatId, detail })
  }

  private chatDir(chatId: string): string {
    if (!isChatDirName(chatId)) throw new Error(`Invalid chat id: ${chatId}`)
    return path.join(this.opts.workspaceRoot(), chatId)
  }

  setKnownChats(ids: Set<string> | null): void {
    this.knownChatIds = ids
  }

  private walkChat(absDir: string): ChatUsage {
    const layers = {} as Record<ServiceLayer, LayerUsage>
    let totalBytes = 0
    let totalFiles = 0
    for (const layer of SERVICE_LAYERS) {
      const files = listLayerFiles(path.join(absDir, layer))
      const bytes = files.reduce((sum, f) => sum + f.size, 0)
      layers[layer] = { files: files.length, bytes }
      totalBytes += bytes
      totalFiles += files.length
    }
    return { layers, totalBytes, totalFiles }
  }

  // The usage truth for one chat: cached between sweeps, walked on first
  // touch or after invalidation (RC §2 — truth after startup/first touch).
  usageForChat(chatId: string): ChatUsage {
    const cached = this.dirty.has(chatId) ? undefined : this.usage.get(chatId)
    if (cached) return cached
    const walked = this.walkChat(this.chatDir(chatId))
    this.usage.set(chatId, walked)
    this.dirty.delete(chatId)
    return walked
  }

  // Event-side accounting hook: a write/offload/rotation landed. Counters
  // move incrementally when cached; an uncached chat just gets marked dirty
  // (its truth arrives on next touch/sweep — the §2 contract).
  noteWrite(chatId: string): void {
    if (this.usage.has(chatId)) this.dirty.add(chatId)
  }

  invalidateChat(chatId: string): void {
    this.dirty.add(chatId)
  }

  // --- pre-write quota for initiated writes (design doc §8 rule 1) ---------

  // Refusal text for an initiated service write, or null when the write is
  // within the budgets. Only `.tools/*` can reach this path: the tooling
  // layer refuses `.out/`/`.snapshots/` writes outright, and user artifacts
  // are outside the limits by design (RC §5).
  checkInitiatedWrite(chatId: string, sizeBytes: number): string | null {
    const b = this.opts.budgets()
    const usage = this.usageForChat(chatId)
    const layerUsed = usage.layers['.tools'].bytes
    const layerCap = b.toolsMaxMB * MB
    if (layerUsed + sizeBytes > layerCap) {
      return (
        `refused: .tools/ layer is at ${(layerUsed / MB).toFixed(1)} of ${String(b.toolsMaxMB)} MB — ` +
        `this write (${(sizeBytes / MB).toFixed(2)} MB) would exceed it. Remove an old helper script first.`
      )
    }
    const chatCap = b.serviceBudgetPerChatMB * MB
    if (usage.totalBytes + sizeBytes > chatCap) {
      return (
        `refused: this chat's service budget is at ${(usage.totalBytes / MB).toFixed(1)} of ${String(b.serviceBudgetPerChatMB)} MB — ` +
        `this write (${(sizeBytes / MB).toFixed(2)} MB) would exceed it. Free service space first (old outputs rotate out by TTL).`
      )
    }
    return null
  }

  // --- machine writes: write-then-enforce (RC §5) ---------------------------

  notePointer(chatId: string, name: string, bytes: number): void {
    let chat = this.pointers.get(chatId)
    if (!chat) {
      chat = new Map()
      this.pointers.set(chatId, chat)
    }
    chat.set(name, bytes)
  }

  // The journal's live pointer is exempt from TTL rotation (RC §5 pinning);
  // a new pointer (or null) replaces the pin.
  pinPointer(chatId: string, name: string | null): void {
    this.pinned.set(chatId, name)
  }

  // Structural check of a pointer read: exists and still the registered
  // size. Unknown pointers (another session's — the journal is
  // session-only until T3) have no ground truth and pass; the FS answers
  // those honestly by itself.
  verifyPointer(chatId: string, relPath: string): { ok: true } | { ok: false; reason: string } {
    const name = relPath.split('/').pop() ?? relPath
    const registered = this.pointers.get(chatId)?.get(name)
    if (registered === undefined) return { ok: true }
    const abs = path.join(this.chatDir(chatId), '.out', name)
    let stat: fs.Stats
    try {
      stat = fs.statSync(abs)
    } catch {
      return {
        ok: false,
        reason: `output rotated away (TTL/limit) — the full output is gone from .out/`
      }
    }
    if (stat.size !== registered) {
      return {
        ok: false,
        reason: 'content changed outside the app — the recorded size no longer matches'
      }
    }
    return { ok: true }
  }

  // Enforce one chat's layers: per-layer rotations, then the per-chat
  // budget by recovery-cost order. Returns the removed paths (chat-relative).
  enforceChat(chatId: string): string[] {
    this.usageForChat(chatId) // materialize the cache before mutating
    const b = this.opts.budgets()
    const dir = this.chatDir(chatId)
    const youngMs = b.youngFileProtectionMinutes * 60 * 1000
    const nowMs = this.nowMs()
    const removed: string[] = []
    const pinnedName = this.pinned.get(chatId) ?? null

    if (b.diskBoundsEnabled) {
      // Per-layer caps.
      for (const layer of SERVICE_LAYERS) {
        const cfg: LayerRotationCfg = {
          maxMB:
            layer === '.out'
              ? b.outMaxMB
              : layer === '.snapshots'
                ? b.snapshotsMaxMB
                : b.toolsMaxMB,
          youngMs,
          nowMs,
          ...(layer === '.out'
            ? {
                ttlDays: b.outTTLDays,
                maxFiles: b.outMaxFiles,
                pinned: pinnedName !== null ? new Set([pinnedName]) : undefined
              }
            : {}),
          ...(layer === '.snapshots' ? { maxFiles: b.snapshotsMaxCount } : {}),
          ...(layer === '.tools' ? { maxFiles: b.toolsMaxFiles } : {})
        }
        const names = rotateServiceLayer(path.join(dir, layer), cfg)
        for (const name of names) {
          removed.push(`${layer}/${name}`)
          this.pointers.get(chatId)?.delete(name)
        }
      }
      // Per-chat budget across layers, cheapest layer first, LRU inside.
      // The layer rotations above changed the disk — invalidate the cache
      // before measuring, or the eviction works off pre-rotation bytes.
      this.dirty.add(chatId)
      let usage = this.usageForChat(chatId)
      const chatCap = b.serviceBudgetPerChatMB * MB
      if (usage.totalBytes > chatCap) {
        let excess = usage.totalBytes - chatCap
        for (const layer of SERVICE_LAYERS) {
          if (excess <= 0) break
          // Evict oldest non-young files of this layer until the excess is
          // covered (or the layer has nothing removable left).
          const layerDir = path.join(dir, layer)
          for (const f of listLayerFiles(layerDir)) {
            if (excess <= 0) break
            if (nowMs - f.mtimeMs < youngMs) continue
            if (layer === '.out' && pinnedName === f.name) continue
            try {
              fs.unlinkSync(path.join(layerDir, f.name))
              removed.push(`${layer}/${f.name}`)
              this.pointers.get(chatId)?.delete(f.name)
              excess -= f.size
            } catch {
              // already gone
            }
          }
        }
        usage = this.usageForChat(chatId)
      }
    }

    if (removed.length > 0) {
      this.noteWrite(chatId)
      this.emit('rotated', chatId, `removed ${String(removed.length)}: ${removed.join(', ')}`)
    }
    return removed
  }

  // --- sweeps (RC §5) -------------------------------------------------------

  // Incremental tick: re-walk the chats touched since the last tick, enforce
  // them, reap output temp files older than sweepReapTempHours. The only
  // periodic work the app does — small service directories, no fs watching.
  sweepTick(): { chats: number; reapedTemp: number } {
    let chats = 0
    for (const chatId of [...this.dirty]) {
      try {
        this.enforceChat(chatId)
        chats += 1
      } catch {
        // workspace unset or a vanished chat dir — the next sweep retries
      }
    }
    const reapedTemp = this.reapTempFiles()
    if (chats > 0 || reapedTemp > 0) {
      this.emit(
        'sweep',
        null,
        `tick: ${String(chats)} chat(s) enforced, ${String(reapedTemp)} temp file(s) reaped`
      )
    }
    return { chats, reapedTemp }
  }

  // Full walk: every chat directory under the workspace — truth refresh,
  // orphan classification against the renderer-announced conversation ids,
  // then the global backstop. Runs at startup, every
  // sweepFullWalkIntervalHours, and as the sleep catch-up (a missed tick
  // finds lastTick stale and takes this path instead).
  fullWalk(): { chats: number; orphans: string[] } {
    const root = this.opts.workspaceRoot() // throws when unset — caller guards
    let entries: fs.Dirent[]
    try {
      entries = fs.readdirSync(root, { withFileTypes: true })
    } catch {
      return { chats: 0, orphans: [] }
    }
    const dirNames = entries
      .filter((e) => e.isDirectory() && isChatDirName(e.name))
      .map((e) => e.name)
    const orphans: string[] = []
    for (const name of dirNames) {
      const walked = this.walkChat(path.join(root, name))
      this.usage.set(name, walked)
      this.dirty.delete(name)
      if (this.knownChatIds !== null && !this.knownChatIds.has(name)) orphans.push(name)
    }
    // Drop cached chats whose directory is gone.
    for (const chatId of [...this.usage.keys()]) {
      if (!dirNames.includes(chatId)) {
        this.usage.delete(chatId)
        this.dirty.delete(chatId)
        this.pointers.delete(chatId)
        this.pinned.delete(chatId)
      }
    }
    this.enforceGlobal(orphans)
    this.emit(
      'sweep',
      null,
      `full walk: ${String(dirNames.length)} chat dir(s), ${String(orphans.length)} orphan(s)`
    )
    return { chats: dirNames.length, orphans }
  }

  // The global backstop (design doc §8 rule 4): when the workspace's total
  // service bytes exceed workspaceServiceBudgetMB, rotate across ALL chats —
  // orphan directories first, then the recovery-cost layer order and LRU
  // inside a layer, young and pinned files protected. Returns files removed.
  enforceGlobal(orphanChatIds: string[] = []): number {
    const b = this.opts.budgets()
    if (!b.diskBoundsEnabled) return 0
    const root = this.opts.workspaceRoot()
    const globalCap = b.workspaceServiceBudgetMB * MB
    const total = [...this.usage.values()].reduce((sum, u) => sum + u.totalBytes, 0)
    if (total <= globalCap) return 0

    const orphanSet = new Set(orphanChatIds)
    const youngMs = b.youngFileProtectionMinutes * 60 * 1000
    const nowMs = this.nowMs()

    // Candidate pool across every known chat directory; the sort key is the
    // fixed eviction order: orphan first, then layer recovery cost, then mtime.
    interface Candidate {
      chatId: string
      layer: ServiceLayer
      name: string
      size: number
      mtimeMs: number
    }
    const candidates: Candidate[] = []
    for (const chatId of this.usage.keys()) {
      const dir = path.join(root, chatId)
      const pinnedName = this.pinned.get(chatId) ?? null
      for (const layer of SERVICE_LAYERS) {
        for (const f of listLayerFiles(path.join(dir, layer))) {
          if (nowMs - f.mtimeMs < youngMs) continue
          if (layer === '.out' && pinnedName === f.name) continue
          candidates.push({ chatId, layer, name: f.name, size: f.size, mtimeMs: f.mtimeMs })
        }
      }
    }
    const layerCost = (l: ServiceLayer): number => SERVICE_LAYERS.indexOf(l)
    candidates.sort((a, b2) => {
      const orphanDelta = Number(orphanSet.has(b2.chatId)) - Number(orphanSet.has(a.chatId))
      if (orphanDelta !== 0) return orphanDelta
      const layerDelta = layerCost(a.layer) - layerCost(b2.layer)
      if (layerDelta !== 0) return layerDelta
      return a.mtimeMs - b2.mtimeMs
    })

    let excess = total - globalCap
    let removed = 0
    const perChatRemoved = new Map<string, number>()
    for (const c of candidates) {
      if (excess <= 0) break
      try {
        fs.unlinkSync(path.join(root, c.chatId, c.layer, c.name))
        excess -= c.size
        removed += 1
        perChatRemoved.set(c.chatId, (perChatRemoved.get(c.chatId) ?? 0) + 1)
        this.pointers.get(c.chatId)?.delete(c.name)
      } catch {
        // already gone
      }
    }
    // The counters for the touched chats return to truth immediately —
    // "truth after first touch" (RC §2) must hold right after enforcement.
    for (const chatId of perChatRemoved.keys()) {
      this.dirty.add(chatId)
      this.usageForChat(chatId)
    }
    if (removed > 0) {
      this.emit(
        'backstop',
        null,
        `workspace service budget exceeded (${(total / MB).toFixed(0)} MB > ${String(b.workspaceServiceBudgetMB)} MB) — rotated ${String(removed)} file(s)`
      )
    }
    return removed
  }

  // The workspace-wide service bytes from the current counters (warm after
  // the startup full walk; a cold cache reads low, never wrong-high). Dirty
  // entries re-walk first — the aggregate must be truth, not stale cache.
  totalServiceBytes(): number {
    let total = 0
    for (const [chatId, usage] of this.usage) {
      const fresh = this.dirty.has(chatId) ? this.usageForChat(chatId) : usage
      total += fresh.totalBytes
    }
    return total
  }

  // Immediate enforce after the user lowered a limit (RC §5/§7 point 7):
  // applies in the same operation as the settings save, not at the next
  // sweep. Returns the total files removed.
  enforceAll(): number {
    let removed = 0
    for (const chatId of [...this.usage.keys()]) {
      try {
        removed += this.enforceChat(chatId).length
      } catch {
        // ignore — workspace may be unset
      }
    }
    try {
      removed += this.enforceGlobal([])
    } catch {
      // same
    }
    return removed
  }

  private reapTempFiles(): number {
    const b = this.opts.budgets()
    const prefix = this.opts.tempPrefix ?? 'kimi-dock-spool-'
    const maxAgeMs = b.sweepReapTempHours * 60 * 60 * 1000
    const nowMs = this.nowMs()
    let reaped = 0
    let names: string[]
    try {
      names = fs.readdirSync(this.opts.tempDir)
    } catch {
      return 0
    }
    for (const name of names) {
      if (!name.startsWith(prefix)) continue
      try {
        const stat = fs.statSync(path.join(this.opts.tempDir, name))
        if (nowMs - stat.mtimeMs > maxAgeMs) {
          fs.unlinkSync(path.join(this.opts.tempDir, name))
          reaped += 1
        }
      } catch {
        // vanished mid-reap
      }
    }
    return reaped
  }
}
