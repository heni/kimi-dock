/*
 * E2E smoke test for Kimi Dock using Playwright's Electron API.
 *
 * Two modes:
 * - Hermetic (default): the app runs against a throwaway --user-data-dir
 *   profile seeded by a fixture — settings, two offline chats (a 12-turn
 *   one so the compact-button pin always runs, and a 2-turn one for the
 *   negative pin) written by a throwaway seeder app, and a workspace with
 *   an artifact directory. A token-less kimi-code.json keeps the profile
 *   deterministically logged out (the legacy-userData migration imports a
 *   session only when the file is absent). No live profile, no clash with
 *   an installed running instance (the single-instance lock lives in
 *   userData). Network steps (webview src, the online transition) probe
 *   kimi.ai first and skip honestly when it is unreachable.
 * - Live (--live): the developer's real profile — adds the OAuth steps
 *   (session picked up, Settings → Kimi Account Connected) and exercises
 *   whatever the profile happens to hold (the offline-chat and workspace
 *   steps skip gracefully there). Mutates the live profile with
 *   snapshot/restore, exactly the pre-fixture behavior.
 *
 * The suite runs the BUILT app (electron.launch args ['.'] →
 * out/main/index.js): on a clean tree, `npm run build` first.
 * Screenshots land in /tmp/kimi-desktop-e2e/. With a working AppArmor
 * userns profile this runs WITH the Chromium sandbox enabled; pass
 * --no-sandbox to opt out.
 */
import { _electron as electron } from 'playwright'
import fs from 'node:fs'
import os from 'node:os'
import path from 'node:path'

const SHOTS = '/tmp/kimi-desktop-e2e'
fs.mkdirSync(SHOTS, { recursive: true })

const noSandbox = process.argv.includes('--no-sandbox')
const live = process.argv.includes('--live')

// --- Hermetic fixture -------------------------------------------------------
// Two seeded conversations in the v3 stored form (isOffline/hasPending as
// 1/0, per-message seq/syncStatus): the long one makes the compact-button
// pin deterministic, the short one pins the negative branch. The long chat
// has the newer updatedAt so the sidebar lists it first.
const fixtureTurn = (base, i) => [
  {
    id: `u${base}-${i}`,
    role: 'user',
    content: `fixture question ${i}`,
    timestamp: base + i * 2 - 1,
    seq: i * 2 - 1,
    syncStatus: 'synced'
  },
  {
    id: `a${base}-${i}`,
    role: 'assistant',
    content: `fixture answer ${i}`,
    timestamp: base + i * 2,
    seq: i * 2,
    syncStatus: 'synced'
  }
]
const LONG_BASE = 1700001000000
const SHORT_BASE = 1700000000000
const FIXTURE_CONVERSATIONS = [
  {
    id: 'e2e-long-chat',
    title: 'E2E Long Chat',
    messages: Array.from({ length: 12 }, (_, k) => fixtureTurn(LONG_BASE, k + 1)).flat(),
    createdAt: LONG_BASE,
    updatedAt: LONG_BASE + 100,
    isOffline: 1,
    hasPending: 0,
    lastSeq: 24
  },
  {
    id: 'e2e-short-chat',
    title: 'E2E Short Chat',
    messages: [fixtureTurn(SHORT_BASE, 1), fixtureTurn(SHORT_BASE, 2)].flat(),
    createdAt: SHORT_BASE,
    updatedAt: SHORT_BASE + 100,
    isOffline: 1,
    hasPending: 0,
    lastSeq: 4
  }
]

// Minimal Electron app that writes the v3 database into the target
// --user-data-dir and exits (the pattern of scripts/e2e-migration.mjs:
// file:// pages share one origin, so the seeder's database is the one the
// app opens). The page reports via its title; main maps it to the exit code.
const SEEDER_MAIN = `const { app, BrowserWindow } = require('electron')
app.whenReady().then(() => {
  const win = new BrowserWindow({ show: false })
  win.on('page-title-updated', (event, title) => {
    if (title === 'seed-done' || title.startsWith('seed-error')) {
      console.log('[seeder] ' + title)
      setTimeout(() => app.exit(title === 'seed-done' ? 0 : 1), 100)
    }
  })
  win.loadFile('seed.html')
})
setTimeout(() => {
  console.log('[seeder] timeout waiting for the seed page')
  app.exit(2)
}, 20000)
`
const SEEDER_HTML = `<!doctype html>
<meta charset="utf-8">
<title>seeding</title>
<script>
  window.onerror = (event) => {
    document.title = 'seed-error: ' + String(event)
  }
  ;(async () => {
    const conversations = ${JSON.stringify(FIXTURE_CONVERSATIONS)}
    const db = await new Promise((resolve, reject) => {
      const open = indexedDB.open('KimiOfflineDB', 3)
      open.onerror = () => reject(open.error)
      open.onupgradeneeded = () => {
        const store = open.result.createObjectStore('conversations', { keyPath: 'id' })
        store.createIndex('updatedAt', 'updatedAt', { unique: false })
        store.createIndex('isOffline', 'isOffline', { unique: false })
        store.createIndex('hasPending', 'hasPending', { unique: false })
      }
      open.onsuccess = () => resolve(open.result)
    })
    await new Promise((resolve, reject) => {
      const tx = db.transaction('conversations', 'readwrite')
      const store = tx.objectStore('conversations')
      for (const conversation of conversations) store.put(conversation)
      tx.oncomplete = resolve
      tx.onerror = () => reject(tx.error)
    })
    db.close()
    document.title = 'seed-done'
  })().catch((error) => {
    document.title = 'seed-error: ' + String(error)
  })
</script>
`

let fixtureDir = null
let seederAppDir = null
// Live-profile safety: the run presets forceOfflineMode=false when the
// profile was saved forced (the webview steps need it), and step 8 presets
// forceOfflineMode=true for the offline-boot relaunch. The original
// settings file bytes are restored in the outermost finally, whatever
// fails in between — a mid-run crash must not leave the profile altered.
let app = null
let app1Closed = false
let settingsFile = null
let originalSettingsRaw = null

