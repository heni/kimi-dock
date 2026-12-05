// Chat tooling: the six tools every offline chat gets (design doc
// 2026-11-28 §4), their dispatcher and the agent loop — replacing the
// run-help module in 3.10.1. Capability is derived: an offline chat ⇒ tools
// over its own chat directory — no markers, no arming (design doc §2/§9).
// Node-only (fs, path, child_process through runJail) — unit tests dispatch
// the real tools against temp directories: no Electron, no network, no LLM.

import fs from 'fs'
import path from 'path'
import {
  WORKSPACE_READ_MAX_BYTES,
  canonicalWorkspaceRel,
  listFilesRecursive,
  readTextFile,
  resolveInWorkspaceReal,
  writeTextFile
} from './workspace.js'
import { precheckCommand } from './runPrecheck.js'
import { runJailed } from './runJail.js'
import { offloadToOut } from './outOffload.js'

// --- shared shapes ------------------------------------------------------------

// The last run of a chat directory, retained by the proc-start tee (run
// console) and by the run tool itself for get_run_output.
export interface LastRun {
  command: string
  source?: string // 'builtin' | 'run-json' | 'free-form' | 'tool'
  exitCode: number | null
  signal: string | null
  stdoutTail: string
  stderrTail: string
  endedAt: number | null // null while the process is still running
  // Workspace-relative pointer into `.out/` when the full output spilled
  // there (design doc §4 get_run_output); read it with the ordinary read.
  outputPointer?: string
  // Session-only: the run's output spool in the temp dir. Kept until the
  // chat's next run (or the temp reaper) so the full output — up to
  // runMaxOutputBytes — stays copyable after the process ends: the console
  // display is capped and the journal keeps only tails. Never persisted.
  spoolPath?: string
}

// What `read` saw. The source matters: an unsaved editor buffer is the
// user's current truth, the disk may lag it. mtimeMs is null for a buffer.
export interface ArtifactRead {
  content: string
  source: 'disk' | 'editor-buffer'
  sizeBytes: number
  mtimeMs: number | null
}

export interface ToolingBudgets {
  readMaxBytes: number
  searchMaxResultBytes: number
  messageMaxChars: number
  runDefaultTimeoutSec: number
  // The registry range max for a per-call timeoutSec override — a named
  // bound, not a hard-coded clamp.
  runTimeoutMaxSec: number
  runMaxOutputBytes: number
  turnMaxIterations: number
  outMaxFiles: number
  outMaxMB: number
  outTTLDays: number
  youngFileProtectionMinutes: number
  journalTailBytes: number
}

export interface ToolingDeps {
  // Absolute chat directory; may not exist yet (created on first write).
  chatDir: string
  // The chat's unsaved editor buffers (pushed per pass): rel path → content.
  buffers: Map<string, string>
  getLastRun: () => LastRun | null
  // The lazy skill document served by tooling_rules().
  skillDocument: string
  budgets: ToolingBudgets
  // Kernel-usable bubblewrap (probed once at startup); false ⇒ run refuses.
  jailUsable: boolean
  // The user message that started this turn — the deterministic gate for
  // model writes to `.rules.md` (design doc §4 write).
  turnUserText: string
  // A write landed on disk; main notifies the renderer (editor reconcile).
  onArtifactWritten?: (rel: string) => void
  // A tool `run` finished (exec'd, not refused): main tees it into the
  // per-chat run journal that get_run_output reads.
  recordRun?: (run: LastRun) => void
  // --- resource control (design doc 2026-11-29 §5/§6.1; wired by main) ---
  // Pre-write quota for initiated service writes (the `.tools/` layer):
  // returns the refusal text, or null when the write fits the budgets.
  checkServiceWrite?: (rel: string, sizeBytes: number) => string | null
  // Structural check of a `.out/` pointer read: returns the error text, or
  // null when the pointer is intact (or unknown — no ground truth).
  verifyOutPointer?: (rel: string) => string | null
  // Global run concurrency gate (runMaxConcurrentGlobal): refusal text or null.
  runGate?: () => string | null
  // The unified process registry hooks: register the pid at spawn, release
  // the slot when the run settles (refusals never reach these).
  onRunSpawned?: (pid: number) => void
  onRunFinished?: () => void
  // Observability (design doc 2026-11-29 §7): one entry per dispatch — the
  // forensic record that distinguishes "the model never called" from "the
  // call failed". Never carries file contents or command output.
  logTool?: (entry: ToolLogEntry) => void
}

