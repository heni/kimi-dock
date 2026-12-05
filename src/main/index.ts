/* eslint-disable @typescript-eslint/explicit-function-return-type */
import {
  app,
  shell,
  BrowserWindow,
  ipcMain,
  Tray,
  Menu,
  nativeImage,
  dialog,
  session,
  Notification
} from 'electron'
import { join, resolve, sep, basename, dirname, isAbsolute } from 'path'
import fs from 'fs'
import { electronApp, optimizer, is } from '@electron-toolkit/utils'
import icon from '../../resources/icon.png?asset'
import {
  startLogin,
  cancelOngoingLogin,
  getStatus as getOAuthStatus,
  logout as oauthLogout,
  selectModel as oauthSelectModel,
  ensureFreshAccessToken,
  forceRefreshAccessToken,
  CODING_API_BASE
} from './kimi-oauth'
import {
  readClipboard,
  writeClipboard,
  CLIPBOARD_READ_FORMATS,
  CLIPBOARD_WRITE_FORMATS
} from './clipboard'
import {
  listEntries,
  listDotEntries,
  listFilesRecursive,
  readTextFile,
  writeTextFile,
  resolveInWorkspace,
  canonicalWorkspaceRel
} from './workspace'
import { resolveRun, substitutePlaceholders, substitutePathPlaceholders } from './runConfig'
import { startProcess, stopProcess, stopAllProcesses } from './runner'
import { createSseParser, classifyStreamEvent } from './chatStream'
import {
  ToolingDeps,
  ToolingBudgets,
  StreamedRound,
  StreamRoundFn,
  assembleToolCalls,
  applyResumeStart,
  toolAgentLoop,
  measureToolSchemasChars,
  turnUserTextFromBody,
  LastRun
} from './tooling'
import { ContextCalibrator, countContextChars, gateContext, estimateTokens } from './contextMeter'
import { buildStateBlock, appendStateBlock, DirectoryState } from './stateSnapshot'
import { bwrapUsable, killProcessGroup } from './runJail'
import { offloadToOut } from './outOffload'
import { BUDGET_PARAMS, resolveBudgets, sanitizeBudgets, coerceBudgets } from './budgets'
import { createLogSink, LogSink } from './logSink'
import { DiskWatchdog, DiskBudgetValues } from './diskWatchdog'
import { createProcRegistry, ProcRegistry } from './procRegistry'
import {
  buildSummaryRequest,
  extractSummary,
  normalizePrefixForSummary,
  prefixFitsBudget
} from './contextCompact'
import TOOLING_SKILL from '../../resources/skills/tooling/SKILL.md?raw'

// Google login: GIS only falls back to its OAuth popup flow when FedCM is
// unavailable. Disabling the FedCm feature makes navigator.credentials.get
// reject identity requests natively with NotSupportedError — deterministic,
// no page-JS patching. Merge with any features Electron already disables.
{
  const disabled = new Set(
    app.commandLine
      .getSwitchValue('disable-features')
      .split(',')
      .map((f) => f.trim())
      .filter(Boolean)
  )
  disabled.add('FedCm')
  app.commandLine.appendSwitch('disable-features', [...disabled].join(','))
}

// Origins allowed to open a popup inside the app (login flows); everything
// else is redirected to the system browser.
const AUTH_POPUP_HOSTS = new Set(['accounts.google.com'])
const APP_CALLBACK_HOSTS = new Set(['kimi.ai', 'www.kimi.ai'])

const isAllowedAuthUrl = (rawUrl: string): boolean => {
  try {
    return AUTH_POPUP_HOSTS.has(new URL(rawUrl).host)
  } catch {
    return false
  }
}

const routeWindowOpen = (details: Electron.HandlerDetails): Electron.WindowOpenHandlerResponse => {
  if (isAllowedAuthUrl(details.url)) {
    return {
      action: 'allow',
      overrideBrowserWindowOptions: {
        width: 480,
        height: 640,
        autoHideMenuBar: true,
        webPreferences: {
          sandbox: true,
          contextIsolation: true,
          nodeIntegration: false
        }
      }
    }
  }
  try {
    const protocol = new URL(details.url).protocol
    if (protocol === 'https:' || protocol === 'http:' || protocol === 'mailto:') {
      shell.openExternal(details.url)
    }
  } catch {
    // unparseable URL: drop it
  }
  return { action: 'deny' }
}

// Global popup lifecycle management for in-app auth popups (their window.open
// routing lives on the embedder — see routeWindowOpen; guest popups never
// reach a per-guest handler).
const isAllowedPopupHost = (host: string): boolean =>
  AUTH_POPUP_HOSTS.has(host) || APP_CALLBACK_HOSTS.has(host)

app.on('web-contents-created', (_, contents) => {
  contents.setWindowOpenHandler(routeWindowOpen)
  contents.on('did-create-window', (child) => {
    // Match the opener's UA: Google's OAuth can refuse embedded UAs that
    // advertise "Electron".
    child.webContents.setUserAgent(contents.getUserAgent())

    // Contain the popup: it may only ever visit the identity provider or
    // return to the app origin — covers direct navigations and server-side
    // redirects alike.
    const guardNavigation = (event: Electron.Event, url: string): void => {
      try {
        if (!isAllowedPopupHost(new URL(url).host)) {
          event.preventDefault()
        }
      } catch {
        event.preventDefault()
      }
    }
    child.webContents.on('will-navigate', guardNavigation)
    child.webContents.on('will-redirect', guardNavigation)

    // The popup's job ends when the provider redirects back to the app
    // origin. Close only after the callback page finished loading — its
    // in-page JS finalizes the session (the id_token arrives in the URL
    // fragment, the server never sees it).
    child.webContents.on('did-finish-load', () => {
      const url = child.webContents.getURL()
      try {
        if (!APP_CALLBACK_HOSTS.has(new URL(url).host)) return
      } catch {
        return
      }
      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('auth-popup-finished')
      }
      child.close()
    })
  })
})

// Window state management
interface WindowState {
  width: number
  height: number
  x?: number
  y?: number
  isMaximized: boolean
}

// Settings interface
interface AppSettings {
  forceOfflineMode: boolean
  autoSaveConversations: boolean
  saveHistory: boolean
  launchOnStartup: boolean
  minimizeToTray: boolean
  desktopNotifications: boolean
  theme: 'system' | 'light' | 'dark'
  fontSize: 'small' | 'medium' | 'large'
  spellCheck: boolean
  hardwareAcceleration: boolean
  workspaceRoot: string
  // L1 budget overrides (design doc 2026-11-29 §8): only keys the user set;
  // validation (types, ranges, mutual constraints) lives in budgets.ts.
  budgets: Record<string, number | boolean>
}

// Global window reference - MUST be global to prevent GC
let mainWindow: BrowserWindow | null = null
let tray: Tray | null = null
let isQuiting = false
// Mirror of the renderer's draft-store dirty count (drafts-set-count);
// the close handler below gates the app exit on it.
let unsavedDraftCount = 0
// One exit question at a time: a close request arriving while the dialog
// is up must not stack another one.
let exitDialogInFlight = false
// Same single-instance rule for the save-time conflict question (the
// renderer has its own ref guard; this backstops it).
let saveConflictDialogInFlight = false
let saveWindowStateTimer: NodeJS.Timeout | null = null

// Default window state
const defaultWindowState: WindowState = {
  width: 1200,
  height: 800,
  isMaximized: false
}

// Default settings
const defaultSettings: AppSettings = {
  forceOfflineMode: false,
  autoSaveConversations: true,
  saveHistory: true,
  launchOnStartup: false,
  minimizeToTray: true,
  desktopNotifications: true,
  theme: 'system',
  fontSize: 'medium',
  spellCheck: true,
  hardwareAcceleration: true,
  workspaceRoot: '',
  budgets: {}
}

// Migrate data from the upstream "kimi-desktop" userData dir (Linux: ~/.config/kimi-desktop)
// to this fork's dir (~/.config/kimi-dock). Runs once at startup, before anything
// reads userData paths.
function migrateLegacyUserData(): void {
  try {
    const current = app.getPath('userData') // e.g. ~/.config/kimi-dock
    const legacy = join(app.getPath('appData'), 'kimi-desktop')
    if (legacy === current || !fs.existsSync(legacy)) return
    const files = [
      'kimi-code.json',
      'device_id',
      'settings.json',
      'window-state.json',
      'conversations.json'
    ]
    fs.mkdirSync(current, { recursive: true })
    for (const file of files) {
      const from = join(legacy, file)
      const to = userDataFile(file)
      if (fs.existsSync(from) && !fs.existsSync(to)) {
        fs.copyFileSync(from, to)
        console.log('[Main] Migrated', file, 'from legacy userData')
      }
    }
  } catch (error) {
    console.error('[Main] Legacy migration failed:', error)
  }
}

// Get paths
function getWindowStatePath(): string {
  return userDataFile('window-state.json')
}

function getSettingsPath(): string {
  return userDataFile('settings.json')
}

function getConversationsPath(): string {
  return userDataFile('conversations.json')
}

// Defense in depth for every file accessed under userData: resolve the final
// path and refuse anything that escapes the directory (e.g. via '..' segments
// if a path ever becomes caller-controlled).
function userDataFile(...segments: string[]): string {
  const base = app.getPath('userData')
  const resolved = resolve(base, ...segments)
  if (resolved !== base && !resolved.startsWith(base + sep)) {
    throw new Error(`Refused path outside userData: ${resolved}`)
  }
  return resolved
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value)
}

// Read saved window state
function readSavedWindowState(): Partial<WindowState> | null {
  try {
    const path = getWindowStatePath()
    if (!fs.existsSync(path)) return null
    const contents = fs.readFileSync(path, 'utf-8')
    return JSON.parse(contents) as Partial<WindowState>
  } catch {
    return null
  }
}

function getWindowState(): WindowState {
  try {
    const saved = readSavedWindowState()
    return { ...defaultWindowState, ...(saved ?? {}) }
  } catch {
    return defaultWindowState
  }
}

function writeWindowState(state: WindowState) {
  try {
    fs.writeFileSync(getWindowStatePath(), JSON.stringify(state), 'utf-8')
  } catch {
    // Ignore persistence errors
  }
}

function saveWindowState() {
  if (!mainWindow) return
  const bounds = mainWindow.getBounds()
  const state: WindowState = {
    width: bounds.width,
    height: bounds.height,
    x: bounds.x,
    y: bounds.y,
    isMaximized: mainWindow.isMaximized()
  }
  writeWindowState(state)
}

function scheduleSaveWindowState() {
  if (saveWindowStateTimer) clearTimeout(saveWindowStateTimer)
  saveWindowStateTimer = setTimeout(() => {
    saveWindowStateTimer = null
    saveWindowState()
  }, 250)
}

// Settings management. Dead settings are removed by migration, not inherited
// (design doc 2026-11-29 A.4): a file still holding a removed key is cleaned
// on load and rewritten without it.
const REMOVED_SETTINGS_KEYS = ['maxHistoryDays', 'cacheSize'] as const

function loadSettings(): AppSettings {
  try {
    const path = getSettingsPath()
    if (!fs.existsSync(path)) return defaultSettings
    const contents = fs.readFileSync(path, 'utf-8')
    const parsed: unknown = JSON.parse(contents)
    // Tolerant merge (coerceSettings, not sanitizeSettings): keys outside
    // the schema (e.g. the removed offlineMode) never surface, valid fields
    // of a hand-edited file are kept, only invalid/missing ones fall back
    // to defaults.
    const settings = coerceSettings(parsed)
    if (isRecord(parsed) && REMOVED_SETTINGS_KEYS.some((key) => key in parsed)) {
      for (const key of REMOVED_SETTINGS_KEYS) delete parsed[key]
      try {
        fs.writeFileSync(path, JSON.stringify(settings, null, 2), 'utf-8')
      } catch {
        // The migration rewrites on the next save; loading must not fail.
      }
    }
    return settings
  } catch {
    return defaultSettings
  }
}

