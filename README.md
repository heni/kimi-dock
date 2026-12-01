<p align="center">
  <img src="./build/icon.png" width="120" alt="Kimi Dock logo" />
</p>

<h1 align="center">Kimi Dock</h1>

<p align="center">
  <b>Desktop dock for <a href="https://kimi.ai">Kimi AI</a> on a Kimi Code Plan subscription</b><br>
  OAuth device-flow login · Sandboxed webview · Linux deb with AppArmor
</p>

<p align="center">
  <a href="https://github.com/heni/kimi-dock/blob/main/LICENSE">
    <img src="https://img.shields.io/github/license/heni/kimi-dock?style=flat-square&color=green" alt="License" />
  </a>
  <img src="https://img.shields.io/badge/Electron-191970?style=flat-square&logo=Electron&logoColor=white" alt="Electron" />
  <img src="https://img.shields.io/badge/TypeScript-007ACC?style=flat-square&logo=typescript&logoColor=white" alt="TypeScript" />
  <img src="https://img.shields.io/badge/React-20232A?style=flat-square&logo=react&logoColor=61DAFB" alt="React" />
</p>

<p align="center">
  <a href="#features">Features</a> •
  <a href="#installation">Installation</a> •
  <a href="#usage">Usage</a> •
  <a href="#keyboard-shortcuts">Shortcuts</a> •
  <a href="#development">Development</a> •
  <a href="#relationship-to-upstream">Upstream</a>
</p>

---

## Features

### Kimi Code Plan login (no API keys)