// One tool dispatch as the service log sees it: which tool, the key
// argument (path / command / pattern, truncated), how it ended, how long it
// took and how big the result handed back to the model was.
export interface ToolLogEntry {
  name: string
  arg: string // '-' when the tool takes no key argument
  outcome: 'ok' | 'refused' | 'error'
  detail?: string // the refusal/error reason; absent on ok
  durationMs: number
  resultBytes: number
}

// --- tool schemas -------------------------------------------------------------
// Schemas are the single source of truth about the tools (design doc §4):
// what a tool does is stated here, the dispatcher implements exactly this.

export const TOOLING_TOOLS = [
  {
    type: 'function',
    function: {
      name: 'read',
      description:
        'Read from this chat directory. A file: a header line (source — "on disk" or "unsaved editor buffer", byte size, modification time) followed by the content; the unsaved buffer is the user\'s current truth when it differs from disk. A directory (or no path): a manifest of files with sizes, modification times and unsaved-buffer flags. Paths are relative to the chat directory. Large content is offloaded to .out/ — you get the beginning, the end and a pointer; read the pointer path for more.',
      parameters: {
        type: 'object',
        properties: { path: { type: 'string', description: 'Relative file or directory path' } },
        required: []
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'write',
      description:
        "Write a file in this chat directory: full content, creates or overwrites (parent directories are created as needed). Confined to the chat directory. Refused while the file has unsaved changes in the user's editor — then ask the user to save (Ctrl+S) or discard them, and retry. `.snapshots/` and `.out/` are never writable. `.rules.md` is writable only when the user asked to change the chat rules in the message that started this turn. The result (`{\"written\":true,...}`) is the confirmation of the write — quote it; do not re-read the file to prove the write landed.",
      parameters: {
        type: 'object',
        properties: {
          path: { type: 'string', description: 'Relative file path' },
          content: { type: 'string', description: 'Full new file content' }
        },
        required: ['path', 'content']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'run',
      description:
        'Run a shell command inside this chat directory for your own checks (tests, builds, syntax checks) — the user already approved by starting this turn. Sandboxed: no network, no host paths — the only writable places are the chat directory and a private /tmp that dies with the run (system directories are a read-only profile); output and duration caps. Refusals name the boundary: rewrite the command within it, or tell the user to run it themselves from the run panel.',
      parameters: {
        type: 'object',
        properties: {
          cmd: { type: 'string', description: 'Shell command line' },
          timeoutSec: { type: 'number', description: 'Optional timeout override' }
        },
        required: ['cmd']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'get_run_output',
      description:
        'Get the last run of this chat directory: the exact command and its source, exit code or signal, and the tails of stdout and stderr. When the output was large, a pointer to the full output in .out/ — read it with read().',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  },
  {
    type: 'function',
    function: {
      name: 'search',
      description:
        'Search the files of this chat directory for a pattern (regular expression): matches with file names and line numbers. The result is capped; a larger result is offloaded to .out/ with a pointer.',
      parameters: {
        type: 'object',
        properties: {
          pattern: { type: 'string', description: 'Regular expression to search for' },
          path: { type: 'string', description: 'Optional subdirectory to limit the search to' }
        },
        required: ['pattern']
      }
    }
  },
  {
    type: 'function',
    function: {
      name: 'tooling_rules',
      description:
        'Load the tooling rules document: the tool contracts, the freshness contract, the hidden classes (.rules.md, .tools/, .out/, .snapshots/) and the run.json schema. Call this when the user asks for file work, then follow what it says.',
      parameters: { type: 'object', properties: {}, required: [] }
    }
  }
] as const

// A stable measurement of the tool block for the context gate (design doc
// §4.1): the schemas are constant, so the caller measures once and passes it.
export function measureToolSchemasChars(): number {
  return JSON.stringify(TOOLING_TOOLS).length
}

const TOOL_RESULT_MAX_CHARS = 32 * 1024

const cap = (text: string, max: number): string =>
  text.length > max ? `${text.slice(0, max)}\n… [truncated, ${text.length} chars total]` : text

// A refusal (a policy boundary: hidden classes, the rules gate, quotas, the
// jail, the precheck, concurrency) is marked on the wire — the dispatcher's
// log classifies refused vs error by this flag, never by message wording.
const jsonError = (message: string, kind: 'error' | 'refused' = 'error'): string =>
  cap(
    JSON.stringify(kind === 'refused' ? { error: message, refused: true } : { error: message }),
    TOOL_RESULT_MAX_CHARS
  )

// --- path policy --------------------------------------------------------------

// Hidden service classes (design doc §2): addressable by name, invisible in
// listings/manifests. `.out/` files are readable BY POINTER (that is what
// the pointer is for); `.snapshots/` is not tool-addressable at all.
const isSnapshotsPath = (rel: string): boolean => rel.split('/')[0] === '.snapshots'

const isOutPath = (rel: string): boolean => rel.split('/')[0] === '.out'

const isRulesPath = (rel: string): boolean => rel === '.rules.md'

const isToolsPath = (rel: string): boolean => rel === '.tools' || rel.startsWith('.tools/')

// Structural gate for model writes to `.rules.md` (design doc §4 write):
// the user message that started the turn must name the rules — a text check
// on the user's words, never the model's honesty.
export const RULES_MENTION_RE = /(правил|rules?)/i

// --- read helpers -------------------------------------------------------------

// Grounding for the model's claims about what it sees: the header, not its
// own arithmetic, is where byte counts and freshness come from.
const readHeader = (pathLabel: string, read: ArtifactRead): string => {
  if (read.source === 'editor-buffer') {
    return `[${pathLabel} — unsaved editor buffer, ${read.sizeBytes} bytes]`
  }
  const modified = read.mtimeMs !== null ? `, modified ${new Date(read.mtimeMs).toISOString()}` : ''
  return `[${pathLabel} — on disk, ${read.sizeBytes} bytes${modified}]`
}

// The manifest: visible artifacts (dot-filtered walk) plus the addressable
// hidden classes `.rules.md` and `.tools/`; `.out/` and `.snapshots/` appear
// only as an aggregate line — their contents are not tool-listable.
function buildManifest(deps: ToolingDeps, relDir: string): string {
  const visible = listFilesRecursive(deps.chatDir, relDir === '' ? '.' : relDir)
  const entries = visible.map((f) => ({
    path: f.path,
    size: f.size,
    mtimeMs: f.mtimeMs,
    unsavedBuffer: deps.buffers.has(canonicalWorkspaceRel(deps.chatDir, f.path))
  }))
  let serviceCount = 0
  let serviceBytes = 0
  const pushService = (rel: string, abs: string): void => {
    try {
      const stat = fs.statSync(abs)
      entries.push({
        path: rel,
        size: stat.size,
        mtimeMs: stat.mtimeMs,
        unsavedBuffer: deps.buffers.has(canonicalWorkspaceRel(deps.chatDir, rel))
      })
    } catch {
      // vanished mid-build — skip
    }
  }
  if (relDir === '' || relDir === '.') {
    const rulesAbs = path.join(deps.chatDir, '.rules.md')
    if (fs.existsSync(rulesAbs)) pushService('.rules.md', rulesAbs)
    const toolsDir = path.join(deps.chatDir, '.tools')
    if (fs.existsSync(toolsDir)) {
      for (const f of listFilesRecursive(deps.chatDir, '.tools')) {
        pushService(`.tools/${f.path}`, path.join(toolsDir, f.path))
      }
    }
    for (const dir of ['.out', '.snapshots']) {
      const dirAbs = path.join(deps.chatDir, dir)
      if (!fs.existsSync(dirAbs)) continue
      for (const f of listFilesRecursive(deps.chatDir, dir)) {
        serviceCount += 1
        serviceBytes += f.size
      }
    }
  }
  entries.sort((a, b) => a.path.localeCompare(b.path))
  const body: Record<string, unknown> = { files: entries }
  if (serviceCount > 0) {
    body.serviceLayers = {
      layers: ['.out/', '.snapshots/'],
      files: serviceCount,
      bytes: serviceBytes
    }
  }
  return cap(JSON.stringify(body), TOOL_RESULT_MAX_CHARS)
}

function readFileTool(deps: ToolingDeps, relPath: string): string {
  const rel = canonicalWorkspaceRel(deps.chatDir, relPath)
  if (isSnapshotsPath(rel)) {
    return jsonError('.snapshots/ is the rollback layer — it is not tool-addressable', 'refused')
  }
  if (isOutPath(rel)) {
    // Pointer contract (RC §5): a registered pointer whose backing file was
    // rotated away or changed outside the app fails structurally, not as a
    // generic "not found".
    const pointerError = deps.verifyOutPointer?.(rel) ?? null
    if (pointerError !== null) return jsonError(pointerError)
  }
  const buffer = deps.buffers.get(rel)
  if (buffer !== undefined) {
    const read: ArtifactRead = {
      content: buffer,
      source: 'editor-buffer',
      sizeBytes: Buffer.byteLength(buffer, 'utf8'),
      mtimeMs: null
    }
    if (read.sizeBytes > deps.budgets.readMaxBytes) {
      // Same offload contract as the disk path: the buffer IS the user's
      // current truth, so it is what spills to `.out/`.
      const offloaded = offloadToOut(deps.chatDir, buffer, deps.budgets)
      const envelope = {
        offloaded: true,
        source: 'editor-buffer',
        pointer: offloaded.pointer,
        bytes: offloaded.bytes,
        head: offloaded.slices.head,
        tail: offloaded.slices.tail
      }
      return `${readHeader(rel, read)}\n${JSON.stringify(envelope)}`
    }
    return `${readHeader(rel, read)}\n${buffer}`
  }
  const abs = resolveInWorkspaceReal(deps.chatDir, rel, false)
  const stat = fs.statSync(abs)
  if (stat.size > deps.budgets.readMaxBytes) {
    const content = readTextFile(deps.chatDir, rel) // 5 MiB workspace cap
    const offloaded = offloadToOut(deps.chatDir, content, deps.budgets)
    const envelope = {
      offloaded: true,
      pointer: offloaded.pointer,
      bytes: offloaded.bytes,
      head: offloaded.slices.head,
      tail: offloaded.slices.tail
    }
    return `${readHeader(rel, { content: '', source: 'disk', sizeBytes: stat.size, mtimeMs: stat.mtimeMs })}\n${JSON.stringify(envelope)}`
  }
  const read: ArtifactRead = {
    content: readTextFile(deps.chatDir, rel),
    source: 'disk',
    sizeBytes: stat.size,
    mtimeMs: stat.mtimeMs
  }
  return `${readHeader(rel, read)}\n${read.content}`
}

// --- search -------------------------------------------------------------------

function searchTool(deps: ToolingDeps, pattern: string, relDir: string): string {
  // Catastrophic-backtracking guard: a pattern like (x+)+ or ((x+))+
  // can hang the RegExp engine (Node has no regex timeout) and the search
  // runs on the main process — refuse the classic nested-quantifier
  // shapes and name the boundary. Overlapping-alternation shapes like
  // (a|a)* stay possible; isolating the search in a worker (killable on
  // a budget) is the P1 monitor's job, design doc §4.
  if (/\([^)]*[+*][^)]*\)[)]*[+*?{]/.test(pattern)) {
    return jsonError(
      'pattern refused: nested quantifiers like (x+)+ can hang the search — simplify it or split into two searches',
      'refused'
    )
  }
  let regex: RegExp
  try {
    regex = new RegExp(pattern)
  } catch (error) {
    return jsonError(`invalid regular expression: ${(error as Error).message}`)
  }
  const root = relDir === '' ? '.' : relDir
  const absRoot = resolveInWorkspaceReal(deps.chatDir, root, false)
  const stat = fs.statSync(absRoot)
  if (!stat.isDirectory()) {
    return jsonError(`not a directory: ${relDir}`)
  }
  const files = listFilesRecursive(deps.chatDir, root)
    .map((f) => ({ ...f, path: root === '.' ? f.path : `${root}/${f.path}` }))
    .filter((f) => !isOutPath(f.path) && !isSnapshotsPath(f.path))
  // `.rules.md` and `.tools/` are searchable; `.out/` and `.snapshots/` are not.
  const extras: string[] = []
  if (root === '.') {
    if (fs.existsSync(path.join(deps.chatDir, '.rules.md'))) extras.push('.rules.md')
    if (fs.existsSync(path.join(deps.chatDir, '.tools'))) {
      extras.push(...listFilesRecursive(deps.chatDir, '.tools').map((f) => `.tools/${f.path}`))
    }
  }
  const lines: string[] = []
  let overflow = false
  for (const rel of [...files.map((f) => f.path), ...extras]) {
    if (isOutPath(rel) || isSnapshotsPath(rel)) continue
    let abs: string
    try {
      abs = resolveInWorkspaceReal(deps.chatDir, rel, false)
    } catch {
      continue
    }
    let statFile: fs.Stats
    try {
      statFile = fs.statSync(abs)
    } catch {
      continue
    }
    if (statFile.size > WORKSPACE_READ_MAX_BYTES) continue
    let content: string
    try {
      content = readTextFile(deps.chatDir, rel)
    } catch {
      continue // binary or unreadable — skip
    }
    const textLines = content.split('\n')
    for (let i = 0; i < textLines.length; i++) {
      if (regex.test(textLines[i])) {
        lines.push(`${rel}:${String(i + 1)}: ${textLines[i]}`)
        if (lines.join('\n').length > deps.budgets.searchMaxResultBytes) {
          overflow = true
          break
        }
      }
    }
    if (overflow) break
  }
  if (overflow) {
    const full = lines.join('\n')
    const offloaded = offloadToOut(deps.chatDir, full, deps.budgets)
    return JSON.stringify({
      offloaded: true,
      pointer: offloaded.pointer,
      bytes: offloaded.bytes,
      head: offloaded.slices.head,
      note: 'result exceeded the search cap — more matches are in the pointer file'
    })
  }
  return cap(
    JSON.stringify({ matches: lines.length, results: lines.join('\n') }),
    TOOL_RESULT_MAX_CHARS
  )
}

// --- write --------------------------------------------------------------------

function writeTool(deps: ToolingDeps, relPath: string, content: string): string {
  const rel = canonicalWorkspaceRel(deps.chatDir, relPath)
  if (isSnapshotsPath(rel)) {
    return jsonError('writing into .snapshots/ is always refused (rollback layer)', 'refused')
  }
  if (isOutPath(rel)) {
    return jsonError(
      'writing into .out/ is always refused — it holds machine-written outputs only',
      'refused'
    )
  }
  if (isRulesPath(rel) && !RULES_MENTION_RE.test(deps.turnUserText)) {
    return jsonError(
      '.rules.md holds the chat rules — the user changes them via the header control; ask the user when a rules change is needed',
      'refused'
    )
  }
  if (deps.buffers.has(rel)) {
    return jsonError(
      `${rel} has unsaved changes in the user's editor. Ask the user to save (Ctrl+S) or discard them, then retry the write.`,
      'refused'
    )
  }
  // Pre-write quota for initiated service writes (design doc §8 rule 1):
  // the `.tools/` layer is model-writable, so its budget is checked BEFORE
  // the write — machine layers are write-then-enforce instead.
  if (isToolsPath(rel)) {
    const quota = deps.checkServiceWrite?.(rel, Buffer.byteLength(content, 'utf8')) ?? null
    if (quota !== null) return jsonError(quota, 'refused')
  }
  // A brand-new chat has no directory yet: create the confined root before
  // the realpath confinement, which would throw ENOENT on a missing dir.
  fs.mkdirSync(deps.chatDir, { recursive: true })
  resolveInWorkspaceReal(deps.chatDir, rel, true)
  writeTextFile(deps.chatDir, rel, content)
  deps.onArtifactWritten?.(rel)
  return JSON.stringify({ written: true, path: rel, bytes: Buffer.byteLength(content, 'utf8') })
}

// --- run ----------------------------------------------------------------------

// The deterministic verdict on the model-facing run refusal, shared by the
// dispatcher and by tests.
export function runRefusalReason(command: string, jailUsable: boolean): string | null {
  if (!jailUsable) {
    return 'the sandbox (bubblewrap) is not available on this machine — run is refused rather than executing unjailed'
  }
  const verdict = precheckCommand(command)
  if (!verdict.ok) return verdict.reason
  return null
}

async function runTool(
  deps: ToolingDeps,
  cmd: string,
  timeoutSec: number | undefined
): Promise<string> {
  const refusal = runRefusalReason(cmd, deps.jailUsable)
  if (refusal !== null) return jsonError(refusal, 'refused')
  // Global concurrency (design doc §6.1): one registry for the tool `run`
  // and the run panel; per-chat seriality is structural (a chat's agent loop
  // dispatches one run at a time).
  const gateRefusal = deps.runGate?.() ?? null
  if (gateRefusal !== null) return jsonError(gateRefusal, 'refused')
  if (!fs.existsSync(deps.chatDir)) {
    return jsonError(
      'the chat directory does not exist yet — nothing to run against; create a file first'
    )
  }
  const startedAt = Date.now()
  const result = await runJailed({
    command: cmd,
    chatDir: deps.chatDir,
    timeoutSec: timeoutSec ?? deps.budgets.runDefaultTimeoutSec,
    outputCapBytes: deps.budgets.runMaxOutputBytes,
    spillOutput: (full) => offloadToOut(deps.chatDir, full, deps.budgets).pointer,
    onSpawned: (pid) => deps.onRunSpawned?.(pid)
  })
  deps.onRunFinished?.()
  if (result.error !== null) {
    return jsonError(result.error)
  }
  deps.recordRun?.({
    command: cmd,
    source: 'tool',
    exitCode: result.code,
    signal: result.signal,
    stdoutTail: cap(result.stdout, deps.budgets.journalTailBytes),
    stderrTail: cap(result.stderr, deps.budgets.journalTailBytes),
    endedAt: Date.now(),
    ...(result.outputPointer !== null ? { outputPointer: result.outputPointer } : {})
  })
  // One stream slice budget for the envelope: halves for stdout/stderr keep
  // the result under the tool cap with room for the JSON frame.
  const streamSlice = Math.floor((TOOL_RESULT_MAX_CHARS - 1024) / 2)
  const envelope = {
    code: result.code,
    signal: result.signal,
    timedOut: result.timedOut,
    durationMs: Date.now() - startedAt,
    stdout: cap(result.stdout, streamSlice),
    stderr: cap(result.stderr, streamSlice),
    totalBytes: result.totalBytes,
    outputPointer: result.outputPointer,
    outputCapped: result.outputCapped
  }
  return JSON.stringify(envelope)
}

// The text of the user message that started THIS turn: the LAST user
// message in the request body at stream start (design doc §4 write: the
// turn-starting message must explicitly name the rules for a `.rules.md`
// write). Anchoring to the first message of the conversation would keep
// the gate open forever after one early mention; anchoring to the last
// tracks the current turn's intent.
export function turnUserTextFromBody(messages: unknown[]): string {
  for (let i = messages.length - 1; i >= 0; i--) {
    const message = messages[i]
    if (
      message !== null &&
      typeof message === 'object' &&
      (message as Record<string, unknown>).role === 'user' &&
      typeof (message as Record<string, unknown>).content === 'string'
    ) {
      return (message as Record<string, unknown>).content as string
    }
  }
  return ''
}

// A continuation after an iteration-budget pause (design doc 2026-11-29
// §6): the wire state parked at the cap replaces the request body — the
// renderer never sees tool messages, so it cannot rebuild them. The parked
// model wins over the body's: the continuation runs on the model the turn
// started with. Returns the PARKED turn-starting user text, which stays
// the rules-gate anchor even when the convo's last user message is a
// mid-turn steering block; the parked convo already carries the rules note
// from the turn's start, so the caller must not re-apply it.
export function applyResumeStart(
  body: { model: unknown; messages: unknown },
  parked: { convo: unknown[]; model: string; turnUserText: string }
): string {
  body.messages = parked.convo
  body.model = parked.model
  return parked.turnUserText
}

// --- dispatch -----------------------------------------------------------------

function parseArgs(argsJson: unknown): Record<string, unknown> | string {
  if (typeof argsJson !== 'string' || argsJson.trim().length === 0) return {}
  try {
    const parsed: unknown = JSON.parse(argsJson)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as Record<string, unknown>
    }
    return 'Arguments must be a JSON object'
  } catch {
    return 'Arguments are not valid JSON'
  }
}

const asString = (value: unknown): string | null =>
  typeof value === 'string' && value.length > 0 ? value : null

const asTimeout = (value: unknown, maxSec: number): number | undefined =>
  typeof value === 'number' && Number.isFinite(value) && value > 0
    ? Math.min(value, maxSec)
    : undefined

// Tool errors are returned as JSON content, never thrown: the model reads
// them and can correct itself (wrong path, no runs yet, refusal boundary).
async function dispatchToolingToolInner(
  deps: ToolingDeps,
  name: unknown,
  argsJson: unknown
): Promise<string> {
  const argsOrError = parseArgs(argsJson)
  if (typeof argsOrError === 'string') return jsonError(argsOrError)
  const args = argsOrError

  try {
    switch (name) {
      case 'read': {
        const relPath = asString(args.path) ?? '.'
        if (isSnapshotsPath(canonicalWorkspaceRel(deps.chatDir, relPath))) {
          return jsonError(
            '.snapshots/ is the rollback layer — it is not tool-addressable',
            'refused'
          )
        }
        // Directory vs file by what's actually on disk; a buffered path is
        // a file even before it exists on disk.
        const buffered = deps.buffers.has(canonicalWorkspaceRel(deps.chatDir, relPath))
        let isDir = false
        if (!buffered) {
          try {
            const abs = resolveInWorkspaceReal(deps.chatDir, relPath, false)
            isDir = fs.statSync(abs).isDirectory()
          } catch {
            isDir = relPath === '' || relPath === '.' // a missing root reads as an empty manifest
          }
        }
        if (relPath === '' || relPath === '.' || isDir) {
          const dir = relPath === '' ? '.' : relPath
          if (dir !== '.' && dir !== '') {
            // Only the chat root manifests the hidden classes.
            return buildManifest(deps, dir)
          }
          return buildManifest(deps, '')
        }
        return readFileTool(deps, relPath)
      }
      case 'write': {
        const relPath = asString(args.path)
        if (relPath === null) return jsonError('path must be a non-empty string')
        if (typeof args.content !== 'string') return jsonError('content must be a string')
        if (args.content.length > deps.budgets.messageMaxChars) {
          return jsonError(
            `content too large (${String(args.content.length)} chars, cap ${String(deps.budgets.messageMaxChars)})`
          )
        }
        return writeTool(deps, relPath, args.content)
      }
      case 'run': {
        const cmd = asString(args.cmd)
        if (cmd === null) return jsonError('cmd must be a non-empty string')
        return await runTool(deps, cmd, asTimeout(args.timeoutSec, deps.budgets.runTimeoutMaxSec))
      }
      case 'get_run_output': {
        const run = deps.getLastRun()
        if (!run) return jsonError('No runs recorded in this chat yet')
        return cap(
          JSON.stringify({
            command: run.command,
            source: run.source ?? 'unknown',
            exitCode: run.exitCode,
            signal: run.signal,
            running: run.endedAt === null,
            stdoutTail: run.stdoutTail,
            stderrTail: run.stderrTail,
            outputPointer: run.outputPointer ?? null
          }),
          TOOL_RESULT_MAX_CHARS
        )
      }
      case 'search': {
        const pattern = asString(args.pattern)
        if (pattern === null) return jsonError('pattern must be a non-empty string')
        return searchTool(deps, pattern, asString(args.path) ?? '.')
      }
      case 'tooling_rules': {
        return cap(deps.skillDocument, TOOL_RESULT_MAX_CHARS)
      }
      default:
        return jsonError(`Unknown tool: ${String(name)}`)
    }
  } catch (error) {
    return jsonError((error as Error).message)
  }
}

// --- dispatch logging ----------------------------------------------------------

// The key argument that identifies the call in one log line: the path for
// read/write, the command for run, the pattern for search; '-' when the
// tool takes none (get_run_output, tooling_rules) or the args never parsed.
const LOG_ARG_MAX_CHARS = 100

function toolLogArg(name: unknown, args: Record<string, unknown>): string {
  let raw: unknown
  switch (name) {
    case 'read':
      raw = asString(args.path) ?? '.' // the dispatcher's default: the root manifest
      break
    case 'write':
      raw = args.path
      break
    case 'run':
      raw = args.cmd
      break
    case 'search':
      raw = args.pattern
      break
    default:
      raw = undefined
  }
  const text = typeof raw === 'string' && raw.length > 0 ? raw : '-'
  return text.length > LOG_ARG_MAX_CHARS ? `${text.slice(0, LOG_ARG_MAX_CHARS)}…` : text
}

// The outcome of a dispatch, read off the result the model got: a JSON
// object with an `error` field is a failure — `refused` when the policy
// marker is set (jsonError's kind), a plain error otherwise. Anything else
// — plain text (read's header+content) or JSON without `error` — is a
// success. A capped error line is not parseable JSON; the prefix check
// keeps it classified as a failure.
function classifyToolResult(result: string): { outcome: ToolLogEntry['outcome']; detail?: string } {
  try {
    const parsed: unknown = JSON.parse(result)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      const record = parsed as Record<string, unknown>
      if (typeof record.error === 'string') {
        return record.refused === true
          ? { outcome: 'refused', detail: record.error }
          : { outcome: 'error', detail: record.error }
      }
    }
  } catch {
    if (result.startsWith('{"error":')) {
      return { outcome: 'error', detail: result }
    }
  }
  return { outcome: 'ok' }
}