function saveSettingsToFile(settings: AppSettings) {
  try {
    fs.writeFileSync(getSettingsPath(), JSON.stringify(settings, null, 2), 'utf-8')

    // Apply startup setting
    app.setLoginItemSettings({
      openAtLogin: settings.launchOnStartup,
      path: app.getPath('exe')
    })
  } catch {
    // Ignore persistence errors
  }
}

// Minimal manual type checks for the renderer-supplied settings payload
// (project rule: no schema-validation dependencies).
const SETTINGS_BOOL_FIELDS = [
  'forceOfflineMode',
  'autoSaveConversations',
  'saveHistory',
  'launchOnStartup',
  'minimizeToTray',
  'desktopNotifications',
  'spellCheck',
  'hardwareAcceleration'
] as const

function sanitizeSettings(input: unknown): AppSettings | null {
  if (!isRecord(input)) return null
  const settings = { ...defaultSettings }

  for (const field of SETTINGS_BOOL_FIELDS) {
    if (!(field in input)) continue
    const value = input[field]
    if (typeof value !== 'boolean') return null
    settings[field] = value
  }

  if ('theme' in input) {
    if (input.theme !== 'system' && input.theme !== 'light' && input.theme !== 'dark') return null
    settings.theme = input.theme
  }
  if ('fontSize' in input) {
    if (input.fontSize !== 'small' && input.fontSize !== 'medium' && input.fontSize !== 'large') {
      return null
    }
    settings.fontSize = input.fontSize
  }
  if ('workspaceRoot' in input) {
    if (typeof input.workspaceRoot !== 'string') return null
    settings.workspaceRoot = input.workspaceRoot
  }
  if ('budgets' in input) {
    const budgets = sanitizeBudgets(input.budgets)
    if (budgets === null) return null
    settings.budgets = budgets
  }

  return settings
}

// Tolerant counterpart of sanitizeSettings, used only by loadSettings:
// strict for saves (a rejected payload stays rejected), tolerant for load
// (a hand-edited settings.json keeps its valid keys; only invalid or
// missing fields fall back to defaults).
function coerceSettings(input: unknown): AppSettings {
  const settings = { ...defaultSettings }
  if (!isRecord(input)) return settings

  for (const field of SETTINGS_BOOL_FIELDS) {
    if (!(field in input)) continue
    const value = input[field]
    if (typeof value === 'boolean') settings[field] = value
  }

  if (input.theme === 'system' || input.theme === 'light' || input.theme === 'dark') {
    settings.theme = input.theme
  }
  if (input.fontSize === 'small' || input.fontSize === 'medium' || input.fontSize === 'large') {
    settings.fontSize = input.fontSize
  }
  if (typeof input.workspaceRoot === 'string') {
    settings.workspaceRoot = input.workspaceRoot
  }
  // Budget overrides: valid-typed keys are kept even if out of range (the
  // resolver clamps them with a warning at use time); wrong-typed and unknown
  // keys are dropped key-by-key so one bad line cannot discard the other
  // overrides.
  if (isRecord(input.budgets)) {
    settings.budgets = coerceBudgets(input.budgets)
  }

  return settings
}

// Create main window
function createWindow(): void {
  const windowState = getWindowState()
  const settings = loadSettings()

  // CRITICAL: Get correct preload path based on environment
  const preloadPath = join(__dirname, '../preload/index.js')

  console.log('[Main] Creating window with preload:', preloadPath)
  console.log('[Main] __dirname:', __dirname)

  mainWindow = new BrowserWindow({
    width: windowState.width,
    height: windowState.height,
    x: windowState.x,
    y: windowState.y,
    minWidth: 400,
    minHeight: 600,
    autoHideMenuBar: true,
    frame: false,
    backgroundColor: '#111111',
    show: false,
    ...(process.platform === 'linux' ? { icon } : {}),
    webPreferences: {
      preload: preloadPath,
      contextIsolation: true,
      nodeIntegration: false,
      webviewTag: true,
      sandbox: true,
      allowRunningInsecureContent: false,
      experimentalFeatures: false,
      spellcheck: settings.spellCheck
    }
  })

  // Restore maximized state
  if (windowState.isMaximized) {
    mainWindow.maximize()
  }

  /* ---------- WINDOW EVENTS ---------- */

  mainWindow.on('ready-to-show', () => {
    console.log('[Main] Window ready to show')
    mainWindow?.show()
    mainWindow?.focus()
  })

  mainWindow.on('close', (event) => {
    if (!isQuiting && process.platform === 'darwin') {
      event.preventDefault()
      saveWindowState()
      mainWindow?.hide()
      return
    }
    // Unsaved editor drafts live only in the renderer's memory — exiting
    // destroys them, so the exit asks first: cancel the close, ask, and on
    // "Quit" re-issue the close with the force flag. The dialog is
    // parentless: a window-modal dialog on a close-prevented window was
    // the suspected trigger of GNOME's "not responding" banner (3.5.9).
    if (!isQuiting && unsavedDraftCount > 0 && mainWindow) {
      event.preventDefault()
      // A second close request while the question is up (double X-click,
      // tray Quit) must not stack a second dialog.
      if (exitDialogInFlight) return
      exitDialogInFlight = true
      const count = unsavedDraftCount
      void dialog
        .showMessageBox({
          type: 'warning',
          buttons: ['Quit', 'Keep editing'],
          defaultId: 1,
          cancelId: 1,
          title: 'Unsaved drafts',
          message: `${count} unsaved editor draft${count === 1 ? '' : 's'}`,
          detail: 'Drafts live only in memory and are lost on exit.'
        })
        .then(({ response }) => {
          if (response === 0) {
            // Quit anyway: re-issue the close with the force flag.
            isQuiting = true
            if (mainWindow && !mainWindow.isDestroyed()) mainWindow.close()
          } else {
            // Aborted quit: a scheduled restart must not survive it.
            relaunchOnQuit = false
          }
        })
        // finally, not then: a rejected dialog promise must not wedge the
        // in-flight flag and silently swallow every future close request.
        .finally(() => {
          exitDialogInFlight = false
        })
      return
    }
    saveWindowState()
  })

  mainWindow.on('resize', () => {
    if (!mainWindow?.isMaximized()) {
      scheduleSaveWindowState()
    }
  })

  mainWindow.on('move', () => {
    if (!mainWindow?.isMaximized()) {
      scheduleSaveWindowState()
    }
  })

  // Maximize state events
  mainWindow.on('maximize', () => {
    mainWindow?.webContents.send('window-maximized', true)
    scheduleSaveWindowState()
  })

  mainWindow.on('unmaximize', () => {
    mainWindow?.webContents.send('window-maximized', false)
    scheduleSaveWindowState()
  })

  /* ---------- EXTERNAL LINKS HANDLING ---------- */
  // window.open from ANY content (including the webview guest) is routed
  // through the main window's handler — per-guest handlers never fire for
  // webview guests.
  mainWindow.webContents.setWindowOpenHandler(routeWindowOpen)

  // Log preload errors
  mainWindow.webContents.on('preload-error', (_event, preloadPath, error) => {
    console.error('[Main] Preload error:', preloadPath, error)
  })

  /* ---------- LOAD URL ---------- */
  if (is.dev && process.env['ELECTRON_RENDERER_URL']) {
    mainWindow.loadURL(process.env['ELECTRON_RENDERER_URL'])
  } else {
    mainWindow.loadFile(join(__dirname, '../renderer/index.html'))
  }
}

// Create tray
function createTray() {
  const trayIcon = nativeImage.createFromPath(icon).resize({ width: 16, height: 16 })
  tray = new Tray(trayIcon)

  const contextMenu = Menu.buildFromTemplate([
    {
      label: 'Show Kimi Dock',
      click: () => {
        mainWindow?.show()
        mainWindow?.focus()
      }
    },
    {
      label: 'New Chat',
      click: () => {
        mainWindow?.show()
        mainWindow?.webContents.send('navigate-to', '/')
      }
    },
    { type: 'separator' },
    {
      label: 'Settings',
      click: () => {
        mainWindow?.show()
        mainWindow?.webContents.send('open-settings')
      }
    },
    { type: 'separator' },
    {
      label: 'Quit',
      click: () => {
        // No isQuiting pre-set: app.quit closes the window, and the close
        // handler's unsaved-drafts gate must get its say first. It sets
        // isQuiting itself when the quit is confirmed.
        app.quit()
      }
    }
  ])

  tray.setToolTip('Kimi Dock')
  tray.setContextMenu(contextMenu)

  tray.on('click', () => {
    if (mainWindow?.isVisible()) {
      mainWindow.hide()
    } else {
      mainWindow?.show()
      mainWindow?.focus()
    }
  })
}

/* ---------- IPC HANDLERS ---------- */

// Window controls - FIXED: Use proper window reference
ipcMain.on('minimize', () => {
  console.log('[IPC] minimize received')
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.minimize()
  }
})

ipcMain.on('maximize', () => {
  console.log('[IPC] maximize received')
  if (mainWindow && !mainWindow.isDestroyed()) {
    if (mainWindow.isMaximized()) {
      mainWindow.unmaximize()
    } else {
      mainWindow.maximize()
    }
  }
})

ipcMain.on('close', () => {
  console.log('[IPC] close received')
  const settings = loadSettings()
  if (process.platform === 'darwin' || settings.minimizeToTray) {
    mainWindow?.hide()
  } else {
    mainWindow?.close()
  }
})

// Restart goes through the normal close path: the unsaved-drafts gate
// gets its say, and will-quit stops the run processes (a bare
// relaunch+exit(0) bypassed both). The relaunch itself is scheduled in
// will-quit, so an aborted quit does not leave a pending relaunch behind.
let relaunchOnQuit = false
ipcMain.on('restart-app', () => {
  relaunchOnQuit = true
  if (mainWindow) {
    mainWindow.close()
  } else {
    app.quit()
  }
})

// Check for updates
ipcMain.handle('check-for-updates', async () => {
  return { updateAvailable: false, version: app.getVersion() }
})

// Get app version
ipcMain.handle('get-app-version', () => {
  return app.getVersion()
})

// Dialogs
ipcMain.handle('show-save-dialog', async (_, options) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { canceled: true }
  if (!isRecord(options)) return { canceled: true }
  const result = await dialog.showSaveDialog(mainWindow, options as Electron.SaveDialogOptions)
  return result
})

ipcMain.handle('show-open-dialog', async (_, options) => {
  if (!mainWindow || mainWindow.isDestroyed()) return { canceled: true }
  if (!isRecord(options)) return { canceled: true }
  const result = await dialog.showOpenDialog(mainWindow, options as Electron.OpenDialogOptions)
  return result
})

// Save-time conflict question: the renderer's save path read the disk and
// found it newer than the draft's baseline. Native and parentless (a
// window-modal dialog on a close-prevented window was the suspected
// trigger of GNOME's "not responding" banner), so it works from any
// surface — plain Ctrl+S saves even while the chat surface is visible.
ipcMain.handle('confirm-save-conflict', async (_, fileName: unknown) => {
  if (typeof fileName !== 'string') return 'cancel'
  if (saveConflictDialogInFlight) return 'cancel'
  saveConflictDialogInFlight = true
  try {
    const { response } = await dialog.showMessageBox({
      type: 'warning',
      buttons: ['Overwrite Disk Version', 'Load Disk Version', 'Cancel'],
      // Cancel is the default: Enter must not clobber the newer disk
      // version, and Esc means "keep my draft, save nothing".
      defaultId: 2,
      cancelId: 2,
      title: 'File changed on disk',
      message: `“${fileName}” changed on disk`,
      detail:
        'The disk version is newer than the one your unsaved draft is based on (AI assistant or an external program). ' +
        'Overwriting replaces it with your draft; loading discards your draft.'
    })
    return response === 0 ? 'overwrite' : response === 1 ? 'load' : 'cancel'
  } finally {
    saveConflictDialogInFlight = false
  }
})

// Settings IPC handlers - FIXED: Proper async handlers
ipcMain.handle('get-settings', async () => {
  console.log('[IPC] get-settings called')
  return loadSettings()
})

