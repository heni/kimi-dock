declare global {
  interface Window {
    electron: {
      process: {
        versions: {
          chrome: string
          node: string
          electron: string
        }
      }
    }
    api: {
      // Window controls
      minimize: () => void
      maximize: () => void
      close: () => void
      restartApp: () => void

      // Window state
      onMaximizeChange: (callback: (isMaximized: boolean) => void) => () => void

      // Navigation
      onNavigateTo: (callback: (path: string) => void) => () => void

      // Auth popup finished (login redirect returned to the app origin)
      onAuthPopupFinished: (callback: () => void) => () => void

      // Settings
      onOpenSettings: (callback: () => void) => () => void

      // App info
      getAppVersion: () => Promise<string>
      checkForUpdates: () => Promise<{ updateAvailable: boolean; version?: string }>

      // File dialogs
      showSaveDialog: (
        options: Electron.SaveDialogOptions
      ) => Promise<Electron.SaveDialogReturnValue>
      showOpenDialog: (
        options: Electron.OpenDialogOptions
      ) => Promise<Electron.OpenDialogReturnValue>
      // Save-time conflict question (native, works from any surface)
      confirmSaveConflict: (fileName: string) => Promise<'overwrite' | 'load' | 'cancel'>

      // Settings management
      getSettings: () => Promise<any>
      saveSettings: (settings: any) => Promise<{
        success: boolean
        error?: string
        warnings?: string[]
        // Present when a disk-budget change rotated files in the same save.
        diskNotice?: string | null
      }>
      // The budget registry: parameter table + effective values + clamp warnings.
      getBudgets: () => Promise<{
        params: Array<{
          name: string
          axis: 'disk' | 'context' | 'tasks'
          kind: 'bool' | 'int' | 'ratio' | 'float'
          def: number | boolean
          min: number
          max: number
          unit: string
        }>
        values: Record<string, number | boolean>
        warnings: string[]
      }>
      // Fired by main after every successful save-settings (any origin:
      // Settings modal, title bar toggle, e2e)
      onSettingsChanged: (callback: (settings: any) => void) => () => void

      // Data clearing
      clearData: (
        type: 'all' | 'cache' | 'history' | 'cookies'
      ) => Promise<{ success: boolean; error?: string }>

      // Conversation management
      exportConversations: () => Promise<any[]>
      importConversations: (data: any[]) => Promise<{ success: boolean; error?: string }>

      // Streaming chat completions (offline chat): main forces stream:true
      // and forwards content deltas as kimi-api-stream-event messages. Every
      // offline chat carries the six tools: tooling names the chat directory
      // the tools are confined to and carries the chat's unsaved editor
      // drafts for this pass.
      kimiApiStreamStart: (payload: {
        requestId: string
        body: Record<string, unknown>
        tooling: { chatId: string; buffers?: Record<string, string> }
        // Iteration-budget pause (design doc §6): resume the turn parked in
        // main — main substitutes the parked wire state for body.messages.
        resume?: boolean
      }) => Promise<{ success: boolean; error?: string; code?: string }>
      kimiApiStreamAbort: (requestId: string) => Promise<{ success: boolean; error?: string }>
      // Turn steering: one merged block of queued user messages, delivered at
      // the next tool-call boundary of this chat's agent loop.
      kimiApiStreamSteer: (
        requestId: string,
        content: string
      ) => Promise<{ success: boolean; error?: string }>
      onKimiApiStreamEvent: (
        callback: (
          event:
            | { requestId: string; type: 'delta'; content: string }
            | { requestId: string; type: 'progress'; toolCalls: number }
            | {
                requestId: string
                type: 'done'
                aborted: boolean
                dispatched?: boolean
                steerConsumed?: number
              }
            | { requestId: string; type: 'paused'; iterations: number; steerConsumed?: number }
            | { requestId: string; type: 'error'; message: string }
        ) => void
      ) => () => void
      // A tooling write landed on disk in a chat directory.
      onToolingArtifactWritten: (
        callback: (payload: { chatId: string; path: string }) => void
      ) => () => void

      // Kimi Code OAuth (Device Authorization Grant)
      oauthStatus: () => Promise<{
        loggedIn: boolean
        expiresAt?: number
        models: Array<{ id: string; display_name: string | null; context_length: number }>
        selectedModel: string | null
      }>
      oauthLogin: () => Promise<{ started: boolean }>
      oauthCancel: () => Promise<{ success: boolean }>
      oauthLogout: () => Promise<{ success: boolean }>
      oauthSelectModel: (modelId: string) => Promise<{ success: boolean; error?: string }>
      onOAuthEvent: (
        callback: (event: {
          type: 'verification_url' | 'waiting' | 'success' | 'error'
          message: string
          data?: Record<string, unknown>
        }) => void
      ) => () => void

      // Notifications
      showNotification: (options: { title: string; body: string }) => Promise<void>

      // Developer tools
      openDevTools: () => void

      // Network
      isOnline: () => boolean

      // Clipboard bridge (main-process Electron clipboard)
      clipboardRead: (
        format: 'text' | 'html' | 'rich-text' | 'image'
      ) => Promise<{ success: boolean; value?: string | null; error?: string }>
      clipboardWrite: (
        format: 'text' | 'html' | 'image',
        value: string
      ) => Promise<{ success: boolean; error?: string }>

      // Workspace FS gateway (paths relative to the workspace root)
      fsList: (relDir: string) => Promise<{
        success: boolean
        entries?: Array<{ name: string; isDirectory: boolean; size: number; mtimeMs: number }>
        error?: string
      }>
      fsListRecursive: (relDir: string) => Promise<{
        success: boolean
        files?: Array<{ path: string; size: number; mtimeMs: number }>
        error?: string
      }>
      fsRead: (relPath: string) => Promise<{ success: boolean; content?: string; error?: string }>
      fsWrite: (relPath: string, content: string) => Promise<{ success: boolean; error?: string }>

      // Resource-control counters (design doc 2026-11-29 §9; 3.10.2)
      fsServiceUsage: (
        chatId: string
      ) => Promise<{ success: boolean; bytes?: number; error?: string }>
      diskStatus: () => Promise<{
        success: boolean
        serviceBytes?: number
        serviceBudgetBytes?: number
        fsFreeBytes?: number
        error?: string
      }>
      contextMeterInfo: () => Promise<{
        success: boolean
        toolSchemasChars?: number
        charsPerToken?: number
      }>
      toolingAnnounceChats: (ids: string[]) => Promise<{ success: boolean; error?: string }>

      // Prefix compaction (design doc 2026-11-29 §4.3)
      contextCompact: (payload: {
        chatId: string
        model: string
        prefix: Array<{ role: string; content: string }>
        manifest?: string
      }) => Promise<{ success: boolean; summary?: string; error?: string }>
      exportFile: (path: string, content: string) => Promise<{ success: boolean; error?: string }>

      // Run console (tier 1)
      procResolve: (
        chatId: string,
        relPath: string
      ) => Promise<{
        success: boolean
        resolved?: {
          spec: {
            command: string
            env?: Record<string, string>
            cwd?: string
            timeoutSec?: number
          }
          source: 'builtin' | 'run-json'
          matchedGlob?: string
          hint?: string
        } | null
        runJsonError?: string
        error?: string
      }>
      procStart: (payload: {
        chatId: string
        command: string
        source?: string
        env?: Record<string, string>
        cwd?: string
        timeoutSec?: number
      }) => Promise<{ success: boolean; id?: string; error?: string }>
      procStop: (id: string) => Promise<{ success: boolean }>
      copyRunOutput: (chatId: string) => Promise<{
        success: boolean
        bytes?: number
        source?: 'spool' | 'out'
        error?: string
      }>
      setDraftCount: (count: number) => Promise<{ success: boolean; error?: string }>
      onProcOutput: (
        callback: (event: { id: string; stream: 'stdout' | 'stderr'; data: string }) => void
      ) => () => void
      onProcExit: (
        callback: (event: { id: string; code: number | null; signal: string | null }) => void
      ) => () => void
    }
  }
}

export {}