// Setup and both app launches live inside the try: the finally removes the
// fixture/seeder dirs and closes whatever launched, on any failure path.
try {
  // Pin the X11 backend (XWayland under a Wayland session, a no-op under
  // X11): Wayland gates clipboard writes on compositor activation, which a
  // synthetic-input e2e window loses mid-suite — the clipboard steps then
  // read back the compositor's content instead of the app's write (the
  // write reports success regardless). X11 selections are ungated.
  let launchArgs = ['.', '--ozone-platform=x11']
  if (!live) {
    fixtureDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-e2e-profile-'))
    const workspaceDir = path.join(fixtureDir, 'workspace')
    // The artifact directory belongs to the long chat (dir name = chat id),
    // so the editor steps open a chat WITH artifacts deterministically; the
    // short chat stays dir-less for the picker probe.
    const artifactDir = path.join(workspaceDir, 'e2e-long-chat')
    fs.mkdirSync(artifactDir, { recursive: true })
    fs.writeFileSync(path.join(artifactDir, 'notes.md'), '# E2E fixture\n\nline one\nline two\n')
    fs.writeFileSync(path.join(artifactDir, 'main.py'), 'print("e2e fixture")\n')
    fs.writeFileSync(
      path.join(fixtureDir, 'settings.json'),
      JSON.stringify({ workspaceRoot: workspaceDir, forceOfflineMode: false }, null, 2)
    )
    // Token-less OAuth state: the legacy-userData migration imports
    // kimi-code.json only when the target is absent, so seeding an empty
    // one keeps the hermetic profile deterministically logged out even on
    // a host whose legacy dir holds a session. The migration's other four
    // targets are pre-seeded too — nothing from the host's legacy profile
    // (device id, window geometry, legacy conversations) leaks into the
    // fixture; step 1 pins the isolation.
    fs.writeFileSync(path.join(fixtureDir, 'kimi-code.json'), '{}')
    fs.writeFileSync(path.join(fixtureDir, 'device_id'), 'e2e-fixture-device')
    fs.writeFileSync(path.join(fixtureDir, 'window-state.json'), '{}')
    fs.writeFileSync(path.join(fixtureDir, 'conversations.json'), '[]')
    seederAppDir = fs.mkdtempSync(path.join(os.tmpdir(), 'kimi-e2e-seeder-'))
    fs.writeFileSync(path.join(seederAppDir, 'main.js'), SEEDER_MAIN)
    fs.writeFileSync(path.join(seederAppDir, 'seed.html'), SEEDER_HTML)
    fs.writeFileSync(
      path.join(seederAppDir, 'package.json'),
      JSON.stringify({ name: 'kimi-e2e-seeder', version: '0.0.0', main: 'main.js' })
    )
    const seeder = await electron.launch({
      args: [seederAppDir, `--user-data-dir=${fixtureDir}`],
      chromiumSandbox: !noSandbox
    })
    // The seeder exits itself once the seed page reports done — closing it
    // early would kill the write mid-flight. On the timeout path close it
    // first: a wedged seeder must not outlive the failed run.
    const seederExit = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        seeder
          .close()
          .catch(() => {})
          .finally(() => reject(new Error('seeder app did not exit in time')))
      }, 30000)
      seeder.process().on('exit', (code) => {
        clearTimeout(timer)
        resolve(code)
      })
    })
    if (seederExit !== 0) throw new Error(`seeder app exited with code ${String(seederExit)}`)
    launchArgs = ['.', '--ozone-platform=x11', `--user-data-dir=${fixtureDir}`]
    console.log('[e2e] Hermetic profile seeded:', fixtureDir)
  }

  // The webview steps need kimi.ai reachable; the rest of the core runs
  // without it. Both modes probe and skip the network steps honestly.
  let networkOk = true
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 4000)
  try {
    await fetch('https://www.kimi.ai', { redirect: 'manual', signal: controller.signal })
  } catch {
    networkOk = false
  } finally {
    clearTimeout(timer)
  }
  if (!networkOk) console.log('[e2e] kimi.ai unreachable — webview/online steps will skip')

  app = await electron.launch({
    args: launchArgs,
    chromiumSandbox: !noSandbox
  })

  const window = await app.firstWindow()

  // 1) App shell renders
  await window.waitForSelector('.titlebar', { timeout: 15000 })
  const title = await window.textContent('.title .version')
  console.log('[e2e] Window OK, version badge:', title?.trim() || '(none)')

  const userDataPath = await app.evaluate(({ app: electronApp }) => electronApp.getPath('userData'))
  settingsFile = path.join(userDataPath, 'settings.json')
  originalSettingsRaw = fs.existsSync(settingsFile) ? fs.readFileSync(settingsFile, 'utf-8') : null
  const savedSettings = originalSettingsRaw ? JSON.parse(originalSettingsRaw) : {}

  // 1b) Legacy-migration isolation (hermetic): the fixture pre-seeds every
  // legacy-migration target with inert content, so the boot must not have
  // imported anything from the host's legacy profile. device_id is the
  // witness: the migration copies it only when the target is absent.
  if (!live) {
    const deviceId = fs.readFileSync(path.join(fixtureDir, 'device_id'), 'utf-8')
    if (deviceId !== 'e2e-fixture-device') {
      throw new Error(`legacy migration imported into the fixture profile (device_id=${deviceId})`)
    }
    console.log('[e2e] Legacy-migration isolation: fixture stubs untouched')
  }

  // Steps 2+ expect the webview surface: leave forced-offline mode if the
  // profile was saved with it (restored by the outer finally).
  if (savedSettings.forceOfflineMode) {
    await window.evaluate(
      (s) => window.api.saveSettings({ ...s, forceOfflineMode: false }),
      savedSettings
    )
    await window.waitForSelector('webview.kimi-webview', { timeout: 15000 })
    console.log('[e2e] Profile had forceOfflineMode=true — preset to false for the run')
  }

  // 2) OAuth session from userData — live mode only: the hermetic profile
  // is deterministically logged out (the seeded token-less kimi-code.json
  // blocks the legacy migration's import), and the core suite must not
  // need a login.
  if (live) {
    const oauth = await window.evaluate(() => window.api.oauthStatus())
    console.log('[e2e] OAuth loggedIn:', oauth.loggedIn)
    console.log('[e2e] Models:', oauth.models.length, '| selected:', oauth.selectedModel)
    if (!oauth.loggedIn) throw new Error('Expected an active OAuth session')
  } else {
    console.log('[e2e] OAuth steps: live mode only — skipped')
  }

  // 3) WebView is present and targets kimi.ai (needs the network: the app
  // mounts the webview only when its connectivity check passes).
  if (networkOk) {
    const webviewSrc = await window.evaluate(() =>
      document.querySelector('webview')?.getAttribute('src')
    )
    console.log('[e2e] WebView src:', webviewSrc)
    if (webviewSrc !== 'https://www.kimi.ai')
      throw new Error(`Unexpected webview src: ${webviewSrc}`)
  } else {
    console.log('[e2e] WebView src check skipped: kimi.ai unreachable')
  }

  await window.screenshot({ path: `${SHOTS}/01-main.png` })

  // 4) Open Settings → Kimi Account tab — live mode only (the hermetic
  // profile has no account to show as Connected).
  if (live) {
    await window.keyboard.press('Control+,')
    await window.waitForSelector('.settings-modal', { timeout: 5000 })
    await window.click('text=Kimi Account')
    await window.waitForSelector('text=Connected', { timeout: 5000 })
    const modelSelect = await window.isVisible('select.endpoint-select')
    console.log('[e2e] Settings → Kimi Account: Connected, model selector visible:', modelSelect)
    await window.screenshot({ path: `${SHOTS}/02-kimi-account.png` })
  } else {
    console.log('[e2e] Settings → Kimi Account: live mode only — skipped')
  }

  // 5) Clipboard bridge roundtrip: write + read back text, image and rich-text.
  // Side effect: clobbers the user's clipboard — snapshot and restore what
  // the API can represent (text/image data URLs). Electron's clipboard.write
  // replaces the whole clipboard per call, and the bridge has no combined
  // write, so when the original clipboard held both text and image, the
  // image restore wins and the text layer is lost. Other formats (files,
  // RTF without an HTML layer) are lost outright.
  const prevText = await window.evaluate(() => window.api.clipboardRead('text'))
  const prevImage = await window.evaluate(() => window.api.clipboardRead('image'))
  try {
    const clipTextWrite = await window.evaluate(() =>
      window.api.clipboardWrite('text', 'kimi-dock-clipboard-e2e')
    )
    const clipTextRead = await window.evaluate(() => window.api.clipboardRead('text'))
    if (!clipTextWrite?.success || clipTextRead?.value !== 'kimi-dock-clipboard-e2e') {
      throw new Error(
        `Clipboard text roundtrip failed: ${JSON.stringify({ clipTextWrite, clipTextRead })}`
      )
    }
    const PIXEL_PNG =
      'data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=='
    await window.evaluate((dataUrl) => window.api.clipboardWrite('image', dataUrl), PIXEL_PNG)
    const clipImageRead = await window.evaluate(() => window.api.clipboardRead('image'))
    if (!clipImageRead?.value || !clipImageRead.value.startsWith('data:image/')) {
      throw new Error(`Clipboard image roundtrip failed: ${JSON.stringify(clipImageRead)}`)
    }
    await window.evaluate(() =>
      window.api.clipboardWrite('html', '<p>rich <strong>text</strong></p>')
    )
    const clipRichRead = await window.evaluate(() => window.api.clipboardRead('rich-text'))
    if (!clipRichRead?.value || !clipRichRead.value.includes('rich')) {
      throw new Error(`Clipboard rich-text read failed: ${JSON.stringify(clipRichRead)}`)
    }
    console.log('[e2e] Clipboard roundtrip OK (text + image + rich-text)')
  } finally {
    if (typeof prevText?.value === 'string') {
      await window.evaluate((t) => window.api.clipboardWrite('text', t), prevText.value)
    }
    if (typeof prevImage?.value === 'string') {
      await window.evaluate((d) => window.api.clipboardWrite('image', d), prevImage.value)
    }
  }

  // 6) Force-offline toggle: the real title-bar button is the primary action.
  // The app runs against real userData and a partial payload makes main fill
  // absent keys from defaults — snapshot first and restore the snapshot
  // verbatim in the finally block.
  const prevSettings = await window.evaluate(() => window.api.getSettings())
  let restoreError = null
  try {
    // Step 4 (live mode) left the Settings modal open; its overlay would
    // intercept the title-bar click. Hermetic mode never opened it.
    if (await window.isVisible('.settings-modal')) {
      await window.click('.settings-modal .close-btn')
      await window.waitForSelector('.settings-modal', { state: 'detached', timeout: 5000 })
    }

    // Force a known starting state: on a machine where the developer
    // actually uses the toggle, the first click below must turn it ON, not
    // OFF. The finally restores the untouched prevSettings snapshot.
    const preset = await window.evaluate((prev) => {
      return window.api.saveSettings({ ...prev, forceOfflineMode: false })
    }, prevSettings)
    if (!preset?.success) {
      throw new Error(`Failed to preset forceOfflineMode=false: ${JSON.stringify(preset)}`)
    }

    await window.click('.force-offline-toggle')
    await window.waitForSelector('.offline-chat-view', { timeout: 5000 })
    const forcedBadge = await window.isVisible('.offline-indicator.forced')
    const reconnectVisible = await window.isVisible('text=Try Reconnecting')
    console.log(
      '[e2e] Force offline: offline view shown, forced badge:',
      forcedBadge,
      '| reconnect button visible:',
      reconnectVisible
    )
    if (!forcedBadge) throw new Error('Forced Offline badge not shown')
    if (reconnectVisible) throw new Error('Try Reconnecting must be hidden in forced mode')
    await window.screenshot({ path: `${SHOTS}/03-forced-offline.png` })

    // 6b) The chat header's resource counters (3.10.2, RC §9): with a
    // conversation open, the offline header shows the three axis counters —
    // context "≈%", transcript "X / Y MB", service disk "X / 256 MB" — and
    // a click lands in Settings → Advanced (Resource Limits). Hermetic mode
    // always has the seeded chats (a missing list is a failure); a live
    // profile without offline conversations skips gracefully.
    // DOM clicks via evaluate: the sidebar overlay makes hit-tested clicks
    // position-sensitive, and event delivery is what the probe checks.
    await window.evaluate(() => document.querySelector('.menu-btn')?.click())
    await window.waitForSelector('.conversation-sidebar', { timeout: 5000 })
    // The list fills asynchronously: wait it out in hermetic mode instead
    // of sampling once — a slow load must not silently skip the pins.
    const hasConversation = live
      ? await window.evaluate(() => document.querySelector('.conversation-item') !== null)
      : await window.waitForSelector('.conversation-item', { timeout: 5000 }).catch(() => null)
    if (!live && !hasConversation) {
      throw new Error('seeded conversations never appeared in the sidebar')
    }
    if (hasConversation) {
      await window.evaluate(() =>
        document
          .querySelector('.conversation-item')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      )
      await window.waitForSelector('.axis-counters', { timeout: 5000 })
      const counters = await window.evaluate(() => ({
        context: document.querySelectorAll('.axis-counter.context').length,
        transcript: document.querySelectorAll('.axis-counter.transcript').length,
        disk: document.querySelectorAll('.axis-counter.disk').length,
        texts: [...document.querySelectorAll('.axis-counter')].map((el) => el.textContent)
      }))
      if (counters.context !== 1 || counters.transcript !== 1 || counters.disk !== 1) {
        throw new Error(`axis counters incomplete: ${JSON.stringify(counters)}`)
      }
      console.log('[e2e] Axis counters:', counters.texts.join(' | '))
      // The compact button mirrors the same pure rule as the send path
      // (3.10.7): visible iff there are non-compact turns older than the
      // freshness tail — user turns after the LAST compact marker (or in
      // total when no marker exists) exceed the keep-window
      // (transcriptWirePairsKeepTurns = 10).
      const { turnCount, effectiveTurns } = await window.evaluate(() => {
        const messages = [...document.querySelectorAll('.message')]
        const isCompact = messages.map((el) => el.classList.contains('compact'))
        const lastCompactIdx = isCompact.lastIndexOf(true)
        const users = (els) => els.filter((el) => el.classList.contains('user')).length
        return {
          turnCount: users(messages),
          effectiveTurns: users(messages.slice(lastCompactIdx + 1))
        }
      })
      const compactVisible = await window.isVisible('.compact-btn')
      if (effectiveTurns > 10 && !compactVisible) {
        throw new Error(
          `compact button missing on a ${turnCount}-turn chat (${effectiveTurns} turns past the last marker)`
        )
      }
      if (effectiveTurns <= 10 && compactVisible) {
        throw new Error(
          `compact button visible on a ${turnCount}-turn chat (${effectiveTurns} turns past the last marker)`
        )
      }
      console.log(
        `[e2e] Compact button: ${compactVisible} on a ${turnCount}-turn chat (${effectiveTurns} past the last marker)`
      )
      if (!live) {
        // The negative branch is deterministic in the fixture: the seeded
        // 2-turn chat must NOT show the compact button. Selecting a chat
        // closes the sidebar — reopen it before clicking the second item.
        await window.evaluate(() => document.querySelector('.menu-btn')?.click())
        await window.waitForSelector('.conversation-sidebar', { timeout: 5000 })
        // Reopening re-runs the async load (the list empties to the
        // spinner, then refills) — dispatch only once both seeded chats
        // are back, or the click lands in the empty window and no-ops.
        await window.waitForFunction(
          () => document.querySelectorAll('.conversation-item').length >= 2,
          undefined,
          { timeout: 5000 }
        )
        await window.evaluate(() =>
          document
            .querySelectorAll('.conversation-item')[1]
            ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
        )
        await window.waitForFunction(
          () => document.querySelectorAll('.message.user').length === 2,
          undefined,
          { timeout: 5000 }
        )
        if (await window.isVisible('.compact-btn')) {
          throw new Error('compact button visible on the 2-turn fixture chat')
        }
        console.log('[e2e] Compact button hidden on the 2-turn fixture chat')
      }
      await window.screenshot({ path: `${SHOTS}/03b-axis-counters.png` })
      // Close the sidebar through its overlay before the hit-tested click
      // on the counter; the settings modal must open above the chat.
      await window.evaluate(() =>
        document
          .querySelector('.sidebar-overlay')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      )
      await window.waitForSelector('.conversation-sidebar', { state: 'detached', timeout: 5000 })
      await window.click('.axis-counter.context')
      await window.waitForSelector('.settings-modal', { timeout: 5000 })
      // The modal shell renders before the Resource Limits section: wait
      // for the section itself — a one-shot isVisible races the tab render.
      await window.waitForSelector('.budgets-section', { timeout: 5000 }).catch(() => {
        throw new Error('counter click did not open Settings → Resource Limits')
      })
      await window.click('.settings-modal .close-btn')
      await window.waitForSelector('.settings-modal', { state: 'detached', timeout: 5000 })
    } else {
      console.log('[e2e] Axis counters: no offline conversation in the profile — step skipped')
      // The sidebar was opened above and the chat-dependent branch that
      // closes it never ran — close it here, or its overlay intercepts
      // every later hit-tested click.
      await window.evaluate(() =>
        document
          .querySelector('.sidebar-overlay')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      )
      await window.waitForSelector('.conversation-sidebar', { state: 'detached', timeout: 5000 })
    }

    await window.click('.force-offline-toggle')
    if (networkOk) {
      await window.waitForSelector('webview.kimi-webview', { timeout: 5000 })
      console.log('[e2e] Force offline: webview restored after clicking the toggle again')
    } else {
      // Without the network the app's own connectivity check keeps it in
      // the offline view — the honest post-unforce state here.
      await window.waitForSelector('.offline-chat-view', { timeout: 5000 })
      console.log('[e2e] Force offline: unforced, offline view kept (no network)')
    }
  } finally {
    const restore = await window.evaluate((s) => window.api.saveSettings(s), prevSettings)
    if (!restore?.success) {
      restoreError = new Error(
        `Failed to restore settings after force-offline test: ${JSON.stringify(restore)}`
      )
    }
  }
  if (restoreError) throw restoreError

  // 7) Artifact editor surface: the title-bar toggle swaps the main area to
  // the editor and back; the webview stays mounted (CSS-hidden), and after
  // the first open the editor does too (unsaved buffers survive). Depending
  // on whether a workspace folder is configured, the editor shows the
  // choose-folder prompt, the chat picker, or the artifact list.
  await window.click('.editor-toggle')
  await window.waitForSelector('.editor-view', { timeout: 5000 })
  if (!live) {
    // Deterministic picker state: the editor restores the last-viewed chat
    // (artifacts state); the picker probe below needs the chat list.
    // DOM dispatch, not a hit-tested click: the sidebar is already visible
    // during initWorkspace's 'loading', and the button can detach between
    // the visibility sample and the click.
    if (await window.isVisible('.editor-sidebar')) {
      await window.evaluate(() =>
        document
          .querySelector('.editor-sidebar-chat')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      )
      await window.waitForSelector('.chat-dir-list', { timeout: 5000 })
    }
  }
  const editorState = await window.evaluate(() => {
    if (document.querySelector('.editor-sidebar')) return 'artifacts'
    if (document.querySelector('.chat-dir-list')) return 'picker'
    return 'unset-prompt'
  })
  console.log('[e2e] Editor surface shown:', editorState)
  await window.screenshot({ path: `${SHOTS}/04-editor.png` })

  // The profile's workspace and its first real directory — step 7c reads
  // the same values.
  const settingsForWs = await window.evaluate(() => window.api.getSettings())
  const workspaceRoot = settingsForWs?.workspaceRoot
  const firstChatDir = workspaceRoot
    ? fs
        .readdirSync(workspaceRoot, { withFileTypes: true })
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .sort((a, b) => a.name.localeCompare(b.name))[0]
    : undefined

  // 7a) The picker lists CONVERSATIONS, not directories (3.9.3): a chat
  // without an artifact directory appears as "no artifacts yet" and is
  // selectable — its first created file mkdirs the directory on demand.
  // The probe is self-cleaning (file + directory removed in the finally,
  // or a leftover would pollute the workspace and flip the picker's
  // hasDir label).
  if (editorState === 'picker' && workspaceRoot) {
    const dirlessId = await window.evaluate(() => {
      for (const el of document.querySelectorAll('.chat-dir-item')) {
        if (el.textContent?.includes('no artifacts yet')) return el.getAttribute('data-chat-id')
      }
      return null
    })
    if (dirlessId) {
      const probeDir = path.join(workspaceRoot, dirlessId)
      const probeFile = path.join(probeDir, 'e2e-picker-probe.md')
      try {
        await window.click(`[data-chat-id="${dirlessId}"]`)
        await window.waitForSelector('.artifact-empty', { timeout: 5000 })
        // 3.9.4: ✨ Ask AI works with no file open — it bootstraps the
        // first artifact (the tools create the directory on demand). The
        // button is enabled iff a session exists (disabled = !loggedIn):
        // assert that consistency, not a fixed state — the hermetic
        // profile is deterministically logged out, a live one logged in.
        const { askDisabled, loggedIn } = await window.evaluate(async () => {
          const btn = document.querySelector('.run-ask-btn')
          const status = await window.api.oauthStatus()
          return {
            askDisabled: btn instanceof HTMLButtonElement ? btn.disabled : null,
            loggedIn: status.loggedIn
          }
        })
        if (askDisabled !== !loggedIn) {
          throw new Error(
            `Ask AI button state inconsistent: disabled=${String(askDisabled)}, loggedIn=${String(loggedIn)}`
          )
        }
        await window.click('button[title="New file"]')
        await window.fill('.new-file-row input', 'e2e-picker-probe.md')
        await window.keyboard.press('Enter')
        await window.waitForFunction(
          () =>
            [...document.querySelectorAll('.artifact-item')].some((el) =>
              el.textContent?.includes('e2e-picker-probe')
            ),
          undefined,
          { timeout: 5000 }
        )
        if (!fs.existsSync(probeFile)) throw new Error('the probe file is not on disk')
        console.log('[e2e] Picker: dir-less chat selectable, first file created its directory')
      } finally {
        try {
          if (fs.existsSync(probeFile)) fs.rmSync(probeFile)
          if (fs.existsSync(probeDir)) fs.rmdirSync(probeDir)
        } catch {
          // best-effort cleanup
        }
      }
      // Back to the picker for the artifact checks below.
      await window.click('.editor-sidebar-chat')
      await window.waitForSelector('.chat-dir-list', { timeout: 5000 })
    } else {
      console.log('[e2e] Picker dir-less check skipped: none in this profile')
    }
  } else if (!live) {
    // The fixture guarantees the picker state and a workspace: reaching
    // this branch is a regression, not a profile difference.
    throw new Error(
      `picker probe preconditions unmet: state=${editorState}, workspaceRoot=${String(workspaceRoot)}`
    )
  } else {
    console.log(
      `[e2e] Picker dir-less probe skipped: state=${editorState}, workspaceRoot=${Boolean(workspaceRoot)}`
    )
  }

  // The ✨ Ask AI button lives in the run panel, which renders once a chat
  // is selected: pick the first chat WITH a directory when the picker
  // offers one (dir-less conversations may sort first), then require the
  // button (3.8.0). The wait is on the picker item itself: classifying
  // the editor state first races EditorView's loading fall-through.
  const dirItem = firstChatDir ? await window.$(`[data-chat-id="${firstChatDir.name}"]`) : null
  const pickItem = dirItem ?? (await window.$('.chat-dir-item'))
  if (pickItem) {
    // DOM dispatch, not a hit-tested click: the picker renders no overlay
    // to dodge — this is the uniform event-delivery idiom, with no
    // hit-test dependency (same idiom as the 6b sidebar clicks).
    await pickItem.evaluate((el) => el.dispatchEvent(new MouseEvent('click', { bubbles: true })))
    await window.waitForSelector('.run-ask-btn', { timeout: 5000 })
    console.log('[e2e] Ask AI button present in the run panel')
  } else {
    const askBtn = await window.$('.run-ask-btn')
    console.log(
      askBtn
        ? '[e2e] Ask AI button present in the run panel'
        : '[e2e] Ask AI button check skipped: no chat dirs and no active run panel'
    )
  }

  // 7b) Run console copy (3.10.8): open an artifact, run a real command in
  // the panel, then the ⧉ button must land the FULL output on the clipboard
  // (button → IPC → spool → clipboard — the chain the owner found missing).
  // The spool-retention pin rides the same setup: the first run's spool
  // survives its exit, and the chat's next run removes it.
  if (pickItem) {
    const copyMarker = `e2e-copy-${Date.now()}`
    // clipboardRead('text') answers '' (not null) when no text layer exists —
    // snapshot every layer the bridge can restore instead.
    const prevClip = {
      text: (await window.evaluate(() => window.api.clipboardRead('text')))?.value,
      html: (await window.evaluate(() => window.api.clipboardRead('html')))?.value,
      image: (await window.evaluate(() => window.api.clipboardRead('image')))?.value
    }
    const spoolNames = () =>
      fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('kimi-dock-spool-'))
    const spoolsBefore = new Set(spoolNames())
    try {
      await window.evaluate(() =>
        document
          .querySelector('.artifact-item')
          ?.dispatchEvent(new MouseEvent('click', { bubbles: true }))
      )
      await window.waitForSelector('.cm-content', { timeout: 5000 })
      await window.fill('.run-command-input', `echo ${copyMarker}`)
      await window.click('.run-start-btn')
      await window.waitForFunction(
        (m) => document.querySelector('.run-output')?.textContent?.includes(m),
        copyMarker,
        { timeout: 10000 }
      )
      // The ⧉ button enables only once the run has ended (no full output
      // mid-run): the start button's return marks the exit processed.
      await window.waitForSelector('.run-start-btn', { timeout: 5000 })
      await window.click('.run-copy-btn')
      await window.waitForFunction(
        () => document.querySelector('.run-copy-btn')?.textContent === '✓',
        undefined,
        { timeout: 5000 }
      )
      const clip = await window.evaluate(() => window.api.clipboardRead('text'))
      if (!clip?.value?.includes(copyMarker)) {
        throw new Error(`clipboard does not hold the run output: ${JSON.stringify(clip)}`)
      }
      console.log('[e2e] Run console copy: full output landed on the clipboard')

      // Spool retention: the first run's spool is on disk after its exit…
      const firstRunSpools = spoolNames().filter((n) => !spoolsBefore.has(n))
      if (firstRunSpools.length === 0) {
        throw new Error('the first run left no spool file in the temp dir')
      }
      // …and the chat's next run removes it (proc-start unlinks before the
      // spawn, so the marker appearing in the console is a race-free proof).
      // Attribution is by disappearance, not by name: the temp dir is
      // shared, so a foreign Kimi Dock instance may add its own spools to
      // the window — those are warned about, not failed on.
      const secondMarker = `e2e-copy2-${Date.now()}`
      await window.fill('.run-command-input', `echo ${secondMarker}`)
      await window.click('.run-start-btn')
      await window.waitForFunction(
        (m) => document.querySelector('.run-output')?.textContent?.includes(m),
        secondMarker,
        { timeout: 10000 }
      )
      const survivors = firstRunSpools.filter((n) => fs.existsSync(path.join(os.tmpdir(), n)))
      if (survivors.length === firstRunSpools.length) {
        throw new Error(`the previous run's spool survived the next run: ${survivors.join(', ')}`)
      }
      if (survivors.length > 0) {
        console.log(
          `[e2e] Run console copy: ignoring ${survivors.length} foreign spool(s): ${survivors.join(', ')}`
        )
      }
      console.log('[e2e] Run console copy: the next run removed the previous spool')
    } finally {
      // The bridge writes one format per call and every write replaces the
      // whole clipboard, so a multi-layer original restores richest-layer
      // only (step 5 documents the same limitation). '' means "no text
      // layer" — writing it back would clobber a non-text clipboard.
      if (typeof prevClip.image === 'string') {
        await window.evaluate((d) => window.api.clipboardWrite('image', d), prevClip.image)
      } else if (typeof prevClip.html === 'string') {
        await window.evaluate((h) => window.api.clipboardWrite('html', h), prevClip.html)
      } else if (typeof prevClip.text === 'string' && prevClip.text !== '') {
        await window.evaluate((t) => window.api.clipboardWrite('text', t), prevClip.text)
      }
    }
  }

  // 7c) External-change invalidation (3.9.1) + save-time guard (3.9.2):
  // with a file open, an outside write to it must show up in the editor
  // after leaving and re-entering the surface (activation revalidation);
  // the draft-conflict lifecycle (banner → Keep → suppression re-arm →
  // Load) rides the same setup, and a Ctrl+S with a pending divergence
  // must ask (native dialog, driven by a main-process patch) instead of
  // silently overwriting. The harness writes the file bytes directly —
  // bypassing the app's FS gateway, a genuinely external change — and
  // restores them in the finally. The chat is addressed by
  // [data-chat-id="<first directory>"] — since 3.9.3 the picker lists
  // conversations by recency, so the first PICKER item may be a dir-less
  // chat; the class fallback (first .chat-dir-item) picks the most
  // recent conversation, and joining its artifact with firstChatDir
  // self-guards via existsSync.
  let invalidationDone = false
  const artifactItem = await window
    .waitForSelector('.artifact-item', { timeout: 5000 })
    .catch(() => null)
  if (workspaceRoot && artifactItem) {
    const relPath = await artifactItem.getAttribute('title')
    const absPath =
      firstChatDir && relPath ? path.join(workspaceRoot, firstChatDir.name, relPath) : null
    if (absPath && fs.existsSync(absPath)) {
      const originalBytes = fs.readFileSync(absPath)
      try {
        await artifactItem.click()
        const opened = await window
          .waitForSelector('.cm-content', { timeout: 5000 })
          .catch(() => null)
        if (!opened) {
          console.log('[e2e] External-invalidation check skipped: artifact did not open')
        } else {
          const marker = `external-invalidation-marker-${Date.now()}`
          fs.writeFileSync(absPath, Buffer.concat([originalBytes, Buffer.from(`\n${marker}\n`)]))
          await window.click('.editor-toggle')
          await window.waitForSelector('.editor-view', { state: 'hidden', timeout: 5000 })
          await window.click('.editor-toggle')
          await window.waitForSelector('.editor-view', { timeout: 5000 })
          // CodeMirror virtualizes long files: .cm-content's textContent
          // holds only the viewport lines and the marker sits at EOF — poll
          // WITH a scroll to the bottom (a reload landing after a one-shot
          // scroll could leave the marker just past the scroll position).
          const scrollAndHas = (expected) =>
            window.waitForFunction(
              (text) => {
                const scroller = document.querySelector('.cm-scroller')
                if (scroller) scroller.scrollTop = scroller.scrollHeight
                return document.querySelector('.cm-content')?.textContent?.includes(text)
              },
              expected,
              { timeout: 5000 }
            )
          await scrollAndHas(marker)
          console.log('[e2e] External file change picked up after surface re-entry')
          invalidationDone = true

          // Draft-conflict lifecycle: a draft plus a newer external write
          // raises the banner; "Keep my draft" suppresses exactly that disk
          // version; a THIRD write re-arms the question; "Load disk
          // version" takes a fresh read and drops the draft. The typed text
          // goes to EOF (Ctrl+End) so the bottom-scrolled viewport renders
          // it; post-toggle assertions reuse scrollAndHas because the
          // scroller resets to the top while display:none.
          const toggleSurface = async () => {
            await window.click('.editor-toggle')
            await window.waitForSelector('.editor-view', { state: 'hidden', timeout: 5000 })
            await window.click('.editor-toggle')
            await window.waitForSelector('.editor-view', { timeout: 5000 })
          }
          const typedMarker = `typed-${Date.now()}`
          await window.click('.cm-line >> nth=-1')
          await window.keyboard.press('Control+End')
          await window.keyboard.type(typedMarker)
          fs.appendFileSync(absPath, `\nexternal-invalidation-marker-2-${Date.now()}\n`)
          await toggleSurface()
          await window.waitForSelector('.disk-conflict', { timeout: 5000 })
          console.log('[e2e] Draft + external write raised the conflict banner')
          await window.click('.disk-conflict-actions button:last-child') // Keep my draft
          await window.waitForSelector('.disk-conflict', { state: 'hidden', timeout: 5000 })
          await scrollAndHas(typedMarker)
          const marker3 = `external-invalidation-marker-3-${Date.now()}`
          fs.appendFileSync(absPath, `\n${marker3}\n`)
          await toggleSurface()
          await window.waitForSelector('.disk-conflict', { timeout: 5000 })
          console.log('[e2e] A newer external write re-armed the conflict banner')
          await window.click('.disk-conflict-actions button:first-child') // Load disk version
          // The load re-reads the file asynchronously; the poll tolerates
          // the IPC round-trip and scrolls the fresh EOF marker into view.
          await scrollAndHas(marker3)
          const typedGone = await window.evaluate(
            (expected) => !document.querySelector('.cm-content')?.textContent?.includes(expected),
            typedMarker
          )
          if (!typedGone) throw new Error('Load disk version kept the draft text')
          console.log('[e2e] Conflict lifecycle OK (raise → keep → re-arm → load)')

          // Save-time guard (3.9.2): Ctrl+S with a pending divergence must
          // not silently overwrite the newer disk version — the native
          // question decides (Cancel keeps the disk, Overwrite lands the
          // draft, Load drops the draft for a fresh read); a clean stale
          // buffer reloads silently. The dialog is driven by patching
          // dialog.showMessageBox in the main process (restored in the
          // inner finally, so the exit dialog keeps working afterwards).
          const dialogPatched = await app.evaluate(({ dialog }) => {
            const g = globalThis
            g.__origShowMessageBox = dialog.showMessageBox
            g.__dialogResponses = []
            g.__dialogCalls = []
            const mock = async (opts) => {
              const resp = g.__dialogResponses.shift() ?? 2
              g.__dialogCalls.push({ m: opts?.message ?? '?', t: Date.now(), resp })
              return { response: resp, checkboxChecked: false }
            }
            dialog.showMessageBox = mock
            // A silently failed assignment (non-writable property) would
            // surface as a real native dialog and a hung run — verify.
            return dialog.showMessageBox === mock
          })
          if (!dialogPatched) {
            throw new Error('could not patch dialog.showMessageBox in the main process')
          }
          const pushDialogResponse = (response) =>
            // electronApp.evaluate passes (electron, arg) — the response
            // is the SECOND parameter.
            app.evaluate((_electron, r) => globalThis.__dialogResponses.push(r), response)
          const dialogCallCount = () => app.evaluate(() => globalThis.__dialogCalls.length)
          const diskHas = async (text, want, timeoutMs = 5000) => {
            const deadline = Date.now() + timeoutMs
            for (;;) {
              const has = fs.readFileSync(absPath, 'utf8').includes(text)
              if (has === want) return true
              if (Date.now() > deadline) return false
              await new Promise((r) => setTimeout(r, 100))
            }
          }
          try {
            const guardMarker = `guard-${Date.now()}`
            await window.click('.cm-line >> nth=-1')
            await window.keyboard.press('Control+End')
            await window.keyboard.type(guardMarker)
            fs.appendFileSync(absPath, `\nexternal-guard-marker-${Date.now()}\n`)
            // Key delivery log for the failure dumps below.
            await window.evaluate(() => {
              const w = window
              w.__keyLog = []
              w.addEventListener(
                'keydown',
                (e) => w.__keyLog.push(`${e.key}:ctrl=${e.ctrlKey}:dp=${e.defaultPrevented}`),
                true
              )
            })
            // Cancel: the draft must NOT reach the disk.
            await pushDialogResponse(2)
            await window.keyboard.press('Control+s')
            const cancelDeadline = Date.now() + 5000
            while ((await dialogCallCount()) < 1) {
              if (Date.now() > cancelDeadline) {
                throw new Error('save-time guard did not ask on Ctrl+S')
              }
              await new Promise((r) => setTimeout(r, 100))
            }
            if (fs.readFileSync(absPath, 'utf8').includes(guardMarker)) {
              throw new Error('Cancel still wrote the draft to disk')
            }
            console.log('[e2e] Save-time guard: Cancel kept the disk version untouched')
            // Overwrite: the draft lands, the editor goes clean.
            await pushDialogResponse(0)
            await window.keyboard.press('Control+s')
            if (!(await diskHas(guardMarker, true))) {
              const debug = {
                dialogCalls: await app.evaluate(() => globalThis.__dialogCalls ?? []),
                queueLeft: await app.evaluate(() => (globalThis.__dialogResponses ?? []).length),
                keyLog: await window.evaluate(() => window.__keyLog ?? null),
                editorError: await window.evaluate(
                  () => document.querySelector('.editor-error')?.textContent ?? null
                ),
                saveDisabled: await window.evaluate(() => {
                  const save = document.querySelector('.editor-save')
                  return save instanceof HTMLButtonElement ? save.disabled : null
                }),
                bannerVisible: await window.isVisible('.disk-conflict'),
                bufferHasMarker: await window.evaluate(
                  (expected) =>
                    document.querySelector('.cm-content')?.textContent?.includes(expected) ?? null,
                  guardMarker
                ),
                diskTail: fs.readFileSync(absPath, 'utf8').slice(-160)
              }
              console.log('[e2e] Overwrite debug:', JSON.stringify(debug))
              throw new Error('Overwrite did not write the draft')
            }
            await window.waitForSelector('.editor-save:disabled', { timeout: 5000 })
            console.log('[e2e] Save-time guard: Overwrite wrote the draft')

            // Load (answer 1): the draft is dropped, the buffer takes a
            // fresh disk read, nothing is written.
            const loadMarker = `load-${Date.now()}`
            await window.click('.cm-line >> nth=-1')
            await window.keyboard.press('Control+End')
            await window.keyboard.type(loadMarker)
            const extBeforeLoad = `external-load-marker-${Date.now()}`
            fs.appendFileSync(absPath, `\n${extBeforeLoad}\n`)
            await pushDialogResponse(1)
            await window.keyboard.press('Control+s')
            await scrollAndHas(extBeforeLoad) // buffer took the fresh read
            const loadDropped = await window.evaluate(
              (expected) => !document.querySelector('.cm-content')?.textContent?.includes(expected),
              loadMarker
            )
            if (!loadDropped) throw new Error('Load kept the draft text in the buffer')
            if (fs.readFileSync(absPath, 'utf8').includes(loadMarker)) {
              throw new Error('Load wrote the draft to disk')
            }
            console.log('[e2e] Save-time guard: Load dropped the draft, took the disk')

            // Clean-stale reload: no draft, the disk moves, Ctrl+S asks
            // nothing and writes nothing — a wrong write here would
            // clobber the just-appended marker.
            const callsBefore = await dialogCallCount()
            const staleMarker = `external-stale-marker-${Date.now()}`
            fs.appendFileSync(absPath, `\n${staleMarker}\n`)
            await window.keyboard.press('Control+s')
            await scrollAndHas(staleMarker)
            if ((await dialogCallCount()) !== callsBefore) {
              throw new Error('Clean-stale save asked the conflict question')
            }
            if (!fs.readFileSync(absPath, 'utf8').includes(staleMarker)) {
              throw new Error('Clean-stale save clobbered the newer disk version')
            }
            await window.waitForSelector('.editor-save:disabled', { timeout: 5000 })
            console.log('[e2e] Save-time guard: clean-stale save reloaded silently')
          } finally {
            await app.evaluate(({ dialog }) => {
              const g = globalThis
              if (g.__origShowMessageBox) {
                dialog.showMessageBox = g.__origShowMessageBox
                delete g.__origShowMessageBox
                delete g.__dialogResponses
                delete g.__dialogCalls
              }
            })
          }
        }
      } finally {
        // Best-effort: leave no draft or open conflict behind — a dirty
        // draft pops the exit dialog and blocks app.close() below. Cleanup
        // must never mask the step's real result, so every probe is caught.
        try {
          // The probes only see the visible surface: a failure mid-toggle
          // leaves the editor hidden — re-activate it first.
          if (!(await window.isVisible('.editor-view'))) {
            await window.click('.editor-toggle', { timeout: 3000 })
            await window.waitForSelector('.editor-view', { timeout: 3000 })
          }
          // Force a revalidation (hide + show): a conflict pending WITHOUT
          // a visible banner (no trigger fired since the external write)
          // must surface now — clicking Save over it would pop the native
          // save-time dialog and wedge the cleanup.
          await window.click('.editor-toggle', { timeout: 3000 })
          await window.waitForSelector('.editor-view', { state: 'hidden', timeout: 3000 })
          await window.click('.editor-toggle', { timeout: 3000 })
          await window.waitForSelector('.editor-view', { timeout: 3000 })
          await window.waitForSelector('.disk-conflict', { timeout: 2000 }).catch(() => null)
          if (await window.isVisible('.disk-conflict')) {
            await window.click('.disk-conflict-actions button:first-child', { timeout: 3000 })
            await window
              .waitForSelector('.disk-conflict', { state: 'hidden', timeout: 3000 })
              .catch(() => {})
          } else if (
            await window.evaluate(() => {
              const save = document.querySelector('.editor-save')
              return save instanceof HTMLButtonElement && !save.disabled
            })
          ) {
            await window.click('.editor-save', { timeout: 3000 })
            await window.waitForSelector('.editor-save:disabled', { timeout: 3000 }).catch(() => {})
          }
        } catch {
          // best-effort cleanup
        }
        fs.writeFileSync(absPath, originalBytes)
      }
    }
  }
  if (!invalidationDone) {
    console.log('[e2e] External-invalidation check skipped: no openable artifact in the profile')
  }

  await window.click('.editor-toggle')
  if (networkOk) {
    await window.waitForSelector('webview.kimi-webview', { timeout: 5000 })
  } else {
    await window.waitForSelector('.offline-chat-view', { timeout: 5000 })
  }
  // Keep-mounted editor: it leaves the visible surface but stays in the DOM.
  await window.waitForSelector('.editor-view', { state: 'hidden', timeout: 5000 })
  console.log('[e2e] Editor surface hidden, previous surface restored')

  await app.close()
  app1Closed = true

  // 8) Offline boot → online transition. Relaunch with forceOfflineMode
  // preset in the settings file, flip the title-bar toggle, and require the
  // loading overlay to DETACH — regression for the transition hanging on
  // the spinner when the webview first mounts after an offline boot (its
  // load listeners never attached, so did-finish-load never cleared
  // isLoading). The preset lives inside the outer try: whatever fails from
  // here on, the finally restores the original settings bytes.
  fs.writeFileSync(
    settingsFile,
    JSON.stringify({ ...savedSettings, forceOfflineMode: true }, null, 2)
  )
  const app2 = await electron.launch({ args: launchArgs, chromiumSandbox: !noSandbox })
  try {
    const window2 = await app2.firstWindow()
    await window2.waitForSelector('.offline-chat-view', { timeout: 15000 })
    console.log('[e2e] Offline boot: offline chat view shown')
    // Lazy mount (3.5.7): a forced-offline boot must render NO webview —
    // the forced flag arrives async, and an early mount would waste a load.
    const webviewCountBefore = await window2.evaluate(
      () => document.querySelectorAll('webview').length
    )
    if (webviewCountBefore !== 0) {
      throw new Error(`Expected no webview before the transition, found ${webviewCountBefore}`)
    }
    if (networkOk) {
      await window2.click('.force-offline-toggle')
      await window2.waitForSelector('webview.kimi-webview', { timeout: 15000 })
      // kimi.ai's full load in a fresh profile measured ~90 s on
      // 2026-12-03 (was <30 s earlier the same day) — the timeout guards
      // against a hang, it must not race the site's current weight.
      await window2.waitForSelector('.loading-overlay', { state: 'detached', timeout: 150000 })
      console.log('[e2e] Offline boot → online: webview loaded, loading overlay detached')
    } else {
      console.log('[e2e] Offline boot → online transition skipped: kimi.ai unreachable')
    }
  } finally {
    await app2.close()
  }

  console.log('[e2e] PASS')
} finally {
  if (!app1Closed) await app?.close()
  if (settingsFile && live) {
    if (originalSettingsRaw !== null) {
      fs.writeFileSync(settingsFile, originalSettingsRaw)
    } else {
      // No settings.json existed before the run: step 8 created one — remove
      // it rather than leave a forced-offline file the profile never had.
      fs.rmSync(settingsFile, { force: true })
    }
  }
  // The hermetic profile and the seeder app are throwaway by design.
  if (fixtureDir) fs.rmSync(fixtureDir, { recursive: true, force: true })
  if (seederAppDir) fs.rmSync(seederAppDir, { recursive: true, force: true })
}
