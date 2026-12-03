import { useCallback, useEffect, useRef, useState } from 'react'
import {
  buildFirstArtifactTrigger,
  buildAskAiTrigger,
  selectAskAiContext,
  RunExit
} from '../utils/askAiTrigger'
import { hasDraft } from '../utils/draftStore'

type ResolvedRun = {
  spec: { command: string; env?: Record<string, string>; cwd?: string; timeoutSec?: number }
  source: 'builtin' | 'run-json'
  matchedGlob?: string
  hint?: string
}

interface RunPanelProps {
  chatId: string
  currentFile: string | null
  skillArmed: boolean
  onToggleSkill: () => void
  saveCurrentFile: () => Promise<boolean>
  // EditorView's surface-level Ctrl+F5 fires whatever is registered here.
  registerRun?: (fn: (() => Promise<void>) | null) => void
  hasSession: boolean
  // ✨ Ask AI: the question prefill, handed to the artifact's own chat
  // (design doc C.14 — cross-chat targeting is out of the MVP).
  onAskAi: (input: { text: string }) => void
}

interface OutputChunk {
  stream: 'stdout' | 'stderr' | 'system'
  data: string
}

const OUTPUT_MAX_CHARS = 100_000
const HISTORY_MAX = 50

const historyKey = (chatId: string): string => `run-history:${chatId}`

function loadHistory(chatId: string): string[] {
  try {
    const raw = localStorage.getItem(historyKey(chatId))
    const parsed: unknown = raw ? JSON.parse(raw) : []
    return Array.isArray(parsed) ? parsed.filter((c): c is string => typeof c === 'string') : []
  } catch {
    return []
  }
}