ipcMain.handle('save-settings', async (_, settings: unknown) => {
  const sanitized = sanitizeSettings(settings)
  if (!sanitized) {
    console.log('[IPC] save-settings rejected: invalid payload')
    return { success: false, error: 'Invalid settings payload' }
  }
  // Budget overrides are stored clamped: an out-of-range L2 value saves as
  // its nearest legal value and the warning surfaces to the editor (design
  // doc 2026-11-29 §5 — never a silent fallback).
  const previousValues = resolveBudgets(loadSettings().budgets).values
  const resolved = resolveBudgets(sanitized.budgets)
  const clampedBudgets: Record<string, number | boolean> = {}
  for (const key of Object.keys(sanitized.budgets)) {
    clampedBudgets[key] = resolved.values[key]
  }
  sanitized.budgets = clampedBudgets
  if (resolved.warnings.length > 0) {
    console.warn('[Budgets]', resolved.warnings.join('; '))
    for (const warning of resolved.warnings) logService('budgets', `clamp: ${warning}`)
  }
  console.log('[IPC] save-settings called', sanitized)
  saveSettingsToFile(sanitized)

  // Lowering a disk limit below what is already on disk applies in the SAME
  // operation (RC §5/§7 point 7 — no waiting for the next sweep), and the
  // user sees what the change rotated.
  const DISK_LIMIT_KEYS = [
    'diskBounds.enabled',
    'serviceBudgetPerChatMB',
    'outMaxMB',
    'outMaxFiles',
    'snapshotsMaxMB',
    'snapshotsMaxCount',
    'toolsMaxMB',
    'toolsMaxFiles',
    'workspaceServiceBudgetMB'
  ] as const
  // Sweep cadence keys re-arm the sweep timer only: a pure cadence change
  // must not force-rotate anything (enforceAll stays gated on the
  // enforcement keys above).
  const SWEEP_CADENCE_KEYS = ['sweepIntervalMinutes', 'sweepFullWalkIntervalHours'] as const
  let diskNotice: string | null = null
  const diskLimitsChanged = DISK_LIMIT_KEYS.some(
    (key) => resolved.values[key] !== previousValues[key]
  )
  const sweepCadenceChanged = SWEEP_CADENCE_KEYS.some(
    (key) => resolved.values[key] !== previousValues[key]
  )
  if (diskLimitsChanged) {
    try {
      const removed = getDiskWatchdog().enforceAll()
      if (removed > 0) {
        diskNotice = `Disk limits changed — rotated ${String(removed)} service file(s) to fit the new budgets.`
        logService('disk', diskNotice)
      }
    } catch {
      // workspace unset — nothing to enforce
    }
  }
  if (diskLimitsChanged || sweepCadenceChanged) {
    scheduleSweeps()
  }

  // Apply settings that need immediate effect
  if (mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.session.setSpellCheckerEnabled(sanitized.spellCheck)
    mainWindow.webContents.send('settings-changed', sanitized)
  }
  return { success: true, warnings: resolved.warnings, diskNotice }
})

// The budget registry surface for the L2 editor (design doc §8): the
// parameter table, the effective values (L0 defaults + L1 overrides) and
// every clamp/fix applied while resolving — the editor shows them inline.
ipcMain.handle('get-budgets', async () => {
  const resolved = resolveBudgets(loadSettings().budgets)
  if (resolved.warnings.length > 0) {
    console.warn('[Budgets]', resolved.warnings.join('; '))
  }
  return { params: BUDGET_PARAMS, values: resolved.values, warnings: resolved.warnings }
})

// Clear data handlers
ipcMain.handle('clear-data', async (_, type: 'all' | 'cache' | 'history' | 'cookies') => {
  console.log('[IPC] clear-data called', type)
  if (type !== 'all' && type !== 'cache' && type !== 'history' && type !== 'cookies') {
    return { success: false, error: 'Invalid clear-data type' }
  }
  if (!mainWindow || mainWindow.isDestroyed()) return { success: false, error: 'No window' }

  const ses = mainWindow.webContents.session

  try {
    switch (type) {
      case 'cache':
        await ses.clearCache()
        await ses.clearCodeCaches({})
        break
      case 'cookies':
        await ses.clearStorageData({ storages: ['cookies', 'localstorage'] })
        break
      case 'history':
        // Clear conversations file
        try {
          const convPath = getConversationsPath()
          if (fs.existsSync(convPath)) {
            fs.unlinkSync(convPath)
          }
        } catch (error) {
          console.error('Failed to clear conversations:', error)
        }
        await ses.clearStorageData({ storages: ['indexdb'] })
        break
      case 'all':
        await ses.clearStorageData()
        await ses.clearCache()
        await ses.clearCodeCaches({})
        await ses.clearAuthCache()
        oauthLogout()
        // Clear settings
        try {
          const settingsPath = getSettingsPath()
          if (fs.existsSync(settingsPath)) {
            fs.unlinkSync(settingsPath)
          }
          const convPath = getConversationsPath()
          if (fs.existsSync(convPath)) {
            fs.unlinkSync(convPath)
          }
        } catch (error) {
          console.error('Failed to clear files:', error)
        }
        break
    }
    return { success: true }
  } catch (error) {
    console.error('Error clearing data:', error)
    return { success: false, error: String(error) }
  }
})

// Conversation export/import
ipcMain.handle('export-conversations', async () => {
  try {
    const convPath = getConversationsPath()
    if (!fs.existsSync(convPath)) return []
    const data = fs.readFileSync(convPath, 'utf-8')
    return JSON.parse(data)
  } catch {
    return []
  }
})

ipcMain.handle('import-conversations', async (_, data: unknown) => {
  if (!Array.isArray(data) || data.some((item) => !isRecord(item))) {
    return { success: false, error: 'Invalid conversations payload' }
  }
  try {
    fs.writeFileSync(getConversationsPath(), JSON.stringify(data, null, 2), 'utf-8')
    return { success: true }
  } catch (error) {
    console.error('[IPC] import-conversations failed:', error)
    return { success: false, error: (error as Error).message }
  }
})

// --- Chat tooling state (design doc 2026-11-28 §4; 3.10.1) -------------------
// The kernel jail is probed once: tool `run` is a safe refusal without it,
// never a degraded unjailed execution.
const jailUsable = bwrapUsable()
// Constant measurement of the six tool schemas for the context gate.
const TOOLING_SCHEMAS_CHARS = measureToolSchemasChars()

// Context calibration (design doc 2026-11-29 §4.1): sliding chars-per-token
// in memory + userData — never an L1 budget override. Lazily loaded (userData
// paths resolve at use time, not at module import).
let contextCalibrator: ContextCalibrator | null = null
function getContextCalibrator(): ContextCalibrator {
  if (contextCalibrator) return contextCalibrator
  let initial = 4
  try {
    const raw = fs.readFileSync(userDataFile('tooling-calibration.json'), 'utf8')
    const parsed: unknown = JSON.parse(raw)
    if (isRecord(parsed) && typeof parsed.charsPerToken === 'number') {
      initial = parsed.charsPerToken
    }
  } catch {
    // no calibration yet — the default coefficient stands
  }
  contextCalibrator = new ContextCalibrator(initial)
  return contextCalibrator
}
function persistContextCalibration(coefficient: number): void {
  try {
    fs.writeFileSync(
      userDataFile('tooling-calibration.json'),
      JSON.stringify({ charsPerToken: coefficient }),
      'utf8'
    )
  } catch {
    // best effort — the next observation re-establishes the value
  }
}

// --- Resource-control runtime (design doc 2026-11-29 §5/§6.1/§7; 3.10.2) ---
// The service log: every resource event lands here (stream starts,
// refusals, rotation, process actions, budget clamps) — never console-only.
let serviceLog: LogSink | null = null
let serviceLogLimitsKey = ''
function logService(category: string, message: string): void {
  try {
    const values = resolveBudgets(loadSettings().budgets).values
    const limits = {
      maxBytes: (values['logMaxMB'] as number) * 1024 * 1024,
      keepFiles: values['logKeepFiles'] as number
    }
    const key = `${String(limits.maxBytes)}/${String(limits.keepFiles)}`
    if (!serviceLog) {
      serviceLog = createLogSink(userDataFile('service.log'), limits)
    } else if (key !== serviceLogLimitsKey) {
      serviceLog.setLimits(limits)
    }
    serviceLogLimitsKey = key
    serviceLog.log(category, message)
  } catch {
    // the sink itself never throws — this guards the settings read
  }
}

function diskBudgetValues(): DiskBudgetValues {
  const v = resolveBudgets(loadSettings().budgets).values
  return {
    diskBoundsEnabled: v['diskBounds.enabled'] as boolean,
    serviceBudgetPerChatMB: v['serviceBudgetPerChatMB'] as number,
    outMaxMB: v['outMaxMB'] as number,
    outMaxFiles: v['outMaxFiles'] as number,
    outTTLDays: v['outTTLDays'] as number,
    snapshotsMaxMB: v['snapshotsMaxMB'] as number,
    snapshotsMaxCount: v['snapshotsMaxCount'] as number,
    toolsMaxMB: v['toolsMaxMB'] as number,
    toolsMaxFiles: v['toolsMaxFiles'] as number,
    workspaceServiceBudgetMB: v['workspaceServiceBudgetMB'] as number,
    sweepReapTempHours: v['sweepReapTempHours'] as number,
    youngFileProtectionMinutes: v['youngFileProtectionMinutes'] as number
  }
}

// The disk watchdog owns the service-layer counters/enforcement; it is
// unusable until a workspace root exists (every call site guards).
let diskWatchdog: DiskWatchdog | null = null
function getDiskWatchdog(): DiskWatchdog {
  if (!diskWatchdog) {
    diskWatchdog = new DiskWatchdog({
      workspaceRoot: () => getWorkspaceRoot(), // throws while unset
      budgets: diskBudgetValues,
      tempDir: app.getPath('temp'),
      onEvent: (event) => logService(event.kind, event.detail)
    })
  }
  return diskWatchdog
}

// The unified process registry (tool `run` + run panel).
let procRegistry: ProcRegistry | null = null
function getProcRegistry(): ProcRegistry {
  if (!procRegistry) {
    procRegistry = createProcRegistry({
      pidfilePath: userDataFile('process-registry.json'),
      graceMs: () =>
        (resolveBudgets(loadSettings().budgets).values['orphanProcessGraceMin'] as number) * 60_000,
      log: logService
    })
  }
  return procRegistry
}

// --- Sweeps (RC §5): the app's only periodic work ---------------------------
let sweepTimer: NodeJS.Timeout | null = null
let lastFullWalkAt = 0
// Whether a full walk has materialized the counters yet. Stays false when
// the workspace root was unset at startup, so the sweep tick takes the
// first full walk as soon as the root resolves instead of waiting out the
// full-walk cadence with zero counters.
let fullWalkDone = false

function runFullWalk(): void {
  try {
    const { orphans } = getDiskWatchdog().fullWalk()
    fullWalkDone = true
    if (orphans.length > 0) {
      logService(
        'disk',
        `orphan chat directories (no conversation behind them): ${orphans.join(', ')}`
      )
    }
    getProcRegistry().reapStrays()
  } catch {
    // workspace unset — nothing to walk yet
  }
}

// A missed tick (sleep, suspended laptop) degrades to a full walk — the
// catch-up rule of RC §11.
function scheduleSweeps(): void {
  if (sweepTimer) clearInterval(sweepTimer)
  const values = resolveBudgets(loadSettings().budgets).values
  const tickMs = (values['sweepIntervalMinutes'] as number) * 60_000
  const fullMs = (values['sweepFullWalkIntervalHours'] as number) * 3600_000
  let lastTickAt = Date.now()
  lastFullWalkAt = Date.now()
  sweepTimer = setInterval(() => {
    const nowMs = Date.now()
    const missed = nowMs - lastTickAt > tickMs * 1.5
    lastTickAt = nowMs
    if (nowMs - lastFullWalkAt >= fullMs || missed) {
      lastFullWalkAt = nowMs
      runFullWalk()
      return
    }
    if (!fullWalkDone) {
      // Workspace root set after startup (or never walked): give the new
      // root its first walk on this tick rather than after the cadence.
      lastFullWalkAt = nowMs
      runFullWalk()
      return
    }
    try {
      getDiskWatchdog().sweepTick()
    } catch {
      // workspace unset
    }
  }, tickMs)
}

