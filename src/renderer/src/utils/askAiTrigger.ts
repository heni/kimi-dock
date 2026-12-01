// ✨ Ask AI: the prefill text the run panel's button puts into the chat
// composer (design doc 2026-11-28 §6: the action is a question prefill, not
// a sent user replica). Pure — unit tests compile this module with the
// project's tsc and run it under node:test. The text is human-readable; the
// user edits it and sends — the model pulls the details itself via the chat
// tooling (tooling.ts); the wording follows the approved design doc.

// The .js extension is deliberate: the unit-test build runs the compiled
// output under Node ESM, which requires explicit extensions (vite and tsc
// resolve it to the .ts source).
import { dirtyPaths, getDraft } from './draftStore.js'

export interface AskAiTriggerInput {
  file: string // relative path inside the chat directory
  command: string
  source: 'builtin' | 'run-json' | 'free-form'
  exitCode: number | null // null: no run yet, or killed by a signal
  signal: string | null
  running?: boolean // a run is in flight right now
  fileDirty?: boolean // the file has unsaved editor changes right now
}

const COMMAND_MAX_CHARS = 300

const SOURCE_LABELS: Record<AskAiTriggerInput['source'], string> = {
  builtin: 'built-in',
  'run-json': 'run.json',
  'free-form': 'free-form'
}

const capCommand = (command: string): string =>
  command.length > COMMAND_MAX_CHARS ? `${command.slice(0, COMMAND_MAX_CHARS)}…` : command

export function buildAskAiTrigger(input: AskAiTriggerInput): string {
  const command = `\`${capCommand(input.command)}\``
  const source = `(${SOURCE_LABELS[input.source]})`
  // The dirty flag grounds the first answer: the model must analyze the
  // buffer, not yesterday's disk (read returns the buffer).
  const dirty = input.fileDirty
    ? ' Файл сейчас имеет несохранённые изменения в редакторе — read вернёт актуальный буфер, а не диск.'
    : ''
  if (input.exitCode === 0) {
    return `Объясни, что делает программа в \`${input.file}\`. Последний запуск: exit 0, команда ${source}: ${command}${dirty}`
  }
  const outcome = input.running
    ? 'запущен и ещё выполняется'
    : input.exitCode !== null
      ? `exit ${input.exitCode}`
      : input.signal !== null
        ? `killed (${input.signal})`
        : 'запуск ещё не выполнялся'
  return `Разберись с последним запуском \`${input.file}\`: ${outcome}, команда ${source}: ${command}${dirty}`
}

// The ✨ prefill for a chat with NO file open yet (an empty chat): the
// button still works — the tooling creates the directory on the first
// write. The user states the actual wish in the next message.
export function buildFirstArtifactTrigger(): string {
  return 'Если в рабочей директории чата ещё нет файлов — создай первый по моей следующей просьбе (write создаст директорию автоматически). Начни с read без аргументов, чтобы увидеть текущее состояние.'
}

// --- unsaved buffers pushed with the request ---------------------------------

// Caps on the buffer push — the same limits main enforces when parsing the
// payload (TOOLING_BUFFER_* in src/main/index.ts); keep in sync. A draft
// over the cap is skipped: that file's reads degrade to disk instead of
// bricking the whole pass.
export const TOOLING_BUFFER_MAX_ENTRIES = 64
export const TOOLING_BUFFER_MAX_CHARS = 64 * 1024

// The chat's unsaved editor drafts as { path: content }, sent at stream
// start so the tooling reads the live buffers instead of the stale disk.
// Freshness is per pass: the next send pushes a new snapshot.
export function collectToolingBuffers(chatId: string): Record<string, string> {
  const buffers: Record<string, string> = {}
  let count = 0
  for (const path of dirtyPaths(chatId)) {
    if (count >= TOOLING_BUFFER_MAX_ENTRIES) break
    const draft = getDraft(chatId, path)
    if (!draft || draft.content.length > TOOLING_BUFFER_MAX_CHARS) continue
    buffers[path] = draft.content
    count += 1
  }
  return buffers
}

// --- which run the trigger describes ------------------------------------------

export interface RunExit {
  code: number | null
  signal: string | null
  file: string | null
  command: string
  source: AskAiTriggerInput['source']
}

export interface AskAiContextInput {
  running: boolean
  runningFile: string | null // the file the in-flight run started for
  runningCtx: { command: string; source: AskAiTriggerInput['source'] }
  lastExit: RunExit | null
  currentFile: string | null
  currentCommand: string
  currentSource: AskAiTriggerInput['source']
}

export interface AskAiContext {
  command: string
  source: AskAiTriggerInput['source']
  exitCode: number | null
  signal: string | null
  running: boolean
}

// The trigger describes the run when one exists FOR THIS FILE: mid-run →
// the running command/source (an in-flight run has no exit yet, whatever
// the previous one was); exited → the run's own tags (a post-run edit must
// not rewrite what ran); no run for this file → the current line. A run
// in flight for ANOTHER file does not leak into this file's trigger.
export function selectAskAiContext(input: AskAiContextInput): AskAiContext {
  if (input.running && input.runningFile === input.currentFile) {
    return {
      command: input.runningCtx.command,
      source: input.runningCtx.source,
      exitCode: null,
      signal: null,
      running: true
    }
  }
  const exitForFile =
    input.lastExit && input.lastExit.file === input.currentFile ? input.lastExit : null
  if (exitForFile) {
    return {
      command: exitForFile.command,
      source: exitForFile.source,
      exitCode: exitForFile.code,
      signal: exitForFile.signal,
      running: false
    }
  }
  return {
    command: input.currentCommand,
    source: input.currentSource,
    exitCode: null,
    signal: null,
    running: false
  }
}