// Tier-1 run console: the resolved command (built-in table < run.json) is
// prefilled; editing it is the free-form level. No stdin — interactive
// programs do not fit here (the run.json skill says so too).
export default function RunPanel({
  chatId,
  currentFile,
  skillArmed,
  onToggleSkill,
  saveCurrentFile,
  registerRun,
  hasSession,
  onAskAi
}: RunPanelProps): React.JSX.Element {
  const [resolved, setResolved] = useState<ResolvedRun | null>(null)
  const [runJsonError, setRunJsonError] = useState<string | null>(null)
  const [command, setCommand] = useState('')
  const [chunks, setChunks] = useState<OutputChunk[]>([])
  const [runningId, setRunningId] = useState<string | null>(null)
  const [exitInfo, setExitInfo] = useState<string | null>(null)
  // Structured twin of exitInfo for the ✨ trigger (exit code vs signal).
  // Tagged with the file, command and source the run started with: a late
  // proc-exit after a file switch must not pair the new file's name with
  // the old file's run, and a post-run edit must not rewrite what ran.
  const [lastExit, setLastExit] = useState<RunExit | null>(null)
  const [history, setHistory] = useState<string[]>(() => loadHistory(chatId))
  // ⧉ copy feedback: null = idle, then ✓/✗ for a moment (the 3.5.5
  // copy-answer pattern) — a silent copy is indistinguishable from a dead
  // button, and the timer reset must not wipe a fresh ✗. The failure keeps
  // main's reason so the title can say WHAT failed (ui-design §5).
  const [copyState, setCopyState] = useState<{ ok: boolean; error?: string } | null>(null)
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | null>(null)
  const runningIdRef = useRef<string | null>(null)
  const runningFileRef = useRef<string | null>(null)
  const runningCommandRef = useRef<string>('')
  const runningSourceRef = useRef<'builtin' | 'run-json' | 'free-form'>('free-form')
  const outputRef = useRef<HTMLDivElement | null>(null)

  // Resolve the command for the current file; prefill the editable command.
  // lastExit survives file switches on purpose: it is tagged with its file,
  // and exitForFile scopes it — switching back must not forget a failed run.
  useEffect(() => {
    setExitInfo(null)
    if (!currentFile) {
      setResolved(null)
      setRunJsonError(null)
      setCommand('')
      return
    }
    let cancelled = false
    window.api
      ?.procResolve(chatId, currentFile)
      .then((result) => {
        if (cancelled) return
        if (!result?.success) {
          setResolved(null)
          setRunJsonError(result?.error ?? 'Resolve failed')
          setCommand('')
          return
        }
        const next = (result.resolved ?? null) as ResolvedRun | null
        setResolved(next)
        setRunJsonError(result.runJsonError ?? null)
        setCommand(next?.spec.command ?? '')
      })
      .catch(() => {})
    return () => {
      cancelled = true
    }
  }, [chatId, currentFile])

  // Per-chat command history.
  useEffect(() => {
    setHistory(loadHistory(chatId))
    setChunks([])
    setExitInfo(null)
    setLastExit(null)
  }, [chatId])

  // Process events, filtered to the run this panel started.
  useEffect(() => {
    const offOutput = window.api?.onProcOutput?.((event) => {
      if (event.id !== runningIdRef.current) return
      setChunks((prev) => {
        const next = [...prev, { stream: event.stream, data: event.data }]
        let total = next.reduce((sum, c) => sum + c.data.length, 0)
        while (total > OUTPUT_MAX_CHARS && next.length > 1) {
          total -= next[0].data.length
          next.shift()
        }
        return next
      })
    })
    const offExit = window.api?.onProcExit?.((event) => {
      if (event.id !== runningIdRef.current) return
      runningIdRef.current = null
      setRunningId(null)
      setLastExit({
        code: event.code,
        signal: event.signal,
        file: runningFileRef.current,
        command: runningCommandRef.current,
        source: runningSourceRef.current
      })
      setExitInfo(
        event.code !== null ? `exit ${event.code}` : `killed (${event.signal ?? 'signal'})`
      )
    })
    return () => {
      offOutput?.()
      offExit?.()
    }
  }, [])

  // Autoscroll the output on new chunks.
  useEffect(() => {
    const el = outputRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [chunks])

  const pushHistory = useCallback(
    (cmd: string): void => {
      setHistory((prev) => {
        const next = [cmd, ...prev.filter((c) => c !== cmd)].slice(0, HISTORY_MAX)
        try {
          localStorage.setItem(historyKey(chatId), JSON.stringify(next))
        } catch {
          // storage full/blocked — history is best-effort
        }
        return next
      })
    },
    [chatId]
  )

  const handleRun = useCallback(async (): Promise<void> => {
    const cmd = command.trim()
    // Re-entry guard is the ref, not the state: it is set before the first
    // await, so a second trigger (Enter + click + Ctrl+F5) cannot slip past
    // while the save/start round-trips are in flight.
    if (!cmd || runningIdRef.current) return
    runningIdRef.current = 'starting'
    runningFileRef.current = currentFile
    runningCommandRef.current = cmd
    // Files are saved before the run.
    const saved = await saveCurrentFile()
    if (!saved) {
      runningIdRef.current = null
      return
    }

    setChunks([])
    setExitInfo(null)
    setLastExit(null)
    // The resolved spec's extras (env/cwd/timeoutSec) apply only while the
    // command is the resolved one; an edited command is free-form.
    const useSpec = resolved && cmd === resolved.spec.command
    const source = useSpec ? resolved.source : 'free-form'
    runningSourceRef.current = source
    let result
    try {
      result = await window.api?.procStart({
        chatId,
        command: cmd,
        source,
        ...(useSpec && resolved.spec.env ? { env: resolved.spec.env } : {}),
        ...(useSpec && resolved.spec.cwd ? { cwd: resolved.spec.cwd } : {}),
        ...(useSpec && resolved.spec.timeoutSec ? { timeoutSec: resolved.spec.timeoutSec } : {})
      })
    } catch (error) {
      result = { success: false, error: (error as Error).message }
    }
    if (!result?.success || !result.id) {
      runningIdRef.current = null
      setChunks([{ stream: 'system', data: `Failed to start: ${result?.error ?? 'unknown'}` }])
      return
    }
    runningIdRef.current = result.id
    setRunningId(result.id)
    pushHistory(cmd)
  }, [command, resolved, chatId, currentFile, saveCurrentFile, pushHistory])

  // Surface-level Ctrl+F5 (EditorView's gated keydown) runs the same path
  // as the ▶ Run button.
  useEffect(() => {
    if (!registerRun) return
    registerRun(handleRun)
    return () => registerRun(null)
  }, [registerRun, handleRun])

  const handleStop = (): void => {
    if (runningIdRef.current) void window.api?.procStop(runningIdRef.current)
  }

  // ⧉ copies the latest run's FULL output: main reads the run's spool (kept
  // until this chat's next run) or the `.out/` recording — not the capped
  // display, which drops the head past OUTPUT_MAX_CHARS.
  const handleCopyOutput = async (): Promise<void> => {
    const result = await window.api?.copyRunOutput(chatId)
    if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    setCopyState({ ok: !!result?.success, error: result?.error })
    copyTimerRef.current = setTimeout(() => setCopyState(null), 2000)
  }

  useEffect(() => {
    return () => {
      if (copyTimerRef.current) clearTimeout(copyTimerRef.current)
    }
  }, [])

  // Only this file's own run counts: a late exit from another file's run
  // must not leak into the trigger or the attention highlight.
  const exitForFile = lastExit && lastExit.file === currentFile ? lastExit : null

  // ✨ Ask AI: diagnose the last run (or explain the program) in the chat;
  // with no file open yet it bootstraps the chat's first artifact — the
  // tools create the directory on demand. Pure prefill: the user reviews
  // the question and sends it.
  const handleAskAi = (): void => {
    if (!currentFile) {
      onAskAi({ text: buildFirstArtifactTrigger() })
      return
    }
    const useSpec = resolved && command.trim() === resolved.spec.command
    onAskAi({
      text: buildAskAiTrigger({
        file: currentFile,
        // The dirty flag tells the model up front that the buffer, not the
        // disk, is the file's current truth (read returns it).
        fileDirty: hasDraft(chatId, currentFile),
        ...selectAskAiContext({
          // The ref, not the state: it is set before the save/start
          // round-trips, so a click in that window still sees the run.
          running: runningIdRef.current !== null,
          runningFile: runningFileRef.current,
          runningCtx: { command: runningCommandRef.current, source: runningSourceRef.current },
          lastExit,
          currentFile,
          currentCommand: command.trim(),
          currentSource: useSpec ? resolved.source : 'free-form'
        })
      })
    })
  }

  const askDisabled = !hasSession
  const askTitle = !hasSession
    ? 'Log in with your Kimi account (Settings → Kimi Account) to ask AI'
    : !currentFile
      ? 'Ask AI — it can create this chat’s first artifact (the directory appears on the first write)'
      : 'Ask AI about this run in the chat'

  // A failed copy says why in the title (the ✗ alone is not a diagnosis);
  // mid-run there is no full output yet — the spool is still growing — so
  // the button stays disabled until the run ends.
  const copyTitle =
    copyState && !copyState.ok && copyState.error
      ? copyState.error
      : runningId !== null
        ? 'Copy the full output — available when the run ends'
        : "Copy the full output of the latest run to the clipboard — from the run's recording, not the capped display"

  return (
    <div className="run-panel">
      <div className="run-panel-header">
        <span className="run-panel-title">Run</span>
        {resolved && (
          <span className="run-source" title={resolved.matchedGlob ?? ''}>
            {resolved.source === 'run-json' ? `run.json: ${resolved.matchedGlob}` : 'built-in'}
          </span>
        )}
        <button
          // Attention = this file's run did not exit 0 (non-zero or
          // killed): a failed run is what the button is for.
          className={`run-ask-btn${exitForFile && exitForFile.code !== 0 ? ' attention' : ''}`}
          onClick={handleAskAi}
          disabled={askDisabled}
          title={askTitle}
          aria-label={
            !currentFile ? 'Ask AI — bootstrap this chat’s first artifact' : 'Ask AI about this run'
          }
        >
          ✨ Ask AI
        </button>
        <button
          className={`run-skill-btn${skillArmed ? ' armed' : ''}`}
          onClick={onToggleSkill}
          title="AI run.json assistant: while armed, your offline-chat messages carry the run.json authoring instructions, so the AI can write or fix this chat's run.json. Click to arm/disarm."
        >
          AI: run.json
        </button>
        <button
          className="run-copy-btn"
          onClick={() => void handleCopyOutput()}
          disabled={runningId !== null || (chunks.length === 0 && !exitInfo)}
          title={copyTitle}
          aria-label={
            copyState === null
              ? 'Copy the latest run output'
              : copyState.ok
                ? 'Run output copied to the clipboard'
                : 'Copying the run output failed'
          }
        >
          {copyState === null ? '⧉' : copyState.ok ? '✓' : '✗'}
        </button>
      </div>

      {runJsonError && <div className="run-warning">⚠️ {runJsonError} — built-in table used.</div>}
      {resolved?.hint && <div className="run-hint">{resolved.hint}</div>}

      <div className="run-command-row">
        <input
          className="run-command-input"
          value={command}
          onChange={(e) => setCommand(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter') void handleRun()
          }}
          placeholder={currentFile ? 'Command to run…' : 'Open a file to run it'}
          disabled={!currentFile}
          spellCheck={false}
        />
        {history.length > 0 && (
          <select
            className="run-history"
            value=""
            onChange={(e) => {
              if (e.target.value) setCommand(e.target.value)
            }}
            title="Command history (this chat)"
          >
            <option value="" disabled>
              history
            </option>
            {history.map((cmd) => (
              <option key={cmd} value={cmd}>
                {cmd.length > 60 ? `${cmd.slice(0, 60)}…` : cmd}
              </option>
            ))}
          </select>
        )}
        {runningId ? (
          <button className="run-stop-btn" onClick={handleStop}>
            ■ Stop
          </button>
        ) : (
          <button
            className="run-start-btn"
            onClick={() => void handleRun()}
            disabled={!command.trim() || !currentFile}
            title="Ctrl+F5"
          >
            ▶ Run
          </button>
        )}
      </div>

      <div className="run-output" ref={outputRef}>
        {chunks.length === 0 ? (
          <div className="run-output-empty">
            {currentFile ? 'Output appears here. No stdin in tier 1.' : 'No file open.'}
          </div>
        ) : (
          chunks.map((chunk, i) => (
            <pre key={i} className={`run-chunk ${chunk.stream}`}>
              {chunk.data}
            </pre>
          ))
        )}
        {exitInfo && (
          <div className={`run-exit${exitInfo === 'exit 0' ? ' ok' : ' fail'}`}>{exitInfo}</div>
        )}
      </div>
    </div>
  )
}