// `.rules.md` enters the system layer fresh on EVERY request (design doc
// 2026-11-28 §5): main re-reads it per request; over `rulesMaxBytes` the head
// is taken with an explicit truncation marker (design doc 2026-11-29 §4.2).
// The file itself is never touched — it is the user's artifact.
function applyChatRules(
  body: Record<string, unknown>,
  chatDir: string,
  rulesMaxBytes: number
): void {
  let content: string
  try {
    content = readTextFile(chatDir, '.rules.md')
  } catch {
    return // no chat directory or no rules file — no note
  }
  const truncated = content.length > rulesMaxBytes
  const rulesText = truncated
    ? `${content.slice(0, rulesMaxBytes)}\n[rules truncated to ${String(rulesMaxBytes)} chars]`
    : content
  const note = `\n\n## Chat rules (.rules.md)\n${rulesText}`
  const messages = body.messages
  if (!Array.isArray(messages)) return
  if (messages.length > 0) {
    const first = messages[0]
    if (isRecord(first) && first.role === 'system' && typeof first.content === 'string') {
      first.content += note
      return
    }
  }
  messages.unshift({ role: 'system', content: `## Chat rules (.rules.md)\n${rulesText}` })
}

// The [app state] block joins EVERY request fresh from disk (design doc
// 2026-12-05 §6 F1/F2): date + top-level snapshot, appended as the last
// message. Collected through the workspace gateway (one readdir of the top
// level, never a recursive walk — Q1); a missing chat directory is a named
// state, not an error. Skipped on a resumed turn for the same reason as the
// rules note: the parked wire state already carries the block from the
// turn's start.
function applyStateSnapshot(
  body: Record<string, unknown>,
  chatDir: string,
  maxEntries: number
): void {
  const now = new Date()
  const dateLocal = now.toLocaleDateString('en-CA')
  const timeZone = Intl.DateTimeFormat().resolvedOptions().timeZone
  let state: DirectoryState
  try {
    state = {
      kind: 'present',
      entries: listEntries(chatDir, '.'),
      hidden: listDotEntries(chatDir, '.')
    }
  } catch {
    state = { kind: 'missing' }
  }
  appendStateBlock(body, buildStateBlock({ dateLocal, timeZone, state, maxEntries }))
}

function toolingBudgets(values: Record<string, number | boolean>): ToolingBudgets {
  const n = (key: string): number => values[key] as number
  const rangeMax = (key: string): number => BUDGET_PARAMS.find((p) => p.name === key)?.max ?? 0
  return {
    readMaxBytes: n('readMaxBytes'),
    searchMaxResultBytes: n('searchMaxResultBytes'),
    messageMaxChars: n('messageMaxChars'),
    runDefaultTimeoutSec: n('runDefaultTimeoutSec'),
    runTimeoutMaxSec: rangeMax('runDefaultTimeoutSec'),
    runMaxOutputBytes: n('runMaxOutputBytes'),
    turnMaxIterations: n('turnMaxIterations'),
    outMaxFiles: n('outMaxFiles'),
    outMaxMB: n('outMaxMB'),
    outTTLDays: n('outTTLDays'),
    youngFileProtectionMinutes: n('youngFileProtectionMinutes'),
    journalTailBytes: n('journalTailBytes')
  }
}

// --- Streaming chat completions ---------------------------------------------
// The receive half of the offline chat's send queue: hard-coded to POST
// /chat/completions with stream:true forced. Every offline chat carries the
// six tools (capability is derived from the chat↔directory binding, no
// markers): main runs the tool-calling agent loop (tooling.ts) — tool rounds
// are consumed internally (any content a tool round carries still streams
// live — it is real model output) and the final content round streams as
// ordinary deltas, so the renderer's per-chat queue sees one ordinary
// (slower) streaming request.
const STREAM_REQUEST_ID_MAX_LENGTH = 100
// The SSE stall budget is the named registry parameter streamStallTimeoutSec
// (resolved per stream below) — not a module constant.
// Tooling buffer push (the renderer's unsaved drafts at stream start): the
// renderer applies the same caps when building the payload — keep in sync
// with TOOLING_BUFFER_* in src/renderer/src/utils/askAiTrigger.ts.
const TOOLING_BUFFER_MAX_ENTRIES = 64
const TOOLING_BUFFER_MAX_CHARS = 64 * 1024
const TOOLING_BUFFER_KEY_MAX_CHARS = 512
// The turn deadline is checked against the monotonic clock; a wall-clock
// timer can only fire early (NTP step-back), so it re-arms at this
// granularity instead of overshooting the budget.
const DEADLINE_RECHECK_MS = 60_000

interface ActiveChatStream {
  controller: AbortController
  idleTimer: NodeJS.Timeout | null
  idleTimedOut: boolean
  deadlineTimer: NodeJS.Timeout | null
  deadlineTimedOut: boolean
  // Turn steering (design doc 2026-11-29 §6.2): correction blocks pushed by
  // the renderer while this turn runs. Consumed at the agent loop's
  // tool-call boundaries; leftover blocks die with the stream (the renderer
  // re-queues them by the steerConsumed count in the done event).
  steerBlocks: string[]
  steerConsumedBlocks: number
}

const activeChatStreams = new Map<string, ActiveChatStream>()

function abortAllChatStreams(): void {
  for (const stream of activeChatStreams.values()) {
    stream.controller.abort()
  }
}