- **OAuth 2.0 Device Authorization Grant** against your [Kimi Code Plan](https://www.kimi.com)
  subscription — the app calls `api.kimi.com/coding/v1`, not the pay-per-token
  Moonshot Open Platform.
- **Token isolation** — the OAuth token lives only in the main process
  (`~/.config/kimi-dock/kimi-code.json`, mode 0600). The renderer never sees
  it; all API calls go through a validated IPC proxy.
- **Model picker** — the coding model list is fetched at login and selectable
  in Settings → Kimi Account.

### Kimi AI in a sandboxed webview

- **Native wrapper** — frameless window, system tray, `kimi://` deep links,
  window state persistence, desktop notifications.
- **Chromium sandbox kept on** — the webview runs sandboxed, and the deb
  ships an AppArmor profile granting `userns` to the binary (the pattern
  Ubuntu uses for its own Chromium package), so the sandbox survives on
  Ubuntu ≥ 23.10 without setuid helpers.
- **Strict CSP** — content security policy enforced for the webview and the
  shell, limited to the `kimi.ai`/`kimi.com`/`api.kimi.com` origins.

### Resilient chat

- **Auto-recovery** — automatic reload with backoff when the webview fails to
  load.
- **Local chat** — an offline-mode chat view that talks to the Kimi Code API
  through the same OAuth session; replies stream in token-by-token and can
  be stopped mid-generation (the partial reply is kept).
- **Conversation history** — conversations are stored locally (IndexedDB),
  searchable from the sidebar; import/export as JSON in Settings.
- **Offline access to history** — past conversations stay readable and
  searchable without network. Sending messages requires network (they go
  through the Kimi Code API).

### Artifact editor and run console

- **Artifacts per chat** — every conversation has a directory in the
  workspace folder (created on the first artifact); the editor surface
  edits those files (CodeMirror, markdown preview with split, in-memory
  drafts), the chat picker lists every conversation — even ones without
  artifacts yet — and the header switches between them. The editor picks
  up external changes to the open file (AI tooling writes, other tools)
  on surface activation and window focus — asks before touching an
  unsaved draft when the disk diverges from it, and never lets a save
  silently overwrite a newer disk version (a native Overwrite / Load /
  Cancel question).
- **Run console** — run the current file (`/bin/bash -c`, streamed output,
  no stdin); the command resolves from a built-in table, overridable per
  chat via `run.json`, overridable ad hoc by editing the command line.
- **Chat tooling** — every offline chat has tools over its own directory
  (no buttons to arm, no markers): `read` (files, manifests, unsaved
  buffers marked as such), `write` (refused while a file has unsaved
  changes; `.out/`, `.snapshots/` and unsolicited `.rules.md` writes are
  always refused), `run` (sandboxed by bubblewrap: no network, no host
  paths — the only writable places are the chat directory and a private
  /tmp that dies with the run; output and duration caps),
  `get_run_output`, `search`, and a lazy `tooling_rules()` skill.
  Oversized results offload to the hidden `.out/` layer with a pointer.
  `.rules.md` — the chat rules — rides the system layer on every request.
  Resource boundaries are named, visible and enforced in the background:
  the chat header shows context / transcript / service-disk counters,
  service layers rotate out by TTL and caps (young files protected, the
  live output pointer pinned), tool runs and the run panel share one
  global concurrency pool with turn deadlines, and every enforcement
  event lands in the service log — Settings → Advanced tunes all of it.
  Long chats stay cheap: older turns can be collapsed into a model-written
  summary that replaces the prefix in requests only — the transcript
  keeps everything, and deleting the summary restores the full prefix.
- **✨ Ask AI** — one click prefills a question about the current file's
  last run into the owning chat's composer (you review and send it). The
  chat header shows the tooling state (directory state, rules chip); in
  an empty chat the button bootstraps the first artifact instead (the
  directory appears on the first write).

### Clipboard bridge

- Renderer code can read the system clipboard as **plain text, native HTML,
  rich text (RTF returned as an HTML fragment), or images (data URLs)**, and
  write text/HTML/images back — through two enum-restricted IPC handlers in
  the main process. Writes are size-capped and failed image decodes are
  reported.

## Installation

Kimi Dock targets **Linux** and ships as a `.deb`. The package is
**architecture-specific** — it bundles a native Electron binary — so use
the package matching your machine's architecture (`dpkg
--print-architecture` prints `amd64` on x86-64, `arm64` on ARM).

Build from source:

```bash
git clone https://github.com/heni/kimi-dock.git
cd kimi-dock
npm ci
npm run build:linux        # builds for the host machine's architecture
sudo apt install ./dist/kimi-dock_*_"$(dpkg --print-architecture)".deb
```

To build for a _different_ architecture than the host's, pass the target
to electron-builder — `--x64` produces `..._amd64.deb`, `--arm64`
produces `..._arm64.deb`:

```bash
npm run build && npx electron-builder --linux deb --x64
```

The app has no native npm dependencies, so cross-building needs no extra
toolchain — but a package built for another architecture cannot be
launched on the build host; verify it on the target machine.

The package's postinst installs the AppArmor profile
(`/etc/apparmor.d/kimi-dock`) and reloads it, so the Chromium sandbox works
out of the box; prerm removes the profile on uninstall.

Runtime dependencies are the usual Electron/X11 set (GTK 3, libnotify,
libnss3, libasound2, …) and are declared as deb dependencies.

## Usage

1. Launch **Kimi Dock** — the main window shows the Kimi AI web app.
2. Open **Settings → Kimi Account** and start the device-flow login: the app
   shows a verification URL and a user code; authorize in your browser.
3. Pick a coding model in the same tab.
4. Chat normally; conversations are saved locally and appear in the sidebar
   (`Ctrl+Shift+S`).

Data controls (Settings → Privacy): clear cache, cookies, conversation
history, or everything — the OAuth session is cleared with "all data".

## Keyboard shortcuts

Press `F1` (or the title-bar `?`) in the app for the built-in list.

| Shortcut             | Action                                         |
| -------------------- | ---------------------------------------------- |
| `Ctrl + ,`           | Open Settings                                  |
| `Ctrl + Shift + S`   | Toggle conversation sidebar                    |
| `Ctrl + S`           | Save the current file (artifact editor)        |
| `Ctrl + F5`          | Run the current file (artifact editor)         |
| `Ctrl + Tab`         | Next artifact (artifact editor)                |
| `Ctrl + Shift + Tab` | Previous artifact (artifact editor)            |
| `Ctrl + K S`         | Save all drafts of this chat (artifact editor) |
| `Ctrl + Shift + V`   | Markdown: toggle edit / preview                |
| `Ctrl + K V`         | Markdown: toggle the split view                |
| `F1`                 | Keyboard shortcuts & help                      |

## Development

```bash
npm ci               # install (rebuilds native deps)
npm run dev          # dev mode with HMR
npm run check        # typecheck + lint + build
npm run test:e2e     # Playwright smoke: shell, OAuth session, webview, clipboard
```

`test:e2e` launches the built app against your real desktop session: the
Chromium sandbox must be allowed to start (on Ubuntu ≥ 23.10 install the
AppArmor profile from `packaging/apparmor/` for the dev Electron binary —
same content as the deb ships), and the OAuth check expects a logged-in
session in `~/.config/kimi-dock`.

### Architecture

Three processes, data flowing one way: renderer → preload → main.

```
src/
├── main/            # main process: window, tray, IPC handlers, CSP
│   ├── index.ts     #   app shell + validated IPC surface
│   ├── kimi-oauth.ts#   Kimi Code OAuth device flow + token lifecycle
│   └── clipboard.ts #   clipboard read (text/HTML/RTF→HTML/image),
│                      #   write (text/HTML/image)
├── preload/         # contextBridge: the only renderer→main API (window.api)
└── renderer/        # React shell: title bar, webview, local (offline) chat,
                     # settings
```

Security posture: context isolation on, node integration off, renderer
sandboxed; every payload-bearing IPC handler validates its input; the API
proxy accepts no path other than `GET`/`POST /chat/completions`; files under
`userData` are resolved and confined to that directory.

## Relationship to upstream

Kimi Dock is a fork of [Virusilvester/kimi-desktop](https://github.com/Virusilvester/kimi-desktop)
(MIT). The fork replaces the upstream Moonshot API-key mode with Kimi Code
Plan OAuth, hardens the renderer-to-main bridge, adds the clipboard bridge,
and packages for Ubuntu as a `.deb` with AppArmor. Upstream remains the base for
webview-wrapper behavior; non-fork-specific fixes are intended to be
contributed back. Pre-3.0.0 history is upstream's — see
[CHANGELOG](./CHANGELOG.md).

## License

[MIT](./LICENSE)