const LOG_DETAIL_MAX_CHARS = 200

// The single funnel every tool call passes through: dispatch, then report
// one entry. The args are parsed a second time here (the inner dispatch
// parses its own copy) so the logging stays a wrapper with the dispatch
// untouched. A logging failure must never break the tool call — the same
// contract the log sink itself keeps.
export async function dispatchToolingTool(
  deps: ToolingDeps,
  name: unknown,
  argsJson: unknown
): Promise<string> {
  const startedAt = Date.now()
  const result = await dispatchToolingToolInner(deps, name, argsJson)
  if (deps.logTool) {
    try {
      const parsedArgs = parseArgs(argsJson)
      const verdict = classifyToolResult(result)
      const detail =
        verdict.detail !== undefined && verdict.detail.length > LOG_DETAIL_MAX_CHARS
          ? `${verdict.detail.slice(0, LOG_DETAIL_MAX_CHARS)}…`
          : verdict.detail
      deps.logTool({
        name: typeof name === 'string' ? name : String(name),
        arg: typeof parsedArgs === 'string' ? '-' : toolLogArg(name, parsedArgs),
        outcome: verdict.outcome,
        ...(detail !== undefined ? { detail } : {}),
        durationMs: Date.now() - startedAt,
        resultBytes: Buffer.byteLength(result, 'utf8')
      })
    } catch {
      // observability is never a failure path of the tool itself
    }
  }
  return result
}