async function runChatStream(
  sender: Electron.WebContents,
  requestId: string,
  body: Record<string, unknown>,
  tooling: {
    chatId: string
    chatDir: string
    buffers: Map<string, string>
    budgets: ToolingBudgets
    turnUserText: string
    stallTimeoutSec: number
    turnDeadlineSec: number
  }
): Promise<void> {
  const stream: ActiveChatStream = {
    controller: new AbortController(),
    idleTimer: null,
    idleTimedOut: false,
    deadlineTimer: null,
    deadlineTimedOut: false,
    steerBlocks: [],
    steerConsumedBlocks: 0
  }
  activeChatStreams.set(requestId, stream)
  logService(
    'stream',
    `start chat=${tooling.chatId} model=${String(body.model)} requestId=${requestId}`
  )

  const sendEvent = (payload: Record<string, unknown>): void => {
    if (!sender.isDestroyed()) {
      sender.send('kimi-api-stream-event', { requestId, ...payload })
    }
  }
  const clearIdle = (): void => {
    if (stream.idleTimer) {
      clearTimeout(stream.idleTimer)
      stream.idleTimer = null
    }
  }
  const armIdle = (): void => {
    clearIdle()
    stream.idleTimer = setTimeout(
      () => {
        stream.idleTimedOut = true
        stream.controller.abort()
      },
      Math.max(1, tooling.stallTimeoutSec) * 1000
    )
  }
  // The absolute turn deadline by the monotonic clock (RC §6.1): the timer
  // re-checks hrtime instead of trusting the wall-clock duration, and the
  // abort kills the turn's processes through the registry before settling.
  const startedMono = process.hrtime.bigint()
  const deadlineMs = Math.max(1, tooling.turnDeadlineSec) * 1000
  const clearDeadline = (): void => {
    if (stream.deadlineTimer) {
      clearTimeout(stream.deadlineTimer)
      stream.deadlineTimer = null
    }
  }
  const armDeadline = (): void => {
    clearDeadline()
    const elapsedMs = Number(process.hrtime.bigint() - startedMono) / 1e6
    const remaining = deadlineMs - elapsedMs
    if (remaining <= 0) {
      stream.deadlineTimedOut = true
      logService(
        'stream',
        `turn deadline reached (turnMaxDurationSec=${String(tooling.turnDeadlineSec)}) chat=${tooling.chatId}`
      )
      getProcRegistry().killByTurn(requestId, 'turn deadline')
      stream.controller.abort()
      return
    }
    stream.deadlineTimer = setTimeout(armDeadline, Math.min(remaining, DEADLINE_RECHECK_MS))
  }
  // A destroyed renderer (crash, window close) must not leave the fetch
  // running (tokens cost quota). A plain reload is not covered — 'destroyed'
  // does not fire on webContents.reload(); there the stream runs out with
  // its events dropped by the reloaded renderer's requestId guard.
  const onSenderDestroyed = (): void => stream.controller.abort()
  sender.once('destroyed', onSenderDestroyed)

  // Set once the first request is actually on the wire: an abort before
  // this point delivered nothing, and the renderer must not mark the sent
  // messages delivered (they stay queued for the next send).
  let requestDispatched = false

  // The OAuth refresh awaits take no abort signal (and the refresh fetch has
  // no timeout of its own): race them against the abort so stop/idle/quit
  // take effect promptly. A detached refresh settling later is harmless — it
  // persists the rotated token pair, and Promise.race keeps its rejection
  // handled.
  const abortRace = new Promise<never>((_, reject) => {
    if (stream.controller.signal.aborted) {
      reject(new Error('The operation was aborted'))
      return
    }
    stream.controller.signal.addEventListener(
      'abort',
      () => reject(new Error('The operation was aborted')),
      { once: true }
    )
  })

  // The last round's usage feeds the calibrator: the final round carries
  // the fullest context of the turn, and the usage chunk that follows it
  // prices exactly that round's measured chars (design doc 2026-11-29
  // §4.1).
  let lastRequestChars = 0
  let lastUsagePromptTokens: number | null = null

  // One streamed round: fetch with a single 401-refresh retry, SSE parsing,
  // content deltas forwarded live, tool_calls deltas assembled. Throws on
  // any failure — the outer catch maps aborts and errors to their events.
  const streamRound = async (roundBody: Record<string, unknown>): Promise<StreamedRound> => {
    lastRequestChars = countContextChars(roundBody.messages as unknown[]) + TOOLING_SCHEMAS_CHARS
    let accessToken = await Promise.race([ensureFreshAccessToken(), abortRace])
    if (!accessToken) throw new Error('Not logged in to Kimi account')
    const doFetch = (): Promise<Response> =>
      fetch(`${CODING_API_BASE}/chat/completions`, {
        method: 'POST',
        headers: {
          Authorization: `Bearer ${accessToken}`,
          'Content-Type': 'application/json'
        },
        body: JSON.stringify({ ...roundBody, stream: true }),
        signal: stream.controller.signal
      })

    if (!requestDispatched) {
      // Set only if the request can actually go on the wire: an abort that
      // landed during the token refresh makes fetch reject with no network
      // I/O, and the renderer must not mark the sent messages delivered.
      requestDispatched = !stream.controller.signal.aborted
    }
    let response = await doFetch()
    if (response.status === 401) {
      // Release the first response's socket before retrying.
      await response.body?.cancel().catch(() => {})
      accessToken = await Promise.race([forceRefreshAccessToken(), abortRace])
      if (!accessToken) throw new Error('Session expired, please log in again')
      response = await doFetch()
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as {
        error?: { message?: string }
      } | null
      throw new Error(data?.error?.message || `HTTP ${response.status}`)
    }
    if (!response.body) throw new Error('Empty response body')

    const parser = createSseParser()
    const reader = response.body.getReader()
    const decoder = new TextDecoder()
    let content = ''
    const toolCallDeltas: unknown[] = []
    let sawDone = false
    let sawFinish = false
    let finishReason: string | null = null
    const handleEvents = (events: { data: string }[]): void => {
      for (const event of events) {
        const classified = classifyStreamEvent(event.data)
        switch (classified.kind) {
          case 'content':
            content += classified.text
            sendEvent({ type: 'delta', content: classified.text })
            break
          case 'error':
            throw new Error(classified.message)
          case 'toolCalls':
            // A delta may carry content alongside the calls (lossless
            // classification): forward it like any other content.
            if (classified.content !== undefined) {
              content += classified.content
              sendEvent({ type: 'delta', content: classified.content })
            }
            toolCallDeltas.push(...classified.calls)
            break
          case 'done':
            sawDone = true
            break
          case 'finish':
            sawFinish = true
            finishReason = classified.reason
            break
          case 'usage':
            lastUsagePromptTokens = classified.promptTokens
            break
          case 'reasoning':
          case 'ignore':
            break
        }
      }
    }

    try {
      for (;;) {
        const { done, value } = await reader.read()
        if (done) break
        armIdle()
        handleEvents(parser.feed(decoder.decode(value, { stream: true })))
        if (sawDone) break
      }
      // [DONE] is the terminator: cancel the tail instead of reading to EOF.
      await reader.cancel().catch(() => {})
      // Flush the decoder's partial multibyte char, then the parser's tail.
      handleEvents(parser.feed(decoder.decode()))
      handleEvents(parser.end())
    } catch (error) {
      // A failed round must not leave the connection downloading unread.
      await reader.cancel().catch(() => {})
      throw error
    }
    // A clean EOF without [DONE] or a finish_reason means the connection
    // dropped mid-reply: fail the round (the message stays queued for a
    // retry) instead of persisting a truncated reply as complete.
    if (!sawDone && !sawFinish) throw new Error('The stream ended unexpectedly')
    return { content, toolCalls: assembleToolCalls(toolCallDeltas), finishReason }
  }

  try {
    // The idle budget covers connect/first-byte too, not just the body
    // phase; the turn deadline runs beside it from the same start point.
    armIdle()
    armDeadline()
    const chatId = tooling.chatId
    const chatDir = tooling.chatDir
    // Buffer keys and tool paths canonicalize through the same lexical
    // guard, so './src/x.go' and 'src/x.go' hit the same buffer entry.
    // Tool `run` registry identity: the pid arrives with the spawn, the
    // slot releases when the run settles (refusals never spawn, so no
    // pairing leak is possible).
    let toolRunPid: number | null = null
    const deps: ToolingDeps = {
      chatDir,
      buffers: tooling.buffers,
      getLastRun: () => {
        const ring = lastRunByChat.get(chatId)
        return ring && ring.length > 0 ? ring[ring.length - 1] : null
      },
      skillDocument: TOOLING_SKILL,
      budgets: tooling.budgets,
      jailUsable,
      turnUserText: tooling.turnUserText,
      onArtifactWritten: (rel) => {
        // The editor reconciles the open file conflict-aware on this
        // event: a clean buffer reloads; a diverged draft raises the
        // conflict banner.
        if (!sender.isDestroyed()) {
          sender.send('tooling-artifact-written', { chatId, path: rel })
        }
        // The `write` tool lands here without passing the fs-write IPC, so
        // nothing else marks the chat dirty: without this the pre-write
        // quota (checkInitiatedWrite) reads the counter cache as of the
        // last sweep — an over-cap .tools/ layer would keep accepting
        // writes on a long-lived chat.
        try {
          getDiskWatchdog().noteWrite(chatId)
        } catch {
          // workspace unset
        }
      },
      // Tool `run` results join the same per-chat journal the run console
      // tees into, so get_run_output sees both sources.
      recordRun: (run) => {
        pushRunRecord(chatId, run)
        pinJournalPointer(chatId, chatDir, run.outputPointer ?? null)
      },
      // Pre-write quota for initiated `.tools/` writes (RC §5): refuse
      // before the write when the layer or the chat budget would break.
      checkServiceWrite: (rel, sizeBytes) => {
        void rel
        try {
          return getDiskWatchdog().checkInitiatedWrite(chatId, sizeBytes)
        } catch {
          return null // workspace unset — nothing to quota against
        }
      },
      // Pointer contract on `.out/` reads: rotated-away or externally
      // modified backing files fail structurally.
      verifyOutPointer: (rel) => {
        try {
          const verdict = getDiskWatchdog().verifyPointer(chatId, rel)
          return verdict.ok ? null : verdict.reason
        } catch {
          return null
        }
      },
      // One global concurrency pool for the tool `run` and the run panel.
      runGate: () => {
        const values = resolveBudgets(loadSettings().budgets).values
        return getProcRegistry().canStart(values['runMaxConcurrentGlobal'] as number)
      },
      onRunSpawned: (pid) => {
        toolRunPid = pid
        getProcRegistry().register({
          id: `tool-${String(pid)}`,
          pid,
          startTicks: null,
          chatId,
          turnId: requestId,
          command: '<tool run in flight>',
          source: 'tool',
          startedAt: Date.now(),
          kill: () => killProcessGroup(pid)
        })
      },
      onRunFinished: () => {
        if (toolRunPid !== null) getProcRegistry().unregister(`tool-${String(toolRunPid)}`)
        toolRunPid = null
        // The offload inside the run wrote machine files: keep the
        // watchdog's counters and the chat's budgets honest in the same
        // beat (the layer itself was rotated by the offload).
        try {
          getDiskWatchdog().noteWrite(chatId)
          getDiskWatchdog().enforceChat(chatId)
        } catch {
          // workspace unset
        }
      },
      // One [tool] line per dispatch (RC §7 observability): chat, tool, key
      // argument, outcome with the reason, duration, result size — never
      // file contents or command output.
      logTool: (entry) => {
        const arg = entry.arg === '-' ? '' : ` ${entry.arg}`
        const detail = entry.detail !== undefined ? `: ${entry.detail}` : ''
        logService(
          'tool',
          `chat=${chatId} ${entry.name}${arg} → ${entry.outcome}${detail} (${String(entry.durationMs)}ms, ${String(entry.resultBytes)}B)`
        )
      }
    }
    let toolCallsSeen = 0
    const roundWithProgress: StreamRoundFn = async (roundBody) => {
      const round = await streamRound(roundBody)
      if (round.toolCalls.length > 0) {
        // Live turn-weight indication (RC §9 minimal): the header shows the
        // running tool-call count while the turn works.
        toolCallsSeen += round.toolCalls.length
        sendEvent({ type: 'progress', toolCalls: toolCallsSeen })
      }
      return round
    }
    const loopResult = await toolAgentLoop(
      roundWithProgress,
      deps,
      body.model as string,
      body.messages as unknown[],
      {
        // Tool-call boundary: merge EVERY block pushed since the last
        // boundary into one insertion (≤1 per boundary by construction) and
        // count the renderer's blocks — the renderer settles delivery by
        // that count.
        takeSteering: () => {
          if (stream.steerBlocks.length === 0) return null
          const merged = stream.steerBlocks.join('\n\n')
          stream.steerConsumedBlocks += stream.steerBlocks.length
          stream.steerBlocks.length = 0
          return merged
        }
      }
    )
    if (lastUsagePromptTokens !== null && lastRequestChars > 0) {
      const coefficient = getContextCalibrator().observe(lastRequestChars, lastUsagePromptTokens)
      persistContextCalibration(coefficient)
    }
    if (loopResult.kind === 'capped') {
      // Iteration-budget pause (design doc §6): park the wire state for a
      // continuation and tell the renderer — NOT an error; the partial
      // reply and the delivered messages settle like a stopped turn's.
      pausedLoops.set(chatId, {
        convo: loopResult.convo,
        model: body.model as string,
        turnUserText: tooling.turnUserText
      })
      logService(
        'stream',
        `paused chat=${chatId}: iteration budget (${String(loopResult.iterations)}) reached`
      )
      sendEvent({
        type: 'paused',
        iterations: loopResult.iterations,
        // Consumed steering must settle exactly like on done — otherwise
        // the renderer re-queues blocks the model already saw.
        steerConsumed: stream.steerConsumedBlocks
      })
    } else {
      sendEvent({ type: 'done', aborted: false, steerConsumed: stream.steerConsumedBlocks })
    }
  } catch (error) {
    if (stream.controller.signal.aborted) {
      // Whatever the abort's reason, the turn's processes die with it
      // (RC §6.1: interruption/end kills the tree).
      getProcRegistry().killByTurn(requestId, 'stream aborted')
      if (stream.idleTimedOut) {
        sendEvent({
          type: 'error',
          message: `The stream stalled (no data for ${String(tooling.stallTimeoutSec)} s — the streamStallTimeoutSec budget)`
        })
      } else if (stream.deadlineTimedOut) {
        sendEvent({
          type: 'error',
          message: `The turn exceeded its time budget (turnMaxDurationSec=${String(tooling.turnDeadlineSec)} s) and was interrupted. Re-send to continue.`
        })
      } else {
        sendEvent({
          type: 'done',
          aborted: true,
          dispatched: requestDispatched,
          // Blocks inserted before the abort DID reach the model — the
          // renderer settles them by this count like any other outcome.
          steerConsumed: stream.steerConsumedBlocks
        })
      }
    } else {
      logService('stream', `error chat=${tooling.chatId}: ${(error as Error).message}`)
      sendEvent({ type: 'error', message: (error as Error).message })
    }
  } finally {
    clearIdle()
    clearDeadline()
    sender.removeListener('destroyed', onSenderDestroyed)
    activeChatStreams.delete(requestId)
  }
}

// Parked turn state for the iteration-budget pause (design doc 2026-11-29
// §6): the full wire convo of a capped turn, kept for a continuation.
// Session-only (like the run journal): an app restart forfeits the
// continuation — the persisted partial reply stays. One entry per chat.
// Dismissing the renderer's offer clears only that offer — no IPC reaches
// back here — so the entry stays parked until the next fresh start in this
// chat or the app's quit; it is unreachable (the renderer holds the only
// resume trigger) and session-only by design.
const pausedLoops = new Map<string, { convo: unknown[]; model: string; turnUserText: string }>()

