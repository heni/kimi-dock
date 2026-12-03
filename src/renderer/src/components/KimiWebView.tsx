import { useEffect, useLayoutEffect, useMemo, useState, useRef, useCallback } from 'react'
import { Conversation, offlineManager } from '../utils/offlineManager'
import ChatMarkdown from './ChatMarkdown'
import {
  appendUserMessage,
  markSyncing,
  mergeSteerContents,
  pendingUserMessages,
  revertToPending,
  settleInterruptedTurn,
  settleTurnOutcome,
  TOOLING_SYSTEM_LAYER
} from '../utils/chatFlow'
import RUN_JSON_SKILL from '../../../../resources/skills/run-json/SKILL.md?raw'
import { collectToolingBuffers } from '../utils/askAiTrigger'
import { countContextChars, estimateTokens } from '../utils/contextUsage'
import {
  buildRequestAssembly,
  canCompact as hasCompactiblePrefix,
  exportTranscriptMarkdown,
  insertCompactMessage,
  lastCompactIndex,
  removeCompactMessage,
  splitForCompaction,
  tailBoundaryMatches
} from '../utils/contextAssembly'
import LoadingSkeleton from './LoadingSkeleton'
import { decideOnlineTransition } from '../utils/transition'
import '../assets/KimiWebView.css'

type ConnectionStatus = 'online' | 'offline' | 'checking' | 'error'

type WebviewTag = HTMLElement & {
  src: string
  reload: () => void
  executeJavaScript: (code: string) => Promise<unknown>
  addEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
  removeEventListener: (type: string, listener: EventListenerOrEventListenerObject) => void
}

type WebviewDidFailLoadEvent = Event & {
  errorCode: number
  errorDescription: string
}

type WebviewConsoleMessageEvent = Event & {
  level: number
  message: string
}

interface KimiWebViewProps {
  currentConversation: Conversation | null
  isOffline: boolean
  forceOffline: boolean
  // Session-only offline view (the ✨ Ask AI flow): shown without touching
  // the persisted flag; the notice offers an explicit way back.
  sessionOffline: boolean
  onExitSessionOffline: () => void
  hasSession: boolean
  settingsReady: boolean
  onAuthRequired: () => void
  onOpenArtifacts: (conversation: Conversation) => void
  runSkillArmed: boolean
  onDisarmRunSkill: () => void
  // ✨ Ask AI: a PREFILL for the composer (design doc 2026-11-28 §6 — the
  // action is a question prefill, not a sent user replica). The nonce makes
  // every click a fresh value, so repeat clicks re-trigger the effect.
  // Consumed exactly once (the callback clears it).
  askAiPrefill: { text: string; nonce: number } | null
  onAskAiPrefillConsumed: () => void
  // The header's rules control: open `.rules.md` of this chat in the editor.
  onOpenRules: (conversation: Conversation) => void
  // The header's resource counters deep-link into Settings → Advanced.
  onOpenSettings: () => void
}