// --- streamed tool_calls assembly --------------------------------------------

export interface AssembledToolCall {
  id: string
  name: string
  arguments: string
}

// Assemble streamed tool_calls deltas (the probed wire shape: a call's
// first fragment carries id + function.name, later fragments append
// function.arguments, all keyed by index). Malformed entries are skipped;
// a call left without an id is rejected by the loop.
export function assembleToolCalls(deltas: unknown[]): AssembledToolCall[] {
  const byIndex = new Map<number, AssembledToolCall>()
  for (const raw of deltas) {
    if (raw === null || typeof raw !== 'object') continue
    const delta = raw as Record<string, unknown>
    const index = typeof delta.index === 'number' ? delta.index : 0
    const fn = (
      delta.function !== null && typeof delta.function === 'object' ? delta.function : {}
    ) as Record<string, unknown>
    let call = byIndex.get(index)
    if (!call) {
      call = { id: '', name: '', arguments: '' }
      byIndex.set(index, call)
    }
    if (typeof delta.id === 'string') call.id = delta.id
    if (typeof fn.name === 'string') call.name = fn.name
    if (typeof fn.arguments === 'string') call.arguments += fn.arguments
  }
  return [...byIndex.entries()].sort((a, b) => a[0] - b[0]).map(([, call]) => call)
}