ipcMain.handle('kimi-api-stream-start', async (event, payload: unknown) => {
  if (!isRecord(payload)) {
    return { success: false, error: 'Invalid stream payload' }
  }
  if (payload.resume !== undefined && typeof payload.resume !== 'boolean') {
    return { success: false, error: 'Invalid stream payload' }
  }
  const requestId = payload.requestId
  if (
    typeof requestId !== 'string' ||
    requestId.length === 0 ||
    requestId.length > STREAM_REQUEST_ID_MAX_LENGTH
  ) {
    return { success: false, error: 'Invalid stream request id' }
  }
  if (!isRecord(payload.body)) {
    return { success: false, error: 'Invalid stream body' }
  }
  // Chat tooling: every offline chat carries the six tools (design doc
  // 2026-11-28 §2/§4). chatId is validated and every tool path is confined
  // to that chat directory.
  if (typeof payload.body.model !== 'string' || !Array.isArray(payload.body.messages)) {
    return { success: false, error: 'Invalid chat body' }
  }
  if (!isRecord(payload.tooling) || typeof payload.tooling.chatId !== 'string') {
    return { success: false, error: 'Invalid tooling payload' }
  }
  const budgetValues = resolveBudgets(loadSettings().budgets).values
  let tooling: {
    chatId: string
    chatDir: string
    buffers: Map<string, string>
    budgets: ToolingBudgets
    turnUserText: string
    stallTimeoutSec: number
    turnDeadlineSec: number
  }
  try {
    const chatId = payload.tooling.chatId
    const chatDir = resolveChatDir(getWorkspaceRoot(), chatId)
    // A continuation (design doc §6 pause): the wire state parked at the
    // iteration cap replaces the body — the renderer never sees tool
    // messages, so it cannot rebuild them. The parked entry is consumed by
    // the resume (a new cap re-parks it; a context-gate refusal below
    // re-parks it untouched); a fresh turn forks the history and drops the
    // parked state.
    let pausedTurnUserText: string | null = null
    // The consumed parked entry, kept for the context-gate refusal below:
    // a refused resume re-parks it instead of forfeiting the continuation.
    let resumeEntry: { convo: unknown[]; model: string; turnUserText: string } | null = null
    if (payload.resume === true) {
      const paused = pausedLoops.get(chatId)
      if (!paused) {
        return {
          success: false,
          code: 'no_paused_turn',
          error:
            'The paused turn is no longer available (the app restarted or a newer turn ran) — re-send your message to start a fresh turn.'
        }
      }
      pausedLoops.delete(chatId)
      resumeEntry = paused
      pausedTurnUserText = applyResumeStart(
        payload.body as { model: unknown; messages: unknown },
        paused
      )
      logService('stream', `resume chat=${chatId}: continuing the parked turn`)
    } else {
      pausedLoops.delete(chatId)
    }
    // `.rules.md` joins the system layer per request, fresh from disk. A
    // resumed turn skips this: its parked wire state already carries the
    // rules note from the turn's start, and the note is appended to the
    // system message (not replaced) — re-applying would duplicate it.
    if (pausedTurnUserText === null) {
      applyChatRules(payload.body, chatDir, budgetValues['rulesMaxBytes'] as number)
      applyStateSnapshot(payload.body, chatDir, budgetValues['stateSnapshotMaxEntries'] as number)
    }
    // Interim context gate (design doc 2026-11-29 §10 T1): the assembled
    // request is measured BEFORE anything is dispatched; at ≥ the named
    // char budget the send is refused with the named state and its paths.
    const gate = gateContext({
      messagesChars: countContextChars(payload.body.messages as unknown[]),
      toolSchemasChars: TOOLING_SCHEMAS_CHARS,
      budgetChars: budgetValues['contextBudgetChars'] as number
    })
    if (!gate.ok) {
      const estimated = estimateTokens(gate.usedChars, getContextCalibrator().charsPerToken)
      logService(
        'context',
        `gate refusal chat=${String(payload.tooling.chatId)}: ${String(gate.usedChars)}/${String(gate.budgetChars)} chars (≈${String(estimated)} tokens)`
      )
      // A refused resume does not forfeit the continuation: the parked
      // entry goes back, so raising the context budget and pressing
      // Continue again still works (the renderer's offer stays valid).
      if (resumeEntry) {
        pausedLoops.set(chatId, resumeEntry)
      }
      return {
        success: false,
        code: 'context_exceeded',
        error:
          `This conversation no longer fits the model's context window (≈${estimated.toLocaleString('en-US')} estimated tokens, ` +
          `${gate.usedChars.toLocaleString('en-US')} of ${gate.budgetChars.toLocaleString('en-US')} characters). ` +
          `Start a new chat — the ✨ button can carry the task over — export the transcript, or delete some of your messages.` +
          (resumeEntry
            ? ' The paused turn is still parked — raise the context budget in Settings and press Continue again, or dismiss the continuation.'
            : '')
      }
    }
    // The user message that started THIS turn — the deterministic gate
    // for model writes to `.rules.md` (design doc §4 write). Steering
    // blocks arrive after this snapshot; a rules change requested
    // mid-turn starts the NEXT turn with the gate open. A resumed turn
    // keeps its original anchor (it is the SAME turn).
    const turnUserText =
      pausedTurnUserText ?? turnUserTextFromBody(payload.body.messages as unknown[])
    // A missing chat directory is NOT an error: a brand-new chat gets its
    // directory on the first write (writeTextFile mkdirs), read('.')
    // answers with an empty manifest, get_run_output with "no runs".
    // The unsaved editor buffers of this chat, pushed per pass so the
    // tools read the user's current truth instead of the stale disk.
    const buffers = new Map<string, string>()
    if (payload.tooling.buffers !== undefined) {
      if (!isRecord(payload.tooling.buffers)) {
        return { success: false, error: 'Invalid tooling payload' }
      }
      const entries = Object.entries(payload.tooling.buffers)
      if (entries.length > TOOLING_BUFFER_MAX_ENTRIES) {
        return { success: false, error: 'Invalid tooling payload' }
      }
      for (const [key, value] of entries) {
        if (
          typeof value !== 'string' ||
          key.length === 0 ||
          key.length > TOOLING_BUFFER_KEY_MAX_CHARS
        ) {
          return { success: false, error: 'Invalid tooling payload' }
        }
        // An oversized draft degrades that file's reads to disk instead
        // of bricking the whole pass; a key the workspace guard refuses
        // degrades just that file too (the draft survives on the
        // renderer side).
        if (value.length > TOOLING_BUFFER_MAX_CHARS) continue
        try {
          buffers.set(canonicalWorkspaceRel(chatDir, key), value)
        } catch {
          continue
        }
      }
    }
    tooling = {
      chatId,
      chatDir,
      buffers,
      budgets: toolingBudgets(budgetValues),
      turnUserText,
      stallTimeoutSec: budgetValues['streamStallTimeoutSec'] as number,
      turnDeadlineSec: budgetValues['turnMaxDurationSec'] as number
    }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
  if (activeChatStreams.has(requestId)) {
    return { success: false, error: 'Duplicate stream request id' }
  }
  void runChatStream(event.sender, requestId, payload.body, tooling)
  return { success: true }
})

ipcMain.handle('kimi-api-stream-abort', async (_, payload: unknown) => {
  if (!isRecord(payload) || typeof payload.requestId !== 'string') {
    return { success: false, error: 'Invalid abort payload' }
  }
  activeChatStreams.get(payload.requestId)?.controller.abort()
  return { success: true }
})

// Turn steering (design doc 2026-11-29 §6.2): the renderer merges the user
// messages queued during a chat's turn into one block and pushes it here;
// the agent loop inserts it at the next tool-call boundary. Blocks pushed
// after the last boundary (or during a tool-less turn) are never consumed —
// the done event's steerConsumed count tells the renderer which blocks the
// model actually saw, and it re-queues the rest.
ipcMain.handle('kimi-api-stream-steer', async (_, payload: unknown) => {
  if (!isRecord(payload) || typeof payload.requestId !== 'string') {
    return { success: false, error: 'Invalid steer payload' }
  }
  if (typeof payload.content !== 'string' || payload.content.trim().length === 0) {
    return { success: false, error: 'Invalid steer payload' }
  }
  const stream = activeChatStreams.get(payload.requestId)
  if (!stream) {
    return { success: false, error: 'No such stream' }
  }
  // The same named cap as a user-typed message (design doc §8): an over-cap
  // block is refused outright; the renderer keeps those messages queued and
  // they ride the next turn.
  const messageMaxChars = resolveBudgets(loadSettings().budgets).values['messageMaxChars'] as number
  if (payload.content.length > messageMaxChars) {
    return { success: false, error: `Steer block exceeds messageMaxChars (${messageMaxChars})` }
  }
  stream.steerBlocks.push(payload.content)
  return { success: true }
})

// Kimi Code OAuth (Device Authorization Grant) handlers
ipcMain.handle('kimi-oauth-status', async () => {
  return getOAuthStatus()
})

ipcMain.handle('kimi-oauth-login', async () => {
  void startLogin((event) => {
    mainWindow?.webContents.send('kimi-oauth-event', event)
  })
  return { started: true }
})

ipcMain.handle('kimi-oauth-cancel', async () => {
  cancelOngoingLogin()
  return { success: true }
})

ipcMain.handle('kimi-oauth-logout', async () => {
  oauthLogout()
  return { success: true }
})

ipcMain.handle('kimi-oauth-select-model', async (_, modelId: string) => {
  if (typeof modelId !== 'string' || modelId.length === 0) {
    return { success: false, error: 'Invalid model id' }
  }
  return oauthSelectModel(modelId)
})

// Notification handler
ipcMain.handle('show-notification', (_, options: { title: string; body: string }) => {
  if (!isRecord(options) || typeof options.title !== 'string' || typeof options.body !== 'string') {
    return
  }
  if (Notification.isSupported()) {
    new Notification({
      title: options.title,
      body: options.body,
      icon: icon
    }).show()
  }
})

// Clipboard bridge: the sandboxed renderer has no Node clipboard access, so
// reads/writes go through the main process. Formats are restricted to the
// enum; callers ask for exactly one format per call.
ipcMain.handle('clipboard-read', async (_, format: unknown) => {
  if (
    typeof format !== 'string' ||
    !(CLIPBOARD_READ_FORMATS as readonly string[]).includes(format)
  ) {
    return { success: false, error: 'Invalid clipboard format' }
  }
  const value = await readClipboard(format as (typeof CLIPBOARD_READ_FORMATS)[number])
  return { success: true, value }
})

ipcMain.handle('clipboard-write', async (_, format: unknown, value: unknown) => {
  if (
    typeof format !== 'string' ||
    !(CLIPBOARD_WRITE_FORMATS as readonly string[]).includes(format)
  ) {
    return { success: false, error: 'Invalid clipboard format' }
  }
  if (typeof value !== 'string') {
    return { success: false, error: 'Invalid clipboard value' }
  }
  if (format === 'image' && !value.startsWith('data:image/')) {
    return { success: false, error: 'Image value must be a data:image/ URL' }
  }
  const CLIPBOARD_WRITE_MAX_BYTES = 64 * 1024 * 1024
  if (Buffer.byteLength(value, 'utf8') > CLIPBOARD_WRITE_MAX_BYTES) {
    return { success: false, error: 'Clipboard value too large' }
  }
  const written = writeClipboard(format as (typeof CLIPBOARD_WRITE_FORMATS)[number], value)
  if (!written) {
    return { success: false, error: 'Unsupported or invalid clipboard data' }
  }
  return { success: true }
})

// Developer tools
ipcMain.on('open-dev-tools', () => {
  mainWindow?.webContents.openDevTools()
})

/* ---------- WORKSPACE FS GATEWAY + RUN CONSOLE ---------- */

// The workspace root is a user setting; every handler refuses to work
// without it (the renderer shows a "choose folder" prompt in that state).
// Normalized once here: a hand-edited trailing slash or a relative path
// must not break the containment check downstream.
function getWorkspaceRoot(): string {
  const root = loadSettings().workspaceRoot
  if (!root) throw new Error('Workspace folder is not set')
  return resolve(root)
}

// The chat directory is exactly one level under the workspace root.
function resolveChatDir(root: string, chatId: unknown): string {
  if (
    typeof chatId !== 'string' ||
    !/^[^/\\]+$/.test(chatId) ||
    chatId === '.' ||
    chatId === '..'
  ) {
    throw new Error('Invalid chat id')
  }
  return resolveInWorkspace(root, chatId)
}

ipcMain.handle('fs-list', async (_, relDir: unknown) => {
  try {
    if (typeof relDir !== 'string') throw new Error('Invalid path')
    return { success: true, entries: listEntries(getWorkspaceRoot(), relDir) }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

ipcMain.handle('fs-list-recursive', async (_, relDir: unknown) => {
  try {
    if (typeof relDir !== 'string') throw new Error('Invalid path')
    return { success: true, files: listFilesRecursive(getWorkspaceRoot(), relDir) }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

ipcMain.handle('fs-read', async (_, relPath: unknown) => {
  try {
    if (typeof relPath !== 'string') throw new Error('Invalid path')
    return { success: true, content: readTextFile(getWorkspaceRoot(), relPath) }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

ipcMain.handle('fs-write', async (_, relPath: unknown, content: unknown) => {
  try {
    if (typeof relPath !== 'string') throw new Error('Invalid path')
    if (typeof content !== 'string') throw new Error('Invalid content')
    writeTextFile(getWorkspaceRoot(), relPath, content)
    // A user/AI write may land in a service layer (`.tools/` scripts):
    // keep the watchdog's counters honest between sweeps.
    const chatId = relPath.split('/')[0]
    try {
      getDiskWatchdog().noteWrite(chatId)
    } catch {
      // workspace unset
    }
    return { success: true }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

// --- Resource-control surfaces (design doc 2026-11-29 §9; 3.10.2) -----------

// The chat header's disk counter: service-layer bytes of one chat directory.
ipcMain.handle('fs-service-usage', async (_, chatId: unknown) => {
  try {
    if (typeof chatId !== 'string' || chatId.length === 0) throw new Error('Invalid chat id')
    const usage = getDiskWatchdog().usageForChat(chatId)
    return { success: true, bytes: usage.totalBytes }
  } catch (error) {
    // Workspace unset reads as "nothing used" — the counter shows 0.
    return { success: true, bytes: 0 }
  }
})

// The settings disk block: the workspace-wide service bytes against the
// global backstop budget, plus the filesystem's free space (RC §5
// observability). Counters are warm from the startup full walk.
ipcMain.handle('disk-status', async () => {
  try {
    const watchdog = getDiskWatchdog()
    const root = getWorkspaceRoot()
    const serviceBytes = watchdog.totalServiceBytes()
    let fsFreeBytes = 0
    try {
      const stat = fs.statfsSync(root)
      fsFreeBytes = stat.bsize * stat.bavail
    } catch {
      fsFreeBytes = 0
    }
    const values = resolveBudgets(loadSettings().budgets).values
    return {
      success: true,
      serviceBytes,
      serviceBudgetBytes: (values['workspaceServiceBudgetMB'] as number) * 1024 * 1024,
      fsFreeBytes
    }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

// The chat header's context counter: the constant tool-schema block and the
// calibrated chars-per-token coefficient — the message chars are counted in
// the renderer over the very assembly it sends.
ipcMain.handle('context-meter-info', async () => {
  return {
    success: true,
    toolSchemasChars: TOOLING_SCHEMAS_CHARS,
    charsPerToken: getContextCalibrator().charsPerToken
  }
})

// The renderer announces the conversation ids it knows (the offline DB is
// renderer-side; this is the allowed renderer→main direction). The full
// walk classifies orphan directories against this set (RC-D.14).
ipcMain.handle('tooling-announce-chats', async (_, ids: unknown) => {
  if (!Array.isArray(ids)) return { success: false, error: 'Invalid ids' }
  const set = new Set<string>()
  for (const id of ids) {
    if (typeof id === 'string' && /^[^/\\]+$/.test(id) && id !== '.' && id !== '..') set.add(id)
  }
  try {
    getDiskWatchdog().setKnownChats(set)
  } catch {
    // watchdog not constructible yet — the next announce lands
  }
  return { success: true }
})

// --- Prefix compaction (design doc 2026-11-29 §4.3; 3.10.3) -----------------
// The renderer owns the record and sends the collapsed prefix; main makes
// one non-streaming call on the same OAuth session. Failure and degenerate
// summaries refuse honestly: the prefix stays, the chat keeps working.
const COMPACT_MANIFEST_MAX_CHARS = 64 * 1024
const EXPORT_FILE_MAX_BYTES = 64 * 1024 * 1024
// A degenerate-summary floor in sync with the renderer-side check
// (contextAssembly.isDegenerateSummary) — a shorter "summary" carries no
// substance and the compact is refused.
const COMPACT_DEGENERATE_MIN_CHARS = 200

ipcMain.handle('context-compact', async (_, payload: unknown) => {
  try {
    if (!isRecord(payload)) throw new Error('Invalid payload')
    if (typeof payload.chatId !== 'string' || payload.chatId.length === 0) {
      throw new Error('Invalid chat id')
    }
    if (typeof payload.model !== 'string' || payload.model.length === 0) {
      throw new Error('Invalid model')
    }
    if (!Array.isArray(payload.prefix) || payload.prefix.length === 0) {
      throw new Error('Invalid prefix')
    }
    const prefix: Array<{ role: string; content: string }> = []
    for (const raw of payload.prefix) {
      if (
        !isRecord(raw) ||
        typeof raw.role !== 'string' ||
        typeof raw.content !== 'string' ||
        !['user', 'assistant', 'system', 'compact'].includes(raw.role)
      ) {
        throw new Error('Invalid prefix message')
      }
      prefix.push({ role: raw.role, content: raw.content })
    }
    let manifest: string | null = null
    if (payload.manifest !== undefined) {
      if (
        typeof payload.manifest !== 'string' ||
        payload.manifest.length > COMPACT_MANIFEST_MAX_CHARS
      ) {
        throw new Error('Invalid manifest')
      }
      manifest = payload.manifest
    }
    const budgetValues = resolveBudgets(loadSettings().budgets).values
    const budgetChars = budgetValues['contextBudgetChars'] as number
    const maxChars = budgetValues['contextSummaryMaxChars'] as number
    const prefixChars = prefix.reduce((sum, m) => sum + m.content.length, 0)
    if (!prefixFitsBudget(prefixChars, budgetChars)) {
      throw new Error(
        `The collapsed region (${String(prefixChars)} chars) exceeds the context budget it must fit — nothing to compact safely`
      )
    }
    const request = buildSummaryRequest(normalizePrefixForSummary(prefix), manifest, maxChars)
    const body = { model: payload.model, messages: request.messages, stream: false }

    let accessToken = await ensureFreshAccessToken()
    if (!accessToken) throw new Error('Not logged in to Kimi account')
    const doFetch = (): Promise<Response> =>
      fetch(`${CODING_API_BASE}/chat/completions`, {
        method: 'POST',
        headers: { Authorization: `Bearer ${accessToken}`, 'Content-Type': 'application/json' },
        body: JSON.stringify(body)
      })
    let response = await doFetch()
    if (response.status === 401) {
      await response.body?.cancel().catch(() => {})
      accessToken = await forceRefreshAccessToken()
      if (!accessToken) throw new Error('Session expired, please log in again')
      response = await doFetch()
    }
    if (!response.ok) {
      const data = (await response.json().catch(() => null)) as {
        error?: { message?: string }
      } | null
      throw new Error(data?.error?.message || `HTTP ${response.status}`)
    }
    const summary = extractSummary(
      await response.json(),
      (s) => s.trim().length < COMPACT_DEGENERATE_MIN_CHARS,
      maxChars
    )
    if (summary === null) {
      throw new Error(
        'The model returned an unusable summary (degenerate or exceeding contextSummaryMaxChars) — the prefix is kept; try again'
      )
    }
    logService(
      'compact',
      `chat=${payload.chatId} prefixChars=${String(prefixChars)} summaryChars=${String(summary.length)}`
    )
    return { success: true, summary }
  } catch (error) {
    logService('compact', `refused/failed: ${(error as Error).message}`)
    return { success: false, error: (error as Error).message }
  }
})

// Export to a user-chosen path (native save dialog first). The dialog is
// the authorization: any absolute path it returns is the user's choice.
ipcMain.handle('export-file', async (_, payload: unknown) => {
  try {
    if (!isRecord(payload)) throw new Error('Invalid payload')
    if (typeof payload.path !== 'string' || !isAbsolute(payload.path)) {
      throw new Error('Invalid path')
    }
    if (typeof payload.content !== 'string') throw new Error('Invalid content')
    if (Buffer.byteLength(payload.content, 'utf8') > EXPORT_FILE_MAX_BYTES) {
      throw new Error('Content too large to export')
    }
    fs.writeFileSync(payload.path, payload.content, 'utf8')
    logService('export', `wrote ${payload.path} (${String(payload.content.length)} chars)`)
    return { success: true }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

// Resolve the command for a file: built-in table < run.json (free-form input
// in the run panel is the third, later level). Placeholders are substituted
// here, in main, so the panel shows the exact command that will run.
ipcMain.handle('proc-resolve', async (_, chatId: unknown, relPath: unknown) => {
  try {
    const root = getWorkspaceRoot()
    const chatDir = resolveChatDir(root, chatId)
    if (typeof relPath !== 'string' || relPath.length === 0) throw new Error('Invalid path')
    const absFile = resolveInWorkspace(chatDir, relPath)

    let runJsonText: string | null = null
    try {
      runJsonText = readTextFile(chatDir, 'run.json')
    } catch {
      // no readable run.json — built-in table decides
    }

    const { resolved, runJsonError } = resolveRun({ relPath, runJsonText })
    if (!resolved) {
      return { success: true, resolved: null, runJsonError }
    }

    const base = basename(absFile)
    const ctx = {
      file: absFile,
      dir: dirname(absFile),
      name: base.replace(/\.[^.]+$/, ''),
      base
    }
    const spec = {
      ...resolved.spec,
      command: substitutePlaceholders(resolved.spec.command, ctx),
      ...(resolved.spec.cwd !== undefined
        ? { cwd: substitutePathPlaceholders(resolved.spec.cwd, ctx) }
        : {})
    }
    return {
      success: true,
      resolved: { ...resolved, spec },
      runJsonError
    }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

const PROC_COMMAND_MAX_LENGTH = 4000
const PROC_ENV_MAX_ENTRIES = 50
const PROC_TIMEOUT_MAX_SEC = 3600
const PROC_SOURCE_MAX_LENGTH = 32
const RUN_TAIL_MAX_CHARS = 8 * 1024

// Run journal per chat directory: a ring of the last `journalMaxRuns`
// records (RC-D.6), teed off proc-start (run console) and the tool `run`
// for get_run_output. Tails are capped; the ring bounds memory by the named
// budget. The journal is session-only (persist is T3 — a known, recorded
// gap: after a restart get_run_output answers "no runs").
const lastRunByChat = new Map<string, LastRun[]>()

function journalMaxRuns(): number {
  return resolveBudgets(loadSettings().budgets).values['journalMaxRuns'] as number
}

// Unlink a run's output spool and clear the field. Best-effort: the temp
// reaper may have beaten us to it.
function removeRunSpool(run: LastRun): void {
  if (!run.spoolPath) return
  try {
    fs.unlinkSync(run.spoolPath)
  } catch {
    // already gone (temp reaper)
  }
  run.spoolPath = undefined
}

function pushRunRecord(chatId: string, run: LastRun): void {
  const ring = lastRunByChat.get(chatId) ?? []
  ring.push(run)
  const cap = Math.max(1, journalMaxRuns())
  while (ring.length > cap) {
    // An evicted record takes its spool with it — once it leaves the ring
    // nothing can reach the file anymore. A LIVE record keeps its spool:
    // its exit may still offload the truncated output to `.out/`; the
    // unreachable file leaks to the temp reaper, the safer trade-off.
    const evicted = ring.shift()
    if (evicted && evicted.endedAt !== null) removeRunSpool(evicted)
  }
  lastRunByChat.set(chatId, ring)
}

// The journal's live output pointer becomes the chat's pinned `.out/` file
// (exempt from TTL rotation, structurally verified on reads). Registering
// the recorded size makes external modification detectable. A record
// without a pointer (or null) clears the pin.
function pinJournalPointer(chatId: string, chatDir: string, pointer: string | null): void {
  try {
    const watchdog = getDiskWatchdog()
    if (pointer === null) {
      watchdog.pinPointer(chatId, null)
      return
    }
    const name = pointer.split('/').pop() ?? ''
    const size = fs.statSync(join(chatDir, pointer)).size
    watchdog.notePointer(chatId, name, size)
    watchdog.pinPointer(chatId, name)
  } catch {
    // best effort — pinning never breaks the run recording
  }
}

const appendTail = (tail: string, data: string): string => {
  const next = tail + data
  return next.length > RUN_TAIL_MAX_CHARS ? next.slice(next.length - RUN_TAIL_MAX_CHARS) : next
}

ipcMain.handle('proc-start', async (_, payload: unknown) => {
  try {
    const root = getWorkspaceRoot()
    if (!isRecord(payload)) throw new Error('Invalid payload')
    const chatId = payload.chatId as string // resolveChatDir below validates it
    const chatDir = resolveChatDir(root, chatId)
    if (typeof payload.command !== 'string' || payload.command.trim().length === 0) {
      throw new Error('Empty command')
    }
    if (payload.command.length > PROC_COMMAND_MAX_LENGTH) {
      throw new Error('Command too long')
    }
    if (!fs.existsSync(chatDir) || !fs.statSync(chatDir).isDirectory()) {
      throw new Error('Chat directory does not exist')
    }
    // One global concurrency pool for the run panel and the tool `run`
    // (design doc §6.1): the refusal names the budget and the way out.
    const gate = getProcRegistry().canStart(
      resolveBudgets(loadSettings().budgets).values['runMaxConcurrentGlobal'] as number
    )
    if (gate !== null) throw new Error(gate)

    // cwd: default the chat directory; a run.json cwd must stay inside it.
    let cwd = chatDir
    if (payload.cwd !== undefined) {
      if (typeof payload.cwd !== 'string') throw new Error('Invalid cwd')
      cwd = isAbsolute(payload.cwd)
        ? resolve(payload.cwd)
        : resolveInWorkspace(chatDir, payload.cwd)
      if (cwd !== chatDir && !cwd.startsWith(chatDir + sep)) {
        throw new Error('Refused cwd outside the chat directory')
      }
      if (!fs.existsSync(cwd) || !fs.statSync(cwd).isDirectory()) {
        throw new Error('cwd does not exist')
      }
    }

    let env: Record<string, string> | undefined
    if (payload.env !== undefined) {
      if (!isRecord(payload.env)) throw new Error('Invalid env')
      const entries = Object.entries(payload.env)
      if (entries.length > PROC_ENV_MAX_ENTRIES) throw new Error('Too many env entries')
      env = {}
      for (const [key, value] of entries) {
        if (typeof value !== 'string') throw new Error('Invalid env value')
        env[key] = value
      }
    }

    let timeoutSec: number | undefined
    if (payload.timeoutSec !== undefined) {
      if (
        typeof payload.timeoutSec !== 'number' ||
        !Number.isFinite(payload.timeoutSec) ||
        payload.timeoutSec <= 0 ||
        payload.timeoutSec > PROC_TIMEOUT_MAX_SEC
      ) {
        throw new Error('Invalid timeoutSec')
      }
      timeoutSec = payload.timeoutSec
    }

    let source: string | undefined
    if (payload.source !== undefined) {
      if (typeof payload.source !== 'string' || payload.source.length > PROC_SOURCE_MAX_LENGTH) {
        throw new Error('Invalid source')
      }
      source = payload.source
    }

    const runRecord: LastRun = {
      command: payload.command,
      ...(source !== undefined ? { source } : {}),
      exitCode: null,
      signal: null,
      stdoutTail: '',
      stderrTail: '',
      endedAt: null
    }
    // The spool survives the run (copy-run-output reads it), so the chat's
    // NEXT run is what cleans up the earlier spools — ring-wide, because
    // tool `run` records interleave between panel runs and a spool sitting
    // behind one would otherwise leak until the temp reaper. A still-live
    // record keeps its spool: its own exit finalizes it, and the console
    // may still be copying it.
    for (const prev of lastRunByChat.get(chatId) ?? []) {
      if (prev.endedAt !== null) removeRunSpool(prev)
    }
    pushRunRecord(chatId, runRecord)

    // Output spool (design doc 2026-11-28 §4 get_run_output): the run's
    // output is teed to a bounded temp file; when the total exceeds the
    // named run-output budget the recording is kept in `.out/` and the
    // journal record points at it — small runs never touch the service
    // layer, large ones are not lost. The bound is the cap, so the temp
    // file cannot fill the disk.
    const budgetValues = resolveBudgets(loadSettings().budgets).values
    const spoolCap = budgetValues['runMaxOutputBytes'] as number
    const spoolPath = join(
      app.getPath('temp'),
      `kimi-dock-spool-${Date.now()}-${Math.random().toString(36).slice(2)}.txt`
    )
    let spoolBytes = 0
    let spoolTruncated = false
    let spoolStream: fs.WriteStream | null = null
    try {
      spoolStream = fs.createWriteStream(spoolPath, { flags: 'w' })
    } catch {
      spoolStream = null // spool is best-effort; tails still work
    }
    runRecord.spoolPath = spoolPath

    // The unified process registry (design doc §6.1): the panel's restart
    // semantics (stop its own previous process) stay in the runner; the
    // registry adds the global pool, the pidfile and the reaper. The pid
    // arrives with the spawn, synchronously inside startProcess.
    let panelPid: number | null = null
    const id = startProcess({
      command: payload.command,
      cwd,
      env,
      timeoutSec,
      onSpawned: (pid) => {
        panelPid = pid
        getProcRegistry().register({
          id: `panel-${String(pid)}`,
          pid,
          startTicks: null,
          chatId,
          turnId: null,
          command: payload.command as string,
          source: 'panel',
          startedAt: Date.now(),
          kill: () => {
            stopProcess(id)
          }
        })
      },
      onOutput: (stream, data) => {
        if (stream === 'stdout') {
          runRecord.stdoutTail = appendTail(runRecord.stdoutTail, data)
        } else {
          runRecord.stderrTail = appendTail(runRecord.stderrTail, data)
        }
        if (spoolStream && !spoolTruncated) {
          spoolBytes += Buffer.byteLength(data, 'utf8')
          if (spoolBytes > spoolCap) spoolTruncated = true
          else spoolStream.write(data)
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('proc-output', { id, stream, data })
        }
      },
      onExit: (code, signal) => {
        if (panelPid !== null) getProcRegistry().unregister(`panel-${String(panelPid)}`)
        runRecord.exitCode = code
        runRecord.signal = signal
        runRecord.endedAt = Date.now()
        if (spoolStream) {
          spoolStream.end(() => {
            if (spoolTruncated) {
              try {
                const full = fs.readFileSync(spoolPath, 'utf8')
                const offloaded = offloadToOut(chatDir, full, {
                  outMaxFiles: budgetValues['outMaxFiles'] as number,
                  outMaxMB: budgetValues['outMaxMB'] as number,
                  outTTLDays: budgetValues['outTTLDays'] as number,
                  youngFileProtectionMinutes: budgetValues['youngFileProtectionMinutes'] as number
                })
                runRecord.outputPointer = offloaded.pointer
                pinJournalPointer(chatId, chatDir, offloaded.pointer)
              } catch {
                // the spool is best-effort; the journal tails still answer
              }
            }
            pinJournalPointer(chatId, chatDir, runRecord.outputPointer ?? null)
            try {
              getDiskWatchdog().noteWrite(chatId)
              getDiskWatchdog().enforceChat(chatId)
            } catch {
              // workspace unset
            }
            // The spool is NOT unlinked here: copy-run-output reads it
            // after the run ends. The chat's next run removes it; the temp
            // reaper (sweepReapTempHours) covers abandoned ones.
          })
        }
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.send('proc-exit', { id, code, signal })
        }
      }
    })
    return { success: true, id }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

// Copy the latest panel run's full output to the clipboard (the console's
// ⧉ button). The display is capped (OUTPUT_MAX_CHARS in the renderer) and the
// journal keeps only tails, so the authoritative source is the run's spool —
// kept until the chat's next run — with the `.out/` recording as the
// fallback when the spool was reaped. Fails honestly when neither exists.
ipcMain.handle('copy-run-output', async (_, payload: unknown) => {
  try {
    const root = getWorkspaceRoot()
    if (!isRecord(payload)) throw new Error('Invalid payload')
    const chatId = payload.chatId as string // resolveChatDir below validates it
    const chatDir = resolveChatDir(root, chatId)
    // The newest PANEL run: tool `run` records share the ring but never
    // render in the console, so the latest record overall may not be the
    // run whose output is on screen.
    const record = lastRunByChat
      .get(chatId)
      ?.filter((r) => r.source !== 'tool')
      .at(-1)
    if (!record) throw new Error('No panel run recorded for this chat in this session')
    let content: string | null = null
    let source: 'spool' | 'out' | null = null
    if (record.spoolPath && fs.existsSync(record.spoolPath)) {
      content = fs.readFileSync(record.spoolPath, 'utf8')
      source = 'spool'
    } else if (record.outputPointer) {
      const abs = join(chatDir, record.outputPointer)
      if (fs.existsSync(abs)) {
        content = fs.readFileSync(abs, 'utf8')
        source = 'out'
      }
    }
    if (content === null || source === null) {
      throw new Error(
        'The run output is no longer recorded (the spool was reaped and no .out/ recording exists)'
      )
    }
    if (!writeClipboard('text', content)) throw new Error('Clipboard write failed')
    return { success: true, bytes: Buffer.byteLength(content, 'utf8'), source }
  } catch (error) {
    return { success: false, error: (error as Error).message }
  }
})

// Mirror of the renderer's draft-store dirty count; validated and stored
// for the close handler's exit dialog.
ipcMain.handle('drafts-set-count', async (_, count: unknown) => {
  if (typeof count !== 'number' || !Number.isInteger(count) || count < 0 || count > 100000) {
    return { success: false, error: 'Invalid count' }
  }
  unsavedDraftCount = count
  return { success: true }
})

ipcMain.handle('proc-stop', async (_, id: unknown) => {
  if (typeof id !== 'string') return { success: false, error: 'Invalid id' }
  return { success: stopProcess(id) }
})

// Handle protocol URLs (deep linking)
app.on('open-url', (event, url) => {
  event.preventDefault()
  if (url.startsWith('kimi://')) {
    const path = url.replace('kimi://', '')
    mainWindow?.webContents.send('navigate-to', path)
    mainWindow?.show()
  }
})

/* ---------- APP READY ---------- */

app.whenReady().then(() => {
  console.log('[Main] App ready')
  migrateLegacyUserData()
  electronApp.setAppUserModelId('io.github.heni.kimi-dock')

  // Set up protocol handler
  if (process.defaultApp) {
    if (process.argv.length >= 2) {
      app.setAsDefaultProtocolClient('kimi', process.execPath, [process.argv[1]])
    }
  } else {
    app.setAsDefaultProtocolClient('kimi')
  }

  // Apply hardware acceleration setting
  const settings = loadSettings()
  if (!settings.hardwareAcceleration) {
    app.disableHardwareAcceleration()
  }

  // CRITICAL FIX: Updated CSP to allow Kimi AI web app and Kimi Code API
  session.defaultSession.webRequest.onHeadersReceived((details, callback) => {
    console.log('[CSP] Setting CSP for:', details.url)

    // Define allowed sources
    const defaultSrc =
      "'self' https://kimi.ai https://*.kimi.ai https://kimi.com https://*.kimi.com"
    const scriptSrc =
      "'self' 'unsafe-inline' https://kimi.ai https://*.kimi.ai https://kimi.com https://*.kimi.com"
    const styleSrc =
      "'self' 'unsafe-inline' https://kimi.ai https://*.kimi.ai https://kimi.com https://*.kimi.com"
    const imgSrc = "'self' data: blob: https:"
    const fontSrc = "'self' https://kimi.ai https://*.kimi.ai https://kimi.com https://*.kimi.com"
    const frameSrc = "'self' https://kimi.ai https://kimi.com"

    // connect-src must include the Kimi Code API
    const connectSrc =
      "'self' https://kimi.ai https://*.kimi.ai wss://*.kimi.ai https://kimi.com https://*.kimi.com wss://*.kimi.com https://api.kimi.com"

    const cspString = [
      `default-src ${defaultSrc}`,
      `script-src ${scriptSrc}`,
      `style-src ${styleSrc}`,
      `img-src ${imgSrc}`,
      `connect-src ${connectSrc}`,
      `font-src ${fontSrc}`,
      `frame-src ${frameSrc}`
    ].join('; ')

    callback({
      responseHeaders: {
        ...details.responseHeaders,
        'Content-Security-Policy': [cspString]
      }
    })
  })

  // (window.open routing is on the main window — see createWindow; popup
  // lifecycle management is global — see the app.on('web-contents-created')
  // handler at module level)

  app.on('browser-window-created', (_, window) => {
    optimizer.watchWindowShortcuts(window)
  })

  createWindow()
  createTray()

  // Resource-control startup (RC §5/§6.1): reap processes stranded by a
  // previous crash (pid+start-time verified), take the counters' first
  // truth from the disk, then arm the sweep cadence. Deferred a little so
  // the window gets its head start — sweeps are tolerant of a late start
  // (a missed tick degrades to a full walk by itself).
  setTimeout(() => {
    try {
      const { reaped } = getProcRegistry().reapStrays()
      if (reaped > 0)
        logService('proc', `startup reaper: ${String(reaped)} stray process(es) killed`)
    } catch {
      // best effort
    }
    runFullWalk()
    scheduleSweeps()
  }, 3000)

  // Apply startup setting
  app.setLoginItemSettings({
    openAtLogin: settings.launchOnStartup,
    path: app.getPath('exe')
  })

  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) {
      createWindow()
    } else {
      mainWindow?.show()
    }
  })
})

// will-quit, not before-quit: a quit aborted by the unsaved-drafts dialog
// must not kill the running processes.
app.on('will-quit', () => {
  stopAllProcesses()
  getProcRegistry().killAll('app quit')
  if (sweepTimer) clearInterval(sweepTimer)
  abortAllChatStreams()
  if (relaunchOnQuit) app.relaunch()
})

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') {
    app.quit()
  }
})

// Handle second instance (deep linking from browser)
const gotTheLock = app.requestSingleInstanceLock()

if (!gotTheLock) {
  app.quit()
} else {
  app.on('second-instance', (_, commandLine) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore()
      mainWindow.show()
      mainWindow.focus()

      // Handle protocol URL from second instance
      const url = commandLine.find((arg) => arg.startsWith('kimi://'))
      if (url) {
        const path = url.replace('kimi://', '')
        mainWindow.webContents.send('navigate-to', path)
      }
    }
  })
}