export default function KimiWebView({
  currentConversation,
  isOffline,
  forceOffline,
  sessionOffline,
  onExitSessionOffline,
  hasSession,
  settingsReady,
  onAuthRequired,
  onOpenArtifacts,
  runSkillArmed,
  onDisarmRunSkill,
  askAiPrefill,
  onAskAiPrefillConsumed,
  onOpenRules,
  onOpenSettings
}: KimiWebViewProps): React.JSX.Element {
  const [connectionStatus, setConnectionStatus] = useState<ConnectionStatus>(
    navigator.onLine ? 'online' : 'offline'
  )
  const [isLoading, setIsLoading] = useState(true)
  const [loadError, setLoadError] = useState<string | null>(null)
  const [retryCount, setRetryCount] = useState(0)
  const [activeConversation, setActiveConversation] = useState<Conversation | null>(null)
  const [inputValue, setInputValue] = useState('')
  // Per-chat queues (design doc 2026-11-29 §6.2): each conversation's turn
  // runs independently — chat A's reply never blocks chat B. activePasses
  // is the render mirror of processingRef; the typing indicator and send
  // errors render only for the chat they belong to.
  const processingRef = useRef<Set<string>>(new Set())
  const [activePasses, setActivePasses] = useState<Set<string>>(new Set())
  const [sendError, setSendError] = useState<{
    convId: string | null
    message: string
    // Transient failures set it: the queued messages retry on the next
    // send. Named states (context full, over the per-message cap) do not —
    // retrying unchanged just refuses again.
    retryHint?: boolean
  } | null>(null)
  // Iteration-budget pauses (design doc 2026-11-29 §6): per chat, the
  // continuation offer parked after a capped turn — total tool rounds so
  // far and whether a partial reply was persisted. Session-only, mirroring
  // main's parked wire state; a fresh send in the chat or a resume
  // consumes it.
  const [pausedTurns, setPausedTurns] = useState<
    Map<string, { rounds: number; hasReply: boolean }>
  >(new Map())
  // The per-chat stream runtime: the provisional bubble's text mirrors the
  // viewed chat's record here; streamVersion bumps on every stream event so
  // the render path re-reads the refs (deltas arrive outside React's render
  // cycle). A record lives from its stream's successful start until the
  // turn's outcome settles — one record per pass iteration.
  const streamsRef = useRef<
    Map<string, { requestId: string; text: string; started: boolean; toolCalls: number }>
  >(new Map())
  const [streamVersion, setStreamVersion] = useState(0)
  // requestId → conversationId, for routing stream events to their chat.
  const requestConvRef = useRef<Map<string, string>>(new Map())
  // Turn steering bookkeeping, per chat and in push order: which message ids
  // each pushed block carried. The outcome's steerConsumed count says how
  // many blocks the model saw; the rest are re-queued.
  const steeredBlocksRef = useRef<Map<string, string[][]>>(new Map())
  // One waiter per in-flight stream: the queue parks on the promise until
  // the done/paused/error event for its requestId arrives.
  const streamWaitersRef = useRef<
    Map<
      string,
      {
        resolve: (outcome: {
          aborted: boolean
          dispatched: boolean
          text: string
          steerConsumed: number
          paused?: boolean
          iterations?: number
        }) => void
        reject: (error: Error) => void
      }
    >
  >(new Map())
  const streamCounterRef = useRef(0)
  // Copy-answer feedback: which message was just copied (or failed to copy).
  const [copyState, setCopyState] = useState<{ id: string; ok: boolean } | null>(null)
  const copyResetRef = useRef<NodeJS.Timeout | null>(null)
  const webviewRef = useRef<WebviewTag | null>(null)
  // The live webview element as state: load listeners attach off this, so
  // every (re)mount — offline boot, error-UI reload, surface switch —
  // re-arms them. Flag-based effect deps missed remounts where the flags
  // happened not to change.
  const [webviewEl, setWebviewEl] = useState<WebviewTag | null>(null)
  const attachWebview = useCallback((el: WebviewTag | null): void => {
    webviewRef.current = el
    setWebviewEl(el)
  }, [])
  // Keep-mounted (docs/ui-design.md §6): once the webview first mounts, the
  // offline view only CSS-hides it — repeat offline↔online transitions
  // return to the live SPA instantly, without a reload. It mounts lazily
  // and only after the settings are known (the effect below): a boot into
  // offline mode — network or forced — renders no webview until the first
  // transition. isOffline alone cannot gate the first paint: the forced
  // flag arrives asynchronously from settings.
  const [webviewMounted, setWebviewMounted] = useState(false)
  // Set on the first did-finish-load: a loaded SPA self-heals reconnects,
  // so passive transitions stop showing loading states and reloading.
  const loadedOnceRef = useRef(false)
  const retryTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const inputRef = useRef<HTMLTextAreaElement | null>(null)
  // Chat header state (design doc 2026-11-28 §6): the directory's state and
  // the `.rules.md` indicator, read through the FS gateway for the viewed
  // chat; plus the disk-axis counter (service bytes) from the watchdog.
  // Refreshed on conversation change and whenever a pass starts or ends
  // (tooling writes land mid-turn).
  const [dirState, setDirState] = useState<'missing' | 'empty' | 'files' | null>(null)
  const [fileCount, setFileCount] = useState(0)
  const [hasRules, setHasRules] = useState(false)
  const [diskUsage, setDiskUsage] = useState(0)
  useEffect(() => {
    const convId = activeConversation?.id
    if (!convId) {
      setDirState(null)
      setHasRules(false)
      setDiskUsage(0)
      return
    }
    let cancelled = false
    void (async () => {
      const [list, rules, usage] = await Promise.all([
        window.api?.fsListRecursive(convId),
        window.api?.fsRead(`${convId}/.rules.md`),
        window.api?.fsServiceUsage?.(convId)
      ])
      if (cancelled) return
      if (list && !list.success) {
        setDirState('missing')
        setFileCount(0)
      } else {
        const count = list?.files?.length ?? 0
        setDirState(count === 0 ? 'empty' : 'files')
        setFileCount(count)
      }
      setHasRules(rules?.success === true)
      setDiskUsage(typeof usage?.bytes === 'number' ? usage.bytes : 0)
    })()
    return () => {
      cancelled = true
    }
  }, [activeConversation?.id, activePasses])

  // The disk watchdog classifies orphan directories against the set of
  // conversation ids the renderer knows (the DB is renderer-side; this push
  // is the allowed renderer→main direction). Announced at mount and on
  // every conversation change.
  useEffect(() => {
    const announce = (): void => {
      void offlineManager
        .getAllConversations()
        .then((all) => window.api?.toolingAnnounceChats?.(all.map((c) => c.id)))
        .catch(() => {
          // the watchdog works without the set (no orphan classification)
        })
    }
    announce()
  }, [activeConversation?.id])
  const messagesRef = useRef<HTMLDivElement | null>(null)
  // Stick-to-bottom: new content auto-scrolls only while the user is at the
  // bottom; someone scrolled up into history is never yanked down.
  const stickToBottomRef = useRef(true)
  // Last message id seen by the auto-scroll effect: the user-role override
  // applies only to a genuine append, not to a queue transition re-firing
  // the effect over a pre-existing pending last message.
  const prevLastMessageIdRef = useRef<string | null>(null)
  // The queue reads the stored record on every pass; this mirror only answers
  // "is the queue's conversation still the one on screen".
  const conversationRef = useRef<Conversation | null>(null)
  // Flush calls that arrived while this chat's pass was running: the draining
  // pass hands the queue to each recorded id in turn.
  const pendingConvIdsRef = useRef<Set<string>>(new Set())
  // A repeated submit during the append window would queue the same text
  // twice: the input is cleared only after the record write lands.
  const sendingRef = useRef(false)
  // Serializes read-modify-write cycles on the stored record: the send path
  // (append) and the queue (apply reply) both merge onto a fresh read, and
  // this chain keeps the two merges from overwriting each other.
  const recordChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const withRecordLock = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const run = recordChainRef.current.then(fn)
    recordChainRef.current = run.catch(() => {})
    return run
  }, [])

  // Initialize active conversation from props. The sidebar's "New Chat"
  // sentinel ('new') means "no conversation yet": the first send mints a
  // real id, so fresh chats never share one record.
  useEffect(() => {
    if (currentConversation) {
      setActiveConversation(currentConversation.id === 'new' ? null : currentConversation)
      setSendError(null)
    }
  }, [currentConversation])

  useEffect(() => {
    conversationRef.current = activeConversation
  }, [activeConversation])

  // Crash sweep (design doc 2026-11-29 §6.2): close the turns that were in
  // flight when the previous run died. 'syncing' messages were dispatched —
  // their requests consumed quota, no reply was persisted — so the sweep
  // marks them delivered (never re-sends them automatically) and appends one
  // interruption marker; queued ('pending') messages stay queued. Runs once
  // at mount: this view is keep-mounted, so mount is exactly app startup.
  useEffect(() => {
    void (async () => {
      try {
        const all = await offlineManager.getAllConversations()
        for (const conv of all) {
          if (!conv.messages.some((m) => m.syncStatus === 'syncing')) continue
          const settled = settleInterruptedTurn(conv, Date.now())
          if (!settled) continue
          await offlineManager.saveConversation(settled)
          if (conversationRef.current?.id === conv.id) setActiveConversation(settled)
        }
      } catch (error) {
        console.error('Failed to settle interrupted turns:', error)
      }
    })()
  }, [])

  // ✨ Ask AI: a pure composer prefill (design doc 2026-11-28 §6). The user
  // reviews the text and sends it like any message — no auto-send, no
  // markers. Consumed exactly once — the callback clears the App-level
  // state up front, so a re-render cannot prefill twice.
  useEffect(() => {
    if (!askAiPrefill) return
    onAskAiPrefillConsumed()
    setInputValue(askAiPrefill.text)
    inputRef.current?.focus()
  }, [askAiPrefill])

  // The resource-control budgets behind the header counters (design doc
  // 2026-11-29 §9): fetched once, refreshed on every settings change. The
  // per-message cap keeps its ref for the send path (the F07 closure from
  // T1-1).
  const [budgetValues, setBudgetValues] = useState<Record<string, number | boolean> | null>(null)
  const [contextInfo, setContextInfo] = useState({ toolSchemasChars: 0, charsPerToken: 4 })
  const messageMaxCharsRef = useRef(32 * 1024)
  useEffect(() => {
    const load = (): void => {
      void window.api
        ?.getBudgets?.()
        .then((budgets) => {
          const values = budgets?.values
          if (!values) return
          setBudgetValues(values)
          const cap = values.messageMaxChars
          if (typeof cap === 'number' && Number.isFinite(cap)) messageMaxCharsRef.current = cap
        })
        .catch(() => {
          // keep the default cap
        })
      void window.api
        ?.contextMeterInfo?.()
        .then((info) => {
          if (info?.success) {
            setContextInfo({
              toolSchemasChars: info.toolSchemasChars ?? 0,
              charsPerToken: info.charsPerToken ?? 4
            })
          }
        })
        .catch(() => {
          // keep the defaults
        })
    }
    load()
    const unsubscribe = window.api?.onSettingsChanged?.(() => load())
    return () => unsubscribe?.()
  }, [])

  // The armed run.json skill rides every request as a system message
  // (request-only, never persisted); the ref keeps the serial queue's
  // closure fresh.
  const runSkillArmedRef = useRef(runSkillArmed)
  useEffect(() => {
    runSkillArmedRef.current = runSkillArmed
  }, [runSkillArmed])

  // Reload the webview after an in-app auth popup returns to the app origin,
  // so the logged-in UI replaces the login screen.
  useEffect(() => {
    const unsubscribe = window.api?.onAuthPopupFinished?.(() => {
      webviewRef.current?.reload()
    })
    return () => unsubscribe?.()
  }, [])

  // Shared online transition: a brief 'checking', then online. A loaded SPA
  // self-heals reconnects — repeat transitions are instant, nothing spins.
  // A FAILED load (first or later) is wedged — the auto-retry only runs
  // while navigator.onLine — so the transition re-drives it here, the
  // single reload path for the online case.
  const goOnlineTimeoutRef = useRef<NodeJS.Timeout | null>(null)
  const goOnline = useCallback((): void => {
    setConnectionStatus('checking')
    const decision = decideOnlineTransition({
      hasWebview: webviewRef.current !== null,
      loadedOnce: loadedOnceRef.current,
      loadError,
      retryPending: retryTimeoutRef.current !== null
    })
    if (decision.reload) {
      setLoadError(null)
      setRetryCount(0)
    }
    if (decision.isLoading !== null) setIsLoading(decision.isLoading)
    if (decision.reload) webviewRef.current?.reload()
    if (goOnlineTimeoutRef.current) clearTimeout(goOnlineTimeoutRef.current)
    goOnlineTimeoutRef.current = setTimeout(() => {
      goOnlineTimeoutRef.current = null
      setConnectionStatus('online')
      setLoadError(null)
      setRetryCount(0)
    }, 1000)
  }, [loadError])

  // Network status monitoring
  useEffect(() => {
    const handleOffline = (): void => {
      // A real flap cancels the pending transition, or a stale 'online'
      // would land after the network is already gone.
      if (goOnlineTimeoutRef.current) {
        clearTimeout(goOnlineTimeoutRef.current)
        goOnlineTimeoutRef.current = null
      }
      setConnectionStatus('offline')
      setIsLoading(false)
    }

    window.addEventListener('online', goOnline)
    window.addEventListener('offline', handleOffline)

    const checkInterval = setInterval(() => {
      if (navigator.onLine && connectionStatus === 'offline') {
        goOnline()
      }
    }, 5000)

    return () => {
      window.removeEventListener('online', goOnline)
      window.removeEventListener('offline', handleOffline)
      clearInterval(checkInterval)
      if (retryTimeoutRef.current) {
        clearTimeout(retryTimeoutRef.current)
      }
    }
  }, [connectionStatus, goOnline])

  const showOfflineView = isOffline || connectionStatus === 'offline'

  // First transition out of the offline view mounts the (lazy) webview;
  // afterwards it stays mounted and only CSS-hidden. Gated on settingsReady:
  // before the forced-offline flag arrives, showOfflineView is unreliable.
  useEffect(() => {
    if (settingsReady && !showOfflineView) setWebviewMounted(true)
  }, [settingsReady, showOfflineView])

  // Route stream events to their chat: content deltas accumulate into the
  // per-chat provisional bubble; done/error settle the queue's parked
  // promise. Events for a stale requestId (an already-settled stream's tail)
  // find no record and are dropped.
  useEffect(() => {
    const unsubscribe = window.api?.onKimiApiStreamEvent?.((event) => {
      const convId = requestConvRef.current.get(event.requestId)
      const record = convId !== undefined ? streamsRef.current.get(convId) : undefined
      if (!record) return
      if (event.type === 'delta') {
        record.text += event.content
        setStreamVersion((v) => v + 1)
        return
      }
      if (event.type === 'progress') {
        // Live tool-call count of this turn (RC §9 minimal turn-weight
        // indication): replaces the header chip while the turn runs.
        record.toolCalls = event.toolCalls
        setStreamVersion((v) => v + 1)
        return
      }
      const waiter = streamWaitersRef.current.get(event.requestId)
      streamWaitersRef.current.delete(event.requestId)
      if (event.type === 'done') {
        waiter?.resolve({
          aborted: event.aborted,
          dispatched: event.dispatched ?? true,
          text: record.text,
          steerConsumed: event.steerConsumed ?? 0
        })
      } else if (event.type === 'paused') {
        // Iteration-budget pause (design doc §6): NOT a failure — the turn
        // settles with its partial reply and a continuation offer.
        waiter?.resolve({
          aborted: false,
          dispatched: true,
          paused: true,
          iterations: event.iterations,
          text: record.text,
          steerConsumed: event.steerConsumed ?? 0
        })
      } else {
        waiter?.reject(new Error(event.message))
      }
    })
    return unsubscribe
  }, [])

  // Serial send queue. Each pass reads the stored record fresh, sends the
  // full history (each message exactly once) and, on success, marks exactly
  // the sent messages 'synced' and appends the reply — re-read before
  // writing, so a message queued while the request was in flight is neither
  // lost nor re-sent. The reply streams: deltas grow a provisional bubble,
  // and only the completed text persists (one write, same as before).
  // Failures leave messages 'pending': the next send or the network coming
  // back retries them.
  // Push the messages queued during this chat's running turn as ONE steering
  // block (design doc 2026-11-29 §6.2). Ordering matters on both sides of the
  // wire: nothing is marked before the invoke succeeds (a crash in that
  // window must leave the messages queued, not looking dispatched), and the
  // mark happens under the record lock with a liveness re-check — the pass
  // clears its stream state in one synchronous stretch, so a record that is
  // still there inside the lock means the turn has not settled and the
  // block WILL be accounted by the outcome's steerConsumed count. One push
  // per chat at a time: a second send during an in-flight push stays queued
  // and rides the pass loop as the next turn (or the next push).
  const steerPushInflightRef = useRef<Set<string>>(new Set())
  const pushSteering = useCallback(
    async (conversationId: string): Promise<void> => {
      const record = streamsRef.current.get(conversationId)
      if (!record || !record.started) {
        // The pass is still preparing its stream (or just settled it): the
        // messages flush after it as the next turn.
        pendingConvIdsRef.current.add(conversationId)
        return
      }
      if (steerPushInflightRef.current.has(conversationId)) return
      steerPushInflightRef.current.add(conversationId)
      try {
        const collected = await withRecordLock(async () => {
          const fresh = await offlineManager.getConversation(conversationId)
          if (!fresh) return null
          const steerable = pendingUserMessages(fresh)
          if (steerable.length === 0) return null
          const content = mergeSteerContents(steerable.map((m) => m.content))
          if (content.length === 0) return null
          return { content, ids: steerable.map((m) => m.id) }
        })
        if (!collected) return

        let result: { success: boolean; error?: string } | undefined
        try {
          result = await window.api?.kimiApiStreamSteer?.(record.requestId, collected.content)
        } catch {
          result = undefined
        }
        if (!result?.success) {
          // Refused (over the cap) or the stream settled before the invoke
          // landed: the messages were never marked — they ride the next
          // turn. If the pass already ended (the invoke outlived the turn),
          // hand the queue back to this chat so they resend promptly; while
          // the pass still runs its own loop picks them up as the next turn,
          // and a retrigger here would only bounce off the processing guard
          // into re-pushing the same block — an over-cap refusal would be
          // refused again for the rest of the turn.
          if (!processingRef.current.has(conversationId)) {
            void processQueue(conversationId)
          }
          return
        }

        await withRecordLock(async () => {
          // Liveness, re-checked under the lock: the pass settles the turn
          // and clears its stream state in one synchronous stretch, so a
          // vanished record here means the outcome already settled without
          // this block — leave the messages queued for the next turn.
          if (streamsRef.current.get(conversationId)?.requestId !== record.requestId) return
          const fresh = await offlineManager.getConversation(conversationId)
          if (!fresh) return
          await offlineManager.saveConversation(markSyncing(fresh, collected.ids))
          const blocks = steeredBlocksRef.current.get(conversationId) ?? []
          blocks.push(collected.ids)
          steeredBlocksRef.current.set(conversationId, blocks)
        })
      } finally {
        steerPushInflightRef.current.delete(conversationId)
      }
    },
    [withRecordLock]
  )

  // Per-chat send queue (design doc 2026-11-29 §6.2: chats never block each
  // other). Each pass reads the stored record fresh, sends the full history
  // (each message exactly once) and settles the turn in one write: the
  // dispatched messages and the consumed steering blocks become 'synced',
  // unconsumed steering goes back to 'queued' and is sent as the next turn —
  // for a tool-less turn the nearest boundary IS the turn's end. The reply
  // streams: deltas grow a provisional bubble, and only the completed text
  // persists. Failures re-queue everything that was dispatched.
  const processQueue = useCallback(
    async (conversationId: string, opts?: { resume?: boolean }): Promise<void> => {
      if (processingRef.current.has(conversationId)) {
        // This chat's turn is already running: a new message steers it.
        void pushSteering(conversationId)
        return
      }
      processingRef.current.add(conversationId)
      setActivePasses(new Set(processingRef.current))
      // A resume consumes main's parked wire state on the first iteration;
      // later iterations of the same pass are ordinary fresh turns.
      let resumeNext = opts?.resume === true
      // The continuation offer dies on every TERMINAL turn path except the
      // pause itself: a converged, failed, stopped or undeliverable turn
      // leaves nothing to continue. The paused settle is the one path that
      // must NOT clear first — it re-sets the offer with accumulation, and
      // a clear queued before that set would empty the accumulation's prev.
      const clearPausedOffer = (convId: string): void => {
        setPausedTurns((prev) => {
          if (!prev.has(convId)) return prev
          const next = new Map(prev)
          next.delete(convId)
          return next
        })
      }
      let failed = false
      try {
        for (;;) {
          const current = await offlineManager.getConversation(conversationId)
          if (!current) break
          const pending = pendingUserMessages(current)
          // A resume runs without new user messages: main substitutes the
          // parked wire state for the (empty) history.
          if (pending.length === 0 && !resumeNext) break
          // Queued messages outrank a resume: they are the user's newer
          // intent, so the iteration flushes them as an ordinary fresh turn
          // (main drops the parked state at its start; the clear below
          // removes the offer). A resume never carries user messages.
          if (resumeNext && pending.length > 0) {
            resumeNext = false
          }
          // This iteration starts a FRESH turn: main drops any parked
          // continuation at its start, so the offer (and its accumulated
          // round count) dies here too — including a mid-pass fork (raced
          // steering after a pause, or the resume→fresh flip above).
          if (!resumeNext) {
            clearPausedOffer(conversationId)
          }

          const status = await window.api?.oauthStatus?.()
          const model = status?.selectedModel || status?.models?.[0]?.id
          if (!model) {
            setSendError({
              convId: conversationId,
              message: 'No model available. Please log in again.',
              retryHint: true
            })
            failed = true
            break
          }

          // Capability is derived (design doc 2026-11-28 §2): every offline
          // chat carries the six tools over its own directory — no markers,
          // no arming. The persistent layer (plus the optional armed run.json
          // skill) rides as system messages; main appends `.rules.md` fresh
          // from disk per request. The history goes through the two-regime
          // assembly (§4.3): full history before the first summary, summary
          // + everything after it (uncapped) once one exists. A resume sends
          // NO history: main substitutes the parked wire state (§6 pause).
          const assemblyMessages = resumeNext
            ? []
            : buildAssembly(current.messages, runSkillArmedRef.current)
          const requestId = `chat-stream-${Date.now()}-${++streamCounterRef.current}`
          const record = { requestId, text: '', started: false, toolCalls: 0 }
          streamsRef.current.set(conversationId, record)
          requestConvRef.current.set(requestId, conversationId)
          // Park before starting: the done/error event settles this promise.
          const outcomePromise = new Promise<{
            aborted: boolean
            dispatched: boolean
            text: string
            steerConsumed: number
            paused?: boolean
            iterations?: number
          }>((resolve, reject) => {
            streamWaitersRef.current.set(requestId, { resolve, reject })
          })
          // 3.9.4: a missing chat dir is accepted (the tools bootstrap it on
          // the first write), so there is no degrade-to-plain retry here —
          // a start failure surfaces as the request error. The buffers push
          // makes the tools read the live editor drafts of this chat, not
          // the stale disk — a fresh snapshot per pass.
          let startResult: { success: boolean; error?: string; code?: string } | undefined
          try {
            startResult = await window.api?.kimiApiStreamStart?.({
              requestId,
              body: {
                model,
                messages: assemblyMessages
              },
              tooling: {
                chatId: conversationId,
                buffers: collectToolingBuffers(conversationId)
              },
              ...(resumeNext ? { resume: true } : {})
            })
          } catch (error) {
            // A start that throws must not orphan the parked waiter.
            streamWaitersRef.current.delete(requestId)
            requestConvRef.current.delete(requestId)
            streamsRef.current.delete(conversationId)
            throw error
          }
          if (!startResult?.success) {
            streamWaitersRef.current.delete(requestId)
            requestConvRef.current.delete(requestId)
            streamsRef.current.delete(conversationId)
            // Main no longer holds the parked turn (an app restart or a
            // raced fresh start consumed it): the offer must not survive
            // its own refusal — a later Continue would fail the same way.
            if (startResult?.code === 'no_paused_turn') {
              clearPausedOffer(conversationId)
            }
            // The 100%-gate refusal (classified by the code, never the
            // text) lists generic remedies; when a collapsed region exists
            // the in-app one is compaction — name it (main stays ignorant
            // of compaction semantics, so the enrichment lives here).
            const compactRemedy =
              startResult?.code === 'context_exceeded' &&
              hasCompactiblePrefix(
                current.messages,
                Number(budgetValues?.transcriptWirePairsKeepTurns ?? 10)
              )
                ? ' Or compact the earlier turns — the button by the context counter.'
                : ''
            setSendError({
              convId: conversationId,
              message: (startResult?.error || 'Failed to start the request') + compactRemedy
            })
            failed = true
            break
          }
          record.started = true
          setStreamVersion((v) => v + 1)
          // The resume flag rode the start payload; a later iteration of
          // this pass (queued messages flushing) is an ordinary fresh turn.
          resumeNext = false

          const sentIds = pending.map((m) => m.id)
          // The messages are on the wire path now: persist 'syncing' so a
          // crash mid-turn is distinguishable from merely queued (the
          // startup sweep closes such turns, §6.2). A resume sent no new
          // messages — nothing to mark.
          if (sentIds.length > 0) {
            await withRecordLock(async () => {
              const fresh = await offlineManager.getConversation(conversationId)
              if (!fresh) return
              await offlineManager.saveConversation(markSyncing(fresh, sentIds))
            })
          }

          // End-of-turn ref cleanup, run INSIDE every settle/revert lock fn
          // (never in the synchronous stretch after it): pushSteering's
          // liveness re-check pairs with these deletions through the lock
          // chain's FIFO order — a steering push whose mark lands after the
          // settle lock has already observed a dead record and stays queued,
          // so no block can be registered after the turn accounted its
          // blocks. Idempotent: the finally below re-clears as a safety net.
          const clearTurnRefs = (): void => {
            streamsRef.current.delete(conversationId)
            steeredBlocksRef.current.delete(conversationId)
            requestConvRef.current.delete(requestId)
          }

          let outcome: {
            aborted: boolean
            dispatched: boolean
            text: string
            steerConsumed: number
            paused?: boolean
            iterations?: number
          }
          try {
            outcome = await outcomePromise
          } catch (error) {
            // The request failed: nothing was delivered — sent messages and
            // pushed steering blocks return to 'pending' (the next send
            // retries them), same as a failed pass always did.
            await withRecordLock(async () => {
              const fresh = await offlineManager.getConversation(conversationId)
              if (fresh) {
                const blocks = steeredBlocksRef.current.get(conversationId) ?? []
                await offlineManager.saveConversation(
                  revertToPending(fresh, [...sentIds, ...blocks.flat()])
                )
              }
              clearTurnRefs()
            })
            clearPausedOffer(conversationId)
            throw error
          }

          // Iteration-budget pause (design doc §6): the turn's work is
          // delivered — sent messages and consumed steering settle as
          // synced, the partial reply persists (the stopped turn's policy:
          // real model output is kept), and the continuation offer parks.
          // Unconsumed steering (a push that raced the cap) re-queues and
          // rides the loop's next iteration as a fresh turn — that forks
          // the history and drops the parked state, which is coherent: the
          // racing correction IS the user's newer intent.
          if (outcome.paused) {
            const next = await withRecordLock(async () => {
              const blocks = steeredBlocksRef.current.get(conversationId) ?? []
              const consumedIds = blocks.slice(0, outcome.steerConsumed).flat()
              const unconsumedIds = blocks.slice(outcome.steerConsumed).flat()
              const fresh = await offlineManager.getConversation(conversationId)
              if (!fresh) return null
              const updated = settleTurnOutcome(fresh, {
                sentIds,
                consumedSteerIds: consumedIds,
                unconsumedSteerIds: unconsumedIds,
                reply:
                  outcome.text.length > 0
                    ? { id: (Date.now() + 1).toString(), content: outcome.text, now: Date.now() }
                    : null,
                now: Date.now()
              })
              await offlineManager.saveConversation(updated)
              clearTurnRefs()
              return updated
            })
            if (next) {
              setPausedTurns((prev) => {
                const prior = prev.get(conversationId)
                const nextMap = new Map(prev)
                nextMap.set(conversationId, {
                  rounds: (prior?.rounds ?? 0) + (outcome.iterations ?? 0),
                  hasReply: (prior?.hasReply ?? false) || outcome.text.length > 0
                })
                return nextMap
              })
              if (conversationRef.current?.id === conversationId) {
                setActiveConversation(next)
              }
            }
            setStreamVersion((v) => v + 1)
            // No break: the loop re-reads the record — normally no pending
            // remain and the pass ends; raced steering flushes as a fresh
            // turn (see above).
            continue
          }

          // Stopped before the request went out (main was still preparing
          // it): nothing was delivered — everything goes back to 'pending',
          // and there is no reply to persist.
          if (outcome.aborted && !outcome.dispatched) {
            await withRecordLock(async () => {
              const fresh = await offlineManager.getConversation(conversationId)
              if (fresh) {
                const blocks = steeredBlocksRef.current.get(conversationId) ?? []
                await offlineManager.saveConversation(
                  revertToPending(fresh, [...sentIds, ...blocks.flat()])
                )
              }
              clearTurnRefs()
            })
            clearPausedOffer(conversationId)
            break
          }

          // An empty completed reply is not a reply: the sent messages
          // re-queue (the failure notice says they retry); steering blocks
          // the turn consumed stay delivered — the model did see them.
          if (!outcome.aborted && outcome.text.length === 0) {
            await withRecordLock(async () => {
              const blocks = steeredBlocksRef.current.get(conversationId) ?? []
              const consumedIds = blocks.slice(0, outcome.steerConsumed).flat()
              const unconsumedIds = blocks.slice(outcome.steerConsumed).flat()
              const fresh = await offlineManager.getConversation(conversationId)
              if (fresh) {
                await offlineManager.saveConversation(
                  settleTurnOutcome(fresh, {
                    sentIds: [],
                    consumedSteerIds: consumedIds,
                    unconsumedSteerIds: [...sentIds, ...unconsumedIds],
                    reply: null,
                    now: Date.now()
                  })
                )
              }
              clearTurnRefs()
            })
            clearPausedOffer(conversationId)
            setSendError({
              convId: conversationId,
              message: 'Unexpected API response',
              retryHint: true
            })
            failed = true
            break
          }

          const next = await withRecordLock(async () => {
            // The steering blocks are read HERE, inside the lock — the same
            // FIFO order that governs pushSteering's registration, so the
            // accounting cannot miss (or double-count) a registered block.
            const blocks = steeredBlocksRef.current.get(conversationId) ?? []
            const consumedIds = blocks.slice(0, outcome.steerConsumed).flat()
            const unconsumedIds = blocks.slice(outcome.steerConsumed).flat()
            const fresh = await offlineManager.getConversation(conversationId)
            if (!fresh) return null
            // A user-stopped stream keeps whatever text had arrived (real
            // model output); stopped before the first delta, there is no
            // reply to append — the sent messages are still delivered.
            const updated = settleTurnOutcome(fresh, {
              sentIds,
              consumedSteerIds: consumedIds,
              unconsumedSteerIds: unconsumedIds,
              reply:
                outcome.aborted && outcome.text.length === 0
                  ? null
                  : {
                      id: (Date.now() + 1).toString(),
                      content: outcome.text,
                      now: Date.now()
                    },
              now: Date.now()
            })
            await offlineManager.saveConversation(updated)
            clearTurnRefs()
            return updated
          })
          if (!next) break
          // A converged turn leaves nothing to continue: a resume that ran
          // to completion must not re-offer the finished turn.
          clearPausedOffer(conversationId)
          setSendError((prev) => (prev && prev.convId === conversationId ? null : prev))
          if (conversationRef.current?.id === conversationId) {
            setActiveConversation(next)
          }
          // The provisional bubble swaps to the persisted reply with no
          // typing-indicator flash in between (same microtask → React
          // batches); the stream records were cleared inside the settle.
          setStreamVersion((v) => v + 1)
        }
      } catch (error) {
        setSendError({
          convId: conversationId,
          message: (error as Error).message,
          retryHint: true
        })
        failed = true
      } finally {
        processingRef.current.delete(conversationId)
        setActivePasses(new Set(processingRef.current))
        // Safety net for the error/break paths: this chat's settled stream
        // never leaks into its next pass (the normal path clears these at
        // the turn's end).
        streamsRef.current.delete(conversationId)
        steeredBlocksRef.current.delete(conversationId)
        for (const [requestId, convId] of requestConvRef.current) {
          if (convId === conversationId) requestConvRef.current.delete(requestId)
        }
        setStreamVersion((v) => v + 1)
        // Flushes that arrived while this pass ran wait in the set; hand the
        // queue to the next one — its own finally continues the chain. A
        // failed pass deletes only its own id: a persistent failure must not
        // retry-storm, but other conversations' flushes still run.
        if (failed) {
          pendingConvIdsRef.current.delete(conversationId)
        }
        const nextId = pendingConvIdsRef.current.values().next().value
        if (nextId !== undefined) {
          pendingConvIdsRef.current.delete(nextId)
          void processQueue(nextId)
        }
      }
    },
    [budgetValues, pushSteering, withRecordLock]
  )

  // Flush queued messages when the network (or the viewed conversation)
  // makes delivery possible again.
  useEffect(() => {
    if (
      connectionStatus === 'online' &&
      activeConversation &&
      pendingUserMessages(activeConversation).length > 0
    ) {
      void processQueue(activeConversation.id)
    }
  }, [connectionStatus, activeConversation, processQueue])

  // The send button turns into stop while THIS chat's reply generates (a
  // reply in another chat never offers to abort); the partial text already
  // streamed is kept (see the queue's abort handling).
  const handleStopGenerating = (): void => {
    const convId = activeConversation?.id
    if (!convId) return
    const record = streamsRef.current.get(convId)
    if (!record) return
    // Best-effort: the stream settles via its own events even if the
    // invoke itself fails, so a rejection here is safe to swallow.
    void window.api?.kimiApiStreamAbort?.(record.requestId)?.catch(() => {})
  }

  // Handle webview load events, keyed on the element itself: whenever a
  // webview (re)mounts — offline boot transition, error-UI reload, surface
  // switch — the listeners attach to the live element; without this,
  // did-finish-load never clears the spinner on the fresh element.
  useEffect(() => {
    const webview = webviewEl
    if (!webview) return

    const handleDidFinishLoad = (): void => {
      loadedOnceRef.current = true
      // A pending auto-retry must not reload the now-healthy page later.
      if (retryTimeoutRef.current) {
        clearTimeout(retryTimeoutRef.current)
        retryTimeoutRef.current = null
      }
      setIsLoading(false)
      setLoadError(null)
      setRetryCount(0)
    }

    const handleDidFailLoad = (event: WebviewDidFailLoadEvent): void => {
      if (event.errorCode !== -3) {
        console.error('Webview failed to load:', event.errorDescription)
        setLoadError(event.errorDescription)
        setIsLoading(false)

        if (retryCount < 3 && navigator.onLine) {
          retryTimeoutRef.current = setTimeout(
            () => {
              setRetryCount((prev) => prev + 1)
              setIsLoading(true)
              webview.reload()
            },
            3000 * (retryCount + 1)
          )
        }
      }
    }

    const handleConsoleMessage = (event: WebviewConsoleMessageEvent): void => {
      if (event.level === 3) {
        console.error('Webview console error:', event.message)
      }
    }

    webview.addEventListener('did-finish-load', handleDidFinishLoad)
    webview.addEventListener('did-fail-load', handleDidFailLoad as EventListener)
    webview.addEventListener('console-message', handleConsoleMessage as EventListener)

    return () => {
      webview.removeEventListener('did-finish-load', handleDidFinishLoad)
      webview.removeEventListener('did-fail-load', handleDidFailLoad as EventListener)
      webview.removeEventListener('console-message', handleConsoleMessage as EventListener)
    }
  }, [webviewEl, retryCount])

  // Handle navigation from main process
  useEffect(() => {
    const handleNavigate = (path: string): void => {
      const webview = webviewRef.current
      if (webview && path !== 'settings') {
        const url = path.startsWith('http') ? path : `https://www.kimi.ai${path}`
        webview.src = url
      }
    }

    const unsubscribe = window.api?.onNavigateTo?.(handleNavigate)
    return () => unsubscribe?.()
  }, [])

  // Auto-grow the multiline input up to a few lines.
  useEffect(() => {
    const el = inputRef.current
    if (!el) return
    el.style.height = 'auto'
    el.style.height = `${Math.min(el.scrollHeight, 120)}px`
  }, [inputValue])

  // "Try Reconnecting" (offline view) / "Reload Page" (error surface).
  // Online, goOnline re-drives a failed load itself — the single reload
  // path, so a click cannot double-reload. Offline, an explicit reload is
  // the only honest feedback a click can give (it will fail and re-show
  // the error surface).
  const handleRetry = useCallback(() => {
    if (retryTimeoutRef.current) {
      clearTimeout(retryTimeoutRef.current)
      retryTimeoutRef.current = null
    }
    setRetryCount(0)
    if (navigator.onLine) {
      goOnline()
      return
    }
    setLoadError(null)
    if (webviewRef.current) {
      setIsLoading(true)
      webviewRef.current.reload()
    }
  }, [goOnline])

  // Queue the message as 'pending' and let the serial queue deliver it. The
  // input is never blocked: typing and queueing work while a reply is
  // pending.
  const handleSendMessage = async (): Promise<void> => {
    if (sendingRef.current) return
    const text = inputValue.trim()
    if (!text) return

    if (text.length > messageMaxCharsRef.current) {
      setSendError({
        convId: activeConversation?.id ?? null,
        message: `Message is too long (${text.length.toLocaleString('en-US')} chars, cap ${messageMaxCharsRef.current.toLocaleString('en-US')}) — split it into smaller messages.`
      })
      return
    }

    if (!hasSession) {
      onAuthRequired()
      return
    }

    sendingRef.current = true
    try {
      const now = Date.now()
      const next = await withRecordLock(async () => {
        const stored = activeConversation
          ? await offlineManager.getConversation(activeConversation.id)
          : null
        const base: Conversation = stored ?? {
          id: now.toString(),
          title: '',
          messages: [],
          createdAt: now,
          updatedAt: now,
          isOffline: true
        }
        const updated = appendUserMessage(base, { id: now.toString(), content: text, now })
        await offlineManager.saveConversation(updated)
        return updated
      })

      setActiveConversation(next)
      setInputValue('')
      setSendError(null)
      void processQueue(next.id)
    } catch {
      // The append never landed: keep the typed text and say so.
      setSendError({
        convId: activeConversation?.id ?? null,
        message: 'Could not save the message locally'
      })
    } finally {
      sendingRef.current = false
    }
  }

  // Start new conversation
  const handleNewConversation = (): void => {
    setActiveConversation(null)
    setInputValue('')
    setSendError(null)
  }

  // The header's rules control (design doc 2026-11-28 §6): a missing
  // `.rules.md` gets a starter file first — the chat directory is created
  // by this first write, by design — then the editor opens it. The
  // existence check is a FRESH read at click time: the cached `hasRules`
  // state only refreshes on conversation/pass changes, and the user may
  // have created and edited the file in the editor since — writing the
  // starter over their text would destroy work.
  const handleOpenRules = (conversation: Conversation): void => {
    void (async () => {
      const existing = await window.api?.fsRead(`${conversation.id}/.rules.md`)
      if (existing?.success) {
        setHasRules(true)
        onOpenRules(conversation)
        return
      }
      const result = await window.api?.fsWrite(
        `${conversation.id}/.rules.md`,
        '# Chat rules\n\n<!-- What the AI should always know about this project. -->\n'
      )
      if (result && !result.success) {
        setSendError({
          convId: conversation.id,
          message: `Could not create the rules file: ${result.error}`
        })
        return
      }
      setHasRules(true)
      onOpenRules(conversation)
    })()
  }

  // Copy the raw markdown source of an assistant answer through the
  // clipboard bridge; the ✓/✗ swap is the action's feedback (a silent
  // no-op would violate the feedback rule). Both settle paths re-arm the
  // reset, so a stale timer from an earlier copy cannot wipe a fresh ✗.
  const finishCopy = (id: string, ok: boolean): void => {
    setCopyState({ id, ok })
    if (copyResetRef.current) clearTimeout(copyResetRef.current)
    copyResetRef.current = setTimeout(() => setCopyState(null), 1500)
  }

  const handleCopyMessage = (msg: { id: string; content: string }): void => {
    void window.api
      ?.clipboardWrite('text', msg.content)
      .then((result) => finishCopy(msg.id, !!result?.success))
      .catch(() => finishCopy(msg.id, false))
  }

  useEffect(() => {
    return () => {
      if (copyResetRef.current) clearTimeout(copyResetRef.current)
    }
  }, [])

  const allMessages = activeConversation?.messages ?? []
  // Queue activity is keyed by conversation: a reply generating for another
  // chat must not show a typing indicator or an error under this one's
  // messages.
  const queueBusyHere = activeConversation ? activePasses.has(activeConversation.id) : false
  // The provisional bubble mirrors the viewed chat's live stream (if any);
  // streamVersion is read here so every stream event re-renders this.
  const viewedStream = activeConversation
    ? streamsRef.current.get(activeConversation.id)
    : undefined
  const streamingText = viewedStream?.text ?? ''
  // The stop affordance is per-conversation like the bubble: viewing chat B
  // while chat A's reply streams must not offer to abort A's stream.
  const streamLiveHere = queueBusyHere && viewedStream?.started === true
  const visibleSendError =
    sendError && (sendError.convId === null || sendError.convId === activeConversation?.id)
      ? sendError
      : null
  // The continuation offer of THIS chat's paused turn (§6): hidden while
  // any pass runs for it (a resume in flight re-parks or clears it).
  const visiblePausedTurn =
    activeConversation && !queueBusyHere ? pausedTurns.get(activeConversation.id) : undefined

  const viewedConvId = activeConversation?.id ?? null
  const lastMessageId = allMessages[allMessages.length - 1]?.id ?? null
  const lastMessageRole = allMessages[allMessages.length - 1]?.role ?? null

  // --- The three axis counters (RC §9): different forms, one band logic ---
  // The persisted-record parts are memoized on the stored array's identity
  // (a full char/byte walk per render would jank during streaming); the
  // live stream's provisional text is added on top at render time.
  //
  // The request assembly (design doc 2026-11-29 §4.3): built by the shared
  // pure builder — full history before the first summary (the §4.1 interim),
  // summary + everything after it (uncapped) once one exists. The counters
  // and the send path share this builder, so the displayed «≈%» is the sent
  // assembly's.
  const keepTurns = Number(budgetValues?.transcriptWirePairsKeepTurns ?? 10)
  const buildAssembly = (
    messages: import('../utils/offlineManagerSchema').Message[],
    skillArmed: boolean
  ): Array<{ role: string; content: string }> =>
    buildRequestAssembly(messages, {
      systemLayer: TOOLING_SYSTEM_LAYER,
      runSkill: skillArmed ? RUN_JSON_SKILL : null
    })
  const storedMessages = activeConversation?.messages
  const transcriptBytes = useMemo(
    () => (storedMessages ? JSON.stringify(storedMessages).length : 0),
    [storedMessages]
  )
  const baseContextChars = useMemo(
    () =>
      (storedMessages ? countContextChars(buildAssembly(storedMessages, runSkillArmed)) : 0) +
      contextInfo.toolSchemasChars,
    [storedMessages, runSkillArmed, contextInfo.toolSchemasChars]
  )
  const MIB = 1024 * 1024
  const contextChars = baseContextChars + streamingText.length
  const contextBudgetChars = Number(budgetValues?.contextBudgetChars ?? 960000)
  const contextRatio = contextBudgetChars > 0 ? contextChars / contextBudgetChars : 0
  const contextWarnSoft = Number(budgetValues?.contextWarnSoft ?? 0.8)
  const contextWarnHard = Number(budgetValues?.contextWarnHard ?? 0.95)
  const contextBand =
    contextRatio >= contextWarnHard ? 'over' : contextRatio >= contextWarnSoft ? 'warn' : 'ok'
  const transcriptMaxMB = Number(budgetValues?.transcriptMaxMB ?? 10)
  const transcriptWarnRatio = Number(budgetValues?.transcriptWarnRatio ?? 0.8)
  const transcriptRatio = transcriptBytes / (transcriptMaxMB * MIB)
  const transcriptBand =
    transcriptRatio >= 1 ? 'over' : transcriptRatio >= transcriptWarnRatio ? 'warn' : 'ok'
  const serviceBudgetMB = Number(budgetValues?.serviceBudgetPerChatMB ?? 256)
  const diskWarnRatio = Number(budgetValues?.diskWarnRatio ?? 0.8)
  const diskRatio = diskUsage / (serviceBudgetMB * MIB)
  const diskBand = diskRatio >= 1 ? 'over' : diskRatio >= diskWarnRatio ? 'warn' : 'ok'
  const bandClass = (band: 'ok' | 'warn' | 'over'): string =>
    band === 'over' ? ' over' : band === 'warn' ? ' warn' : ''

  // --- Prefix compaction (design doc 2026-11-29 §4.3; 3.10.3) ---------------
  // Manual button + a suggestion at ≥ contextWarnSoft + auto once per
  // crossing of contextWarnHard (the named contextAutoCompact toggle). The
  // summary replaces the prefix ONLY in the request assembly — the record
  // keeps every turn, and deleting the compact message restores the full
  // prefix (deletion is the undo).
  const canCompactHere = storedMessages ? hasCompactiblePrefix(storedMessages, keepTurns) : false
  const [compactConfirm, setCompactConfirm] = useState(false)
  const compactInflightRef = useRef(false)
  // The visible twin of the ref guard: the summarizer call is one
  // non-streaming request that can run for tens of seconds, and §5 of
  // ui-design.md forbids a silent async action. Keyed by chat id so a
  // chat switch never shows another chat's progress.
  const [compactInflightId, setCompactInflightId] = useState<string | null>(null)
  const autoCompactFiredRef = useRef<Set<string>>(new Set())
  const [suggestionDismissed, setSuggestionDismissed] = useState<Set<string>>(new Set())
  const compactBusyHere = compactInflightId !== null && compactInflightId === activeConversation?.id

  const buildChatManifest = async (convId: string): Promise<string | null> => {
    try {
      const list = await window.api?.fsListRecursive?.(convId)
      if (!list?.success || !Array.isArray(list.files)) return null
      const lines = list.files.slice(0, 50).map((f) => `${f.path} (${String(f.size)} bytes)`)
      return lines.length > 0 ? lines.join('\n') : null
    } catch {
      return null
    }
  }

  const exportTranscript = async (conversation: Conversation): Promise<boolean> => {
    try {
      const markdown = exportTranscriptMarkdown(conversation)
      const picked = await window.api?.showSaveDialog?.({
        defaultPath: `${(conversation.title || 'chat').replace(/[\\/:*?"<>|]/g, '_')}-transcript.md`,
        filters: [{ name: 'Markdown', extensions: ['md'] }]
      })
      if (
        !picked ||
        picked.canceled ||
        typeof picked.filePath !== 'string' ||
        picked.filePath.length === 0
      ) {
        return false
      }
      const result = await window.api?.exportFile?.(picked.filePath, markdown)
      if (!result?.success) {
        setSendError({
          convId: conversation.id,
          message: `Export failed: ${result?.error ?? 'unknown error'}`
        })
        return false
      }
      return true
    } catch (error) {
      setSendError({
        convId: conversation.id,
        message: `Export failed: ${(error as Error).message}`
      })
      return false
    }
  }

  const runCompact = useCallback(
    async (withExport: boolean, auto = false): Promise<boolean> => {
      const convId = activeConversation?.id
      if (!convId) return false
      // The inflight lock is global — one summarizer call at a time across
      // all chats — but the busy indicator is per-chat, so a manual click on
      // another chat is refused here and must say why; the auto path keeps
      // skipping silently.
      if (compactInflightRef.current) {
        if (!auto) {
          setSendError({
            convId,
            message: 'Another chat is being compacted — wait for it to finish.'
          })
        }
        return false
      }
      // A turn in flight mutates the record (settle, steering) and its
      // "current state" is provisional — compacting over it would summarize
      // a moving target. The auto path skips silently and leaves the fired
      // flag unset so the post-settle re-render re-evaluates; the manual
      // path says why.
      if (processingRef.current.has(convId) || streamsRef.current.has(convId)) {
        if (!auto) {
          setSendError({
            convId,
            message: 'Wait for the current turn to finish before compacting.'
          })
        }
        return false
      }
      compactInflightRef.current = true
      setCompactInflightId(convId)
      try {
        const current = await offlineManager.getConversation(convId)
        if (!current) return false
        if (!hasCompactiblePrefix(current.messages, keepTurns)) return false
        const status = await window.api?.oauthStatus?.()
        const model = status?.selectedModel || status?.models?.[0]?.id
        if (!model) {
          setSendError({ convId, message: 'Log in to compact the context.', retryHint: true })
          return false
        }
        const { prefix, tail } = splitForCompaction(current.messages, keepTurns)
        // The optimistic boundary: the summarizer runs on a snapshot, and a
        // message may land mid-call. The insert re-derives the tail from a
        // FRESH record under the lock and refuses if the boundary moved —
        // against a stale window the marker would land one turn earlier and
        // a never-summarized turn would drop from every future assembly.
        // The marker id pins the regime too: deleting the newest summary
        // mid-call (the undo) must refuse the insert, not re-fold the turns
        // the user just restored.
        const boundary = {
          firstId: tail[0]?.id ?? null,
          length: tail.length,
          markerId: current.messages[lastCompactIndex(current.messages)]?.id ?? null
        }
        const manifest = await buildChatManifest(convId)
        const result = await window.api?.contextCompact?.({
          chatId: convId,
          model,
          prefix: prefix.map((m) => ({ role: m.role, content: m.content })),
          ...(manifest !== null ? { manifest } : {})
        })
        if (!result?.success || typeof result.summary !== 'string') {
          setSendError({
            convId,
            message: result?.error ?? 'Compaction failed — the full prefix is kept.',
            retryHint: true
          })
          return false
        }
        if (withExport) {
          const exported = await exportTranscript(current)
          if (!exported) return false // canceled or failed export — the prefix stays intact
        }
        const updated = await withRecordLock(
          async (): Promise<Conversation | 'boundary-moved' | null> => {
            const fresh = await offlineManager.getConversation(convId)
            if (!fresh) return null
            if (!tailBoundaryMatches(fresh.messages, keepTurns, boundary)) return 'boundary-moved'
            const next = insertCompactMessage(
              fresh,
              result.summary as string,
              Date.now(),
              keepTurns
            )
            await offlineManager.saveConversation(next)
            return next
          }
        )
        if (updated === 'boundary-moved') {
          setSendError({
            convId,
            message: 'The conversation changed while summarizing — try again.',
            retryHint: true
          })
          return false
        }
        // Any successful compact counts against the once-per-crossing
        // budget — a manual compact (or the delete-to-undo right after)
        // must not re-arm the auto effect while the ratio stays ≥ hard.
        if (updated !== null) autoCompactFiredRef.current.add(convId)
        if (updated && conversationRef.current?.id === convId) {
          setActiveConversation(updated)
          setStreamVersion((v) => v + 1)
        }
        setCompactConfirm(false)
        setSendError((prev) => (prev && prev.convId === convId ? null : prev))
        return updated !== null
      } finally {
        compactInflightRef.current = false
        setCompactInflightId(null)
      }
    },
    [activeConversation?.id, keepTurns, withRecordLock]
  )

  // The compact marker's × (§4.3: deletion is the undo — requests return to
  // the full prefix). A write control in the rules-chip family: the removal
  // works off a FRESH read under the record lock, never off the rendered
  // surface state, so it stays correct from any view of the chat.
  const handleDeleteCompact = useCallback(
    (messageId: string): void => {
      const convId = activeConversation?.id
      if (!convId) return
      void (async () => {
        const updated = await withRecordLock(async () => {
          const fresh = await offlineManager.getConversation(convId)
          if (!fresh) return null
          const next = removeCompactMessage(fresh, messageId, Date.now())
          if (next === fresh) return null // not a compact message — nothing to remove
          await offlineManager.saveConversation(next)
          return next
        })
        if (updated && conversationRef.current?.id === convId) {
          setActiveConversation(updated)
          setStreamVersion((v) => v + 1)
        }
      })()
    },
    [activeConversation?.id, withRecordLock]
  )

  // Auto-compact: once per crossing of the hard band; the fired flag is set
  // by a successful run and resets when the thinned assembly drops back
  // below the soft band. While a turn is in flight the record is a moving
  // target — the pass is skipped WITHOUT the flag, and the post-settle
  // re-render re-evaluates the crossing.
  useEffect(() => {
    const convId = activeConversation?.id
    if (!convId) return
    if (contextRatio < contextWarnSoft) autoCompactFiredRef.current.delete(convId)
    if (contextRatio < contextWarnHard) return
    if (budgetValues?.contextAutoCompact === false) return
    if (autoCompactFiredRef.current.has(convId) || !canCompactHere) return
    if (processingRef.current.has(convId) || streamsRef.current.has(convId)) return
    void runCompact(false, true)
  }, [
    contextRatio,
    contextWarnSoft,
    contextWarnHard,
    budgetValues,
    canCompactHere,
    activeConversation?.id,
    runCompact
  ])

  const showCompactSuggestion =
    activeConversation !== null &&
    canCompactHere &&
    contextRatio >= contextWarnSoft &&
    contextRatio < contextWarnHard &&
    !suggestionDismissed.has(activeConversation.id)

  // Opening a conversation — or returning to the offline view — lands on
  // the latest message and re-arms stick-to-bottom. Layout effect: scroll
  // happens before paint, so the list never flashes its top.
  useLayoutEffect(() => {
    stickToBottomRef.current = true
    const el = messagesRef.current
    if (el) el.scrollTop = el.scrollHeight
  }, [viewedConvId, showOfflineView])

  // Bring new content into view: always for the user's own just-sent
  // message, otherwise only while stuck to the bottom. List growth comes
  // from appends and from the streaming bubble's growing text (streamVersion
  // covers both the text and the record's creation/removal).
  useLayoutEffect(() => {
    const el = messagesRef.current
    if (!el) return
    const isNewLastMessage = lastMessageId !== prevLastMessageIdRef.current
    prevLastMessageIdRef.current = lastMessageId
    if (stickToBottomRef.current || (isNewLastMessage && lastMessageRole === 'user')) {
      el.scrollTop = el.scrollHeight
    }
  }, [viewedConvId, showOfflineView, lastMessageId, lastMessageRole, queueBusyHere, streamVersion])

  const handleMessagesScroll = (): void => {
    const el = messagesRef.current
    if (!el) return
    stickToBottomRef.current = el.scrollHeight - el.scrollTop - el.clientHeight < 100
  }

  // The busy live region (ui-design §9) is shared by the confirm strip and
  // the header row: it renders in exactly one place while a compaction runs,
  // so the auto and banner paths (strip closed) still announce themselves.
  const compactProgressLine = compactBusyHere ? (
    <span className="compact-progress" role="status">
      <span className="compact-spinner" aria-hidden="true" />
      Compacting the earlier turns — the model is writing the summary…
    </span>
  ) : null

  // Offline view
  const offlineView = showOfflineView ? (
    <div className="offline-chat-view">
      <div className="offline-header">
        <div className="header-left">
          <h2>{activeConversation?.title || 'New Conversation'}</h2>
          {allMessages.length > 0 && (
            <span className="message-count">{allMessages.length} messages</span>
          )}
          {activeConversation && dirState !== null && (
            <div className="chat-capability" aria-label="chat tooling state">
              <span
                className="capability-line"
                title="This chat's AI has tools over its own directory — reads, writes, sandboxed runs"
              >
                🛠 tools: this chat&apos;s directory
              </span>
              <span className="dir-state">
                {dirState === 'missing' && '📂 no folder yet — created on first write'}
                {dirState === 'empty' && '📁 empty'}
                {dirState === 'files' && `📁 ${fileCount} file${fileCount === 1 ? '' : 's'}`}
              </span>
              <button
                className={`rules-chip${hasRules ? ' present' : ''}`}
                onClick={() => handleOpenRules(activeConversation)}
                title={
                  hasRules ? 'Open the chat rules (.rules.md)' : 'Create the chat rules (.rules.md)'
                }
              >
                {hasRules ? 'rules ✓' : 'rules +'}
              </button>
            </div>
          )}
          {activeConversation && (
            <div className="axis-counters" aria-label="resource counters">
              <button
                className={`axis-counter context${bandClass(contextBand)}`}
                onClick={onOpenSettings}
                title={`Context window usage — ≈${estimateTokens(contextChars, contextInfo.charsPerToken).toLocaleString('en-US')} estimated tokens (${contextChars.toLocaleString('en-US')} of ${contextBudgetChars.toLocaleString('en-US')} chars, contextBudgetChars). Warn at ${String(Math.round(contextWarnSoft * 100))}%, refuse at ${String(Math.round(contextWarnHard * 100))}%.`}
              >
                ≈{String(Math.min(999, Math.round(contextRatio * 100)))}%
              </button>
              <button
                className={`axis-counter transcript${bandClass(transcriptBand)}`}
                onClick={onOpenSettings}
                title={`Transcript size (${(transcriptBytes / MIB).toFixed(1)} of ${String(transcriptMaxMB)} MB, transcriptMaxMB) — warn at ${String(Math.round(transcriptWarnRatio * 100))}%. Click for Resource Limits.`}
              >
                {(transcriptBytes / MIB).toFixed(1)} / {transcriptMaxMB} MB
              </button>
              <button
                className={`axis-counter disk${bandClass(diskBand)}`}
                onClick={onOpenSettings}
                title={`Service layers of this chat's directory (outputs, snapshots, tool scripts — ${(diskUsage / MIB).toFixed(1)} of ${String(serviceBudgetMB)} MB, serviceBudgetPerChatMB). Warn at ${String(Math.round(diskWarnRatio * 100))}%. Your own artifacts are outside this limit.`}
              >
                {diskUsage >= 100 * MIB
                  ? String(Math.round(diskUsage / MIB))
                  : (diskUsage / MIB).toFixed(1)}{' '}
                / {serviceBudgetMB} MB
              </button>
              {queueBusyHere && (viewedStream?.toolCalls ?? 0) > 0 && (
                <span className="axis-counter active" title="Tool calls this turn">
                  ⏳ {viewedStream?.toolCalls} call(s)
                </span>
              )}
              {canCompactHere && (
                <button
                  className="axis-counter compact-btn"
                  onClick={() => setCompactConfirm((v) => !v)}
                  disabled={compactBusyHere}
                  aria-busy={compactBusyHere}
                  title="Compact the earlier turns into a model-written summary — the full transcript stays in the chat; delete the summary message to restore the full prefix in requests"
                >
                  {compactBusyHere ? '⇤ compacting…' : '⇤ compact'}
                </button>
              )}
              {!compactConfirm && compactProgressLine}
              {compactConfirm && (
                <span className="compact-confirm">
                  {compactBusyHere ? (
                    compactProgressLine
                  ) : (
                    <>
                      <span className="compact-confirm-text">
                        Compact the earlier turns into a summary? The full text stays in the
                        transcript.
                      </span>
                      <button className="btn-mini" onClick={() => void runCompact(true)}>
                        Export, then compact
                      </button>
                      <button className="btn-mini primary" onClick={() => void runCompact(false)}>
                        Compact
                      </button>
                    </>
                  )}
                  <button className="btn-mini" onClick={() => setCompactConfirm(false)}>
                    ×
                  </button>
                </span>
              )}
            </div>
          )}
          {activeConversation && showCompactSuggestion && (
            <div className="compact-suggestion">
              <span>
                Context ≈{String(Math.round(contextRatio * 100))}% — compact the earlier turns to
                keep the chat fast.
              </span>
              <button
                className="btn-mini primary"
                disabled={compactBusyHere}
                onClick={() => void runCompact(false)}
              >
                {compactBusyHere ? 'Compacting…' : 'Compact'}
              </button>
              <button
                className="btn-mini"
                onClick={() =>
                  setSuggestionDismissed((prev) => new Set(prev).add(activeConversation.id))
                }
              >
                ×
              </button>
            </div>
          )}
        </div>
        <div className="offline-badges">
          {runSkillArmed && (
            <button
              className="skill-chip"
              onClick={onDisarmRunSkill}
              title="run.json skill attached to outgoing messages — click to detach"
            >
              run.json skill ×
            </button>
          )}
          {activeConversation && (
            <button
              className="artifacts-btn"
              onClick={() => onOpenArtifacts(activeConversation)}
              title="Open this chat's artifacts in the editor"
            >
              📁 Artifacts
            </button>
          )}
          <span className="offline-badge">Offline Mode</span>
          {hasSession && <span className="api-ready">Kimi Code Ready</span>}
        </div>
      </div>

      <div
        className="messages-container"
        ref={messagesRef}
        onScroll={handleMessagesScroll}
        role="log"
        aria-busy={queueBusyHere}
      >
        {allMessages.length === 0 ? (
          <div className="empty-chat">
            <div className="empty-icon">💬</div>
            <p>No messages yet</p>
            <p className="empty-subtitle">Type a message to start a conversation</p>
          </div>
        ) : (
          allMessages.map((msg) => (
            <div
              key={msg.id}
              className={`message ${msg.role}`}
              role="article"
              aria-label={
                msg.role === 'user'
                  ? 'user message'
                  : msg.role === 'compact'
                    ? 'compacted summary'
                    : 'assistant message'
              }
            >
              <div className="message-avatar">
                {msg.role === 'user' ? '👤' : msg.role === 'compact' ? '⤵' : '🤖'}
              </div>
              <div className="message-content">
                {msg.role === 'compact' && (
                  <div className="compact-marker">
                    Compacted summary — requests use this instead of the turns above; delete this
                    message to restore the full prefix
                    <button
                      className="compact-delete"
                      onClick={() => void handleDeleteCompact(msg.id)}
                      title="Delete this summary — requests return to the full prefix"
                      aria-label="Delete this summary — requests return to the full prefix"
                    >
                      ×
                    </button>
                  </div>
                )}
                {msg.role !== 'user' ? (
                  <ChatMarkdown content={msg.content} />
                ) : (
                  <div className="message-text">{msg.content}</div>
                )}
                <div className="message-time">
                  {new Date(msg.timestamp).toLocaleTimeString()}
                  {msg.role === 'assistant' && (
                    <button
                      className="copy-btn"
                      onClick={() => handleCopyMessage(msg)}
                      title="Copy answer (markdown source)"
                      aria-label={
                        copyState?.id === msg.id
                          ? copyState.ok
                            ? 'Copied'
                            : 'Copy failed'
                          : 'Copy answer'
                      }
                    >
                      {copyState?.id === msg.id ? (copyState.ok ? '✓' : '✗') : '⧉'}
                    </button>
                  )}
                  {msg.role === 'user' && msg.syncStatus === 'pending' && (
                    <span className="pending"> (queued)</span>
                  )}
                </div>
              </div>
            </div>
          ))
        )}

        {queueBusyHere && streamingText.length === 0 && (
          <div className="message assistant">
            <div className="message-avatar">🤖</div>
            <div className="message-content">
              <div className="typing-indicator">
                <span></span>
                <span></span>
                <span></span>
              </div>
            </div>
          </div>
        )}

        {queueBusyHere && streamingText.length > 0 && (
          <div className="message assistant" role="article" aria-label="assistant message">
            <div className="message-avatar">🤖</div>
            <div className="message-content">
              <ChatMarkdown content={streamingText} />
            </div>
          </div>
        )}
      </div>

      {visibleSendError && (
        <div className="send-error">
          <span>
            ⚠️ {visibleSendError.message}
            {visibleSendError.retryHint && ' Queued messages retry on the next send or reconnect.'}
          </span>
          <button className="send-error-dismiss" onClick={() => setSendError(null)}>
            ×
          </button>
        </div>
      )}

      {visiblePausedTurn && activeConversation && (
        <div className="send-error paused-notice" role="status">
          <span>
            ⏸ The turn paused at the iteration budget ({visiblePausedTurn.rounds} tool rounds).{' '}
            {visiblePausedTurn.hasReply
              ? 'The partial reply is saved — continue where it stopped, or send a new message.'
              : 'No reply text yet — continuing lets the turn finish.'}
          </span>
          <button
            className="paused-continue"
            onClick={() => void processQueue(activeConversation.id, { resume: true })}
          >
            Continue
          </button>
          <button
            className="send-error-dismiss paused-dismiss"
            aria-label="Dismiss the continuation offer"
            onClick={() =>
              setPausedTurns((prev) => {
                const next = new Map(prev)
                next.delete(activeConversation.id)
                return next
              })
            }
          >
            ×
          </button>
        </div>
      )}

      <div className="input-area">
        <textarea
          ref={inputRef}
          value={inputValue}
          onChange={(e) => setInputValue(e.target.value)}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey && !e.nativeEvent.isComposing) {
              e.preventDefault()
              void handleSendMessage()
            }
          }}
          placeholder={
            hasSession
              ? 'Type your message... (Shift+Enter for a new line)'
              : 'Log in with your Kimi account in settings to chat'
          }
          rows={1}
        />
        <button
          onClick={streamLiveHere ? handleStopGenerating : handleSendMessage}
          disabled={!streamLiveHere && (queueBusyHere || !inputValue.trim() || !hasSession)}
          className="send-btn"
          aria-label={
            streamLiveHere ? 'Stop generating' : queueBusyHere ? 'Generating…' : 'Send message'
          }
          title={
            streamLiveHere
              ? 'Stop generating (the partial reply is kept)'
              : queueBusyHere
                ? 'Generating…'
                : 'Send'
          }
        >
          {streamLiveHere ? '■' : queueBusyHere ? '⏳' : '➤'}
        </button>
      </div>

      <div className="offline-notice">
        <p>
          {forceOffline
            ? 'Offline mode is forced — flip the title bar toggle (or Settings → Advanced) to return to the webview. Messages are still saved locally.'
            : sessionOffline
              ? 'The offline chat is shown for this session (the ✨ Ask AI flow) — the persisted setting was not touched. Messages are saved locally.'
              : hasSession
                ? "You're in offline mode. Messages are saved locally and will persist."
                : 'Log in with your Kimi account (Settings → Kimi Account) to enable chat functionality.'}
        </p>
        <div className="notice-actions">
          <button className="btn-secondary" onClick={handleNewConversation}>
            📝 New Chat
          </button>
          {sessionOffline && !forceOffline && (
            <button className="btn-primary" onClick={onExitSessionOffline}>
              🌐 Back to kimi.ai
            </button>
          )}
          {!forceOffline && !sessionOffline && (
            <button className="btn-primary" onClick={handleRetry}>
              🔄 Try Reconnecting
            </button>
          )}
        </div>
      </div>
    </div>
  ) : null

  return (
    <div className="webview-container">
      {offlineView}

      {webviewMounted && (
        <div className="webview-surface" style={{ display: showOfflineView ? 'none' : 'flex' }}>
          {isLoading && !loadError && (
            <LoadingSkeleton
              status={connectionStatus === 'checking' ? 'Reconnecting...' : 'Loading Kimi...'}
              retryCount={retryCount}
            />
          )}

          {loadError && !isLoading && (
            <div className="error-container">
              <div className="error-content">
                <div className="error-icon">⚠️</div>
                <h2>Failed to Load</h2>
                <p className="error-message">{loadError}</p>
                {retryCount > 0 && <p className="retry-count">Retry attempt {retryCount}/3</p>}

                <div className="error-actions">
                  <button className="btn-primary" onClick={handleRetry}>
                    Reload Page
                  </button>
                  <button className="btn-secondary" onClick={() => window.api?.restartApp?.()}>
                    Restart App
                  </button>
                </div>
              </div>
            </div>
          )}

          {/* eslint-disable react/no-unknown-property */}
          <webview
            ref={attachWebview}
            src="https://www.kimi.ai"
            // allowpopups must be present at guest-attach time: a webview that
            // gains the attribute later still drops every window.open from the
            // guest (observed Electron 39) — the login popup never surfaces.
            // Runtime wants a string (React drops boolean true for non-boolean
            // attributes); @types/react declares boolean — cast to satisfy TS.
            allowpopups={'true' as unknown as boolean}
            className="kimi-webview"
            partition="persist:kimi"
            webpreferences="contextIsolation=yes, nodeIntegration=no, allowRunningInsecureContent=no, javascript=yes, plugins=no, experimentalFeatures=no"
            useragent="Mozilla/5.0 (Windows NT 10.0; Win64; x64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/120.0.0.0 Safari/537.36 KimiDesktop/1.0"
          />
          {/* eslint-enable react/no-unknown-property */}
        </div>
      )}
    </div>
  )
}