// --- agent loop ---------------------------------------------------------------

// One streamed round as the main process runs it: content deltas are
// forwarded to the renderer live inside the round; the loop sees only the
// assembled outcome.
export interface StreamedRound {
  content: string
  toolCalls: AssembledToolCall[]
  finishReason: string | null
}

export type StreamRoundFn = (body: Record<string, unknown>) => Promise<StreamedRound>

// Turn steering (design doc 2026-11-29 §6.2): the renderer pushes merged
// correction blocks while a turn runs; the loop consumes them at the
// tool-call boundaries — the hook merges everything waiting into ONE
// insertion, no matter how many blocks arrived since the last boundary
// (at most one insertion per boundary).
export interface AgentLoopHooks {
  takeSteering?: () => string | null
}

// The tool-calling agent loop over streamed rounds: a round with tool calls
// appends the assistant message and the dispatched role:tool results and
// continues; a content round ends the loop. Waiting corrections are
// delivered between iterations — after the tool results, before the next
// round — so the model continues the SAME turn with them. The iteration cap
// is the named `turnMaxIterations` budget, not a constant.
// What a finished agent loop leaves behind. On the iteration cap the loop
// does NOT throw (design doc 2026-11-29 §6: exhaustion is a pause, not an
// error) — it returns the full wire state, so the caller can park it and
// continue the same turn later: resuming is this same function called with
// the capped convo and a fresh budget window. API errors still throw.
export type AgentLoopResult =
  | { kind: 'converged'; content: string }
  | { kind: 'capped'; convo: unknown[]; iterations: number }

export async function toolAgentLoop(
  streamRound: StreamRoundFn,
  deps: ToolingDeps,
  model: string,
  messages: unknown[],
  hooks: AgentLoopHooks = {}
): Promise<AgentLoopResult> {
  const convo: unknown[] = [...messages]
  const maxIterations = Math.max(1, deps.budgets.turnMaxIterations)
  for (let iteration = 0; iteration < maxIterations; iteration++) {
    // A snapshot per round: the round function is async, and the loop's
    // later appends must not leak into an in-flight request's body.
    const round = await streamRound({ model, messages: [...convo], tools: TOOLING_TOOLS })
    if (round.toolCalls.length > 0) {
      convo.push({
        role: 'assistant',
        content: round.content.length > 0 ? round.content : null,
        tool_calls: round.toolCalls.map((call) => ({
          id: call.id,
          type: 'function',
          function: { name: call.name, arguments: call.arguments }
        }))
      })
      for (const call of round.toolCalls) {
        if (call.id.length === 0) throw new Error('Malformed tool call (no id)')
        convo.push({
          role: 'tool',
          tool_call_id: call.id,
          content: await dispatchToolingTool(deps, call.name, call.arguments)
        })
      }
      // Tool-call boundary: deliver the waiting correction block, if any.
      const steer = hooks.takeSteering?.() ?? null
      if (steer !== null) {
        convo.push({ role: 'user', content: steer })
      }
      continue
    }
    return { kind: 'converged', content: round.content }
  }
  return { kind: 'capped', convo, iterations: maxIterations }
}
