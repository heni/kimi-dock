# Changelog

All notable changes to this project will be documented in this file.

The format is based on [Keep a Changelog](https://keepachangelog.com/en/1.0.0/),
and this project adheres to [Semantic Versioning](https://semver.org/spec/v2.0.0.html).

## [3.10.11] - 2026-12-05

### Added

- **`[app state]` block in every offline-chat request** (design doc
  2026-12-05, after the 2026-12-03 incident: the model reported a file
  that never existed, with invented sizes, and claimed manifest checks it
  never ran): main appends a fresh machine-read snapshot as the last
  message of every request — the current date (with timezone) and the
  chat directory's top level (entry names, kinds, file sizes; hidden
  service classes aggregated to one line each; a missing directory named
  explicitly). No recursive walk — depth belongs to the `read` tool.
  Truncation past the new `stateSnapshotMaxEntries` budget (default 100)
  is explicit ("… and N more entries — call read() for the full
  manifest"). The block rides the request only — it is never persisted
  to the transcript, so it can never go stale.
- **Grounding core in the persistent system layer**: claims about files
  (existence, content, sizes, check results) come only from tool results
  and the `[app state]` block in the current request; numbers come from
  tool-result headers, never from memory or arithmetic; an action counts
  as done only when its result is in the turn's context; confirmed vs
  hypothesis vs could-not-verify is stated plainly; the `[app state]`
  block overrides anything the model remembers.
- **`tooling_rules()` additions**: verify-after-write (the write result
  is the proof — quote it, never re-read to prove; an invented report is
  checkable against the `[tool]` service log), the
  confirmed/hypothesis/unverifiable split, and the `[app state]` block
  contract (what it replaces — memory of earlier turns; what it does not
  — file contents, only `read`).
- **Compaction summarizer marks the unverified**: if the prefix claims an
  action was done without showing its verification, the summary must
  mark that claim as unverified.

### Changed

- The `write` tool description now states that its result is the
  confirmation of the write — the model should quote it, not re-read the
  file to prove it landed.

## [3.10.10] - 2026-12-04

### Changed

- **The turn iteration budget defaults to 30 (was 6), tunable up to 40**
  (owner report: 6 was too few for real tool-driven tasks). The budget
  remains the runaway-loop guard on the tasks axis; what changed is the
  price of hitting it — see below.

### Added

- **Iteration-budget pause with continuation** (owner directive: hitting
  the cap must not destroy the turn's work): exhausting
  `turnMaxIterations` no longer fails the turn. The agent loop returns its
  full wire state instead of throwing; main parks it (session-only, one
  per chat) and emits a `paused` stream event. The partial reply persists
  (the stopped-turn policy — real model output is kept), delivered
  messages settle as synced, and an amber notice offers **Continue** —
  resuming the same turn from the parked wire state (tool results are not
  re-paid) with a fresh budget window, resolved at click time so a
  Settings change takes effect — or **Dismiss**. A repeated cap pauses
  again (the notice accumulates the rounds). A fresh send in the chat
  forks the history and drops the parked state; an app restart forfeits
  the continuation but keeps the persisted partial reply. `.rules.md` is
  not re-applied on resume — the parked state already carries the note,
  and re-appending would duplicate it.

## [3.10.9] - 2026-12-03

### Added

- **Tool-call logging** (forensic gap: a chat model twice reported writing
  a file that never reached the disk, and the service log — which records
  streams, runs, disk and compaction events — had no tool-call record to
  check the claim against): every tool dispatch now writes one `[tool]`
  line to `service.log` — chat id, tool name, the key argument (path /
  command / pattern, truncated to 100 chars), the outcome
  (`ok` / `refused: <reason>` / `error: <reason>`), the duration and the
  result size in bytes. File contents and command output are never logged.
  Policy refusals are now marked on the wire (`{"error": …, "refused": true}`)
  so the log's refused/error classification reads a field, not the message
  wording. The reporting hook lives in the tooling dispatcher
  (`deps.logTool`), so a logging failure can never break the tool call
  itself.

## [3.10.8] - 2026-12-03

### Added

- **Copy the run console's output** (owner report: stdout/stderr was
  display-only — the global `user-select: none` blocked even manual
  selection): a ⧉ button in the run panel header copies the latest run's
  FULL output to the clipboard via a new `copy-run-output` IPC. Main reads
  the run's spool — now kept until the chat's next run instead of being
  unlinked at process exit (the temp reaper covers abandoned ones) — or
  the `.out/` recording when the spool was reaped, and fails honestly when
  neither exists. The display stays capped (100K chars); the copied text
  is the authoritative recording, with ✓/✗ feedback per the 3.5.5 copy
  pattern. `.run-output` is `user-select: text`, so manual selection works
  too. The e2e suite pins the whole chain (run `echo` → ⧉ → clipboard).

## [3.10.7] - 2026-12-02

### Fixed

- **No blind zone after compaction** (owner design review): the
  post-summary assembly was `summary + last K turns` with a SLIDING
  window, so turns that had been inside the freshness tail at compaction
  time — never seen by the summarizer — silently fell out of every
  request as K newer turns arrived. The assembly is now the
  field-consensus shape (Gemini `/compress`, Claude Code `/compact`):
  summary + EVERYTHING after it, uncapped. The invariant: every turn is
  either folded into a summary or present verbatim; growth between
  compactions is bounded by the auto-compact trigger and the refusal
  gate, not by dropping content. K (`transcriptWirePairsKeepTurns`)
  remains only as the freshness boundary at compaction time — the last K
  turns are not summarized and stay verbatim (a deliberate deviation
  from the field, which folds everything; a re-compaction folds them
  into the next summary). Fifteen new unit tests pin the invariant and
  its edge cases (exact freshness boundary, turn never split, pending
  message always in, re-compaction folding, deleting the newer of two
  summaries, undo after new turns, keepTurns=1, compact-first record,
  no compact role on the wire, the bounded re-compaction prefix, nothing
  to compact right after one, marker deletion mid-compaction) — the
  three discriminating ones RED-verified against the sliding-window
  formula.
- **Re-compaction stays possible on long chats** (found in review of the
  above): the summarizer's prefix on a re-compaction was the whole record
  from index 0 — including turns the previous summary had already folded
  (the record never shrinks) — so at the second hard-band crossing it
  exceeded `contextBudgetChars` and the prefix-budget gate refused,
  making re-compaction impossible for exactly the long chats the feature
  serves. The prefix now starts at the previous summary marker: the
  summarizer gets the previous summary's text plus the turns since,
  never the already-folded verbatim turns, so record growth alone no
  longer inflates the collapsed region — it can exceed the budget only
  when the post-summary segment itself does (then the same honest
  refusal applies). The first compaction (no marker) still prefixes
  from index 0, and `canCompact` is false right after a compaction with
  no new turns beyond the freshness tail.
- **An undo landing mid-compaction no longer re-folds the restored
  turns** (pre-existing since 3.10.3, found in review): the compaction
  insert re-checked only the K-window (first tail message id + length),
  so deleting the newest summary marker while its re-compaction's
  summarizer call was in flight went undetected when the post-marker
  segment held ≥ K turns, and the insert silently re-folded the turns
  the delete had just restored. The captured boundary now pins the
  newest marker's identity, and the insert re-checks it against the
  fresh record — the undo refuses the insert as 'boundary-moved'.

## [3.10.6] - 2026-12-02

### Fixed

- **Pre-compaction requests no longer drop turns older than K** (an owner
  acceptance question — "does the context estimate actually change after
  compaction?" — uncovered it): 3.10.3 applied the
  `transcriptWirePairsKeepTurns` window to EVERY request assembly, so a
  long chat before any compaction silently sent only the last K turns —
  the §4.1 non-evictable core (user and assistant messages) was dropped
  with no summary and no marker. The ≈% counter priced the same capped
  window, so it could not fall on compaction (it grew by the summary
  size), deleting the summary did not restore the full history, and the
  soft/hard triggers plus the interim refusal gate priced the window
  instead of the chat. The assembly is now two-regime per the §4.3
  addendum: full history before the first summary (the §4.1 interim
  until T2 lands fact-strings), summary + last K whole turns after it.
  The builder is extracted as the pure `buildRequestAssembly` shared by
  the send path, the counter and the tests; new unit tests pin both
  regimes and the counter falling on compaction / restoring on undo
  (RED-verified against the old always-cap formula).

## [3.10.5] - 2026-12-02

### Fixed

- **Visible compaction progress** (owner report on acceptance: clicking
  «Compact» looked like a hung UI): the summarizer call is one
  non-streaming request that can run for tens of seconds with no
  feedback. While a compaction runs — manual or automatic — the header
  button becomes a disabled «⇤ compacting…», the confirm strip shows a
  live status line with a spinner, and the suggestion banner's button
  disables. The indicator is per-chat: switching conversations never
  shows another chat's progress (ui-design §5/§10 — every async action
  has visible status).

## [3.10.4] - 2026-12-02

### Fixed

- **Compaction verb unified to «compact»:** the confirm and suggestion
  buttons said «Collapse» while the feature name, the header button and
  the service-log tag say «compact» — one action had two names. All UI
  labels now use «compact» («Compact», «Export, then compact»); behavior
  unchanged.

## [3.10.3] - 2026-12-01

### Added

- **Prefix compaction** (design doc 2026-11-29 §4.3 addendum): a chat's
  older turns can be collapsed into a summary written by the model. The
  summary replaces the prefix **only in the request assembly** — the
  transcript keeps every turn, and deleting the summary message restores
  the full prefix (deletion is the undo). The request assembly becomes:
  persistent system layer + `.rules.md` (fresh from disk, unchanged) + the
  summary as a marked context-only system message + the last K whole
  turns (`transcriptWirePairsKeepTurns`, turn boundaries never split).
  Re-compaction folds the previous summary's text into the new prefix.
  The summary never carries instructions and drives no control decision —
  quotas, rotation and counters stay deterministic; compaction events go
  to the service log.
- **Triggers:** a «⇤ compact» button in the chat header (with an
  export-then-collapse choice — the transcript exports to markdown via
  the native save dialog); a suggestion banner at ≥ `contextWarnSoft`;
  automatic compaction once per crossing of `contextWarnHard` (named
  toggle `contextAutoCompact`, default on). The summarizer call is one
  non-streaming request on the same OAuth session, bounded by the named
  `contextSummaryMaxChars` budget, with the chat directory manifest
  attached as ground truth; failures and degenerate summaries refuse
  honestly — the prefix stays, the chat keeps working.

## [3.10.2] - 2026-12-01

### Added

- **Disk watchdog** (design doc 2026-11-28 §8 + 2026-11-29 §5): the disk
  axis of the resource-control framework over the service layers of every
  chat directory (`.out/`, `.snapshots/`, `.tools/`). Initiated writes
  (the model's `write` into `.tools/`) are refused BEFORE the write when
  they would break the layer cap or the per-chat service budget, with the
  boundary named; machine writes (offloads, run spools) are
  write-then-enforce in the same beat. Rotation order is fixed by
  recovery cost — TTL (`.out/`) → per-layer caps → per-chat budget →
  the workspace-wide backstop (`workspaceServiceBudgetMB`), orphans
  first — LRU inside a layer, files younger than
  `youngFileProtectionMinutes` never touched. The live `.out/` pointer
  of a chat's journal is pinned against TTL and structurally verified on
  reads (rotated-away or externally modified outputs fail with a named
  error). Counters are dual-accounted: event increments between sweeps,
  incremental ticks (`sweepIntervalMinutes`) over dirty chats, full walks
  at startup and every `sweepFullWalkIntervalHours` (also the sleep
  catch-up), temp spool files reaped after `sweepReapTempHours`.
  `diskBounds.enabled=false` turns enforcement and rotation off while
  counters and sweeps keep working. Lowering a disk limit in Settings
  applies in the same save and reports what was rotated.
- **Unified process registry** (design doc 2026-11-29 §6.1): one registry
  for the tool `run` and the run panel. A global concurrency pool
  (`runMaxConcurrentGlobal`) refuses new starts with the budget named;
  per-chat tool runs stay serial by construction. A turn's absolute
  deadline (`turnMaxDurationSec`, monotonic clock) and the SSE stall
  timeout (`streamStallTimeoutSec`, now a named budget instead of a
  constant) interrupt the turn, kill its processes and settle honestly;
  interrupting/stopping always kills the turn's process tree. A pidfile
  in userData feeds the startup/sweep reaper: strays past
  `orphanProcessGraceMin` are killed only when pid AND process start
  time match (a reused pid is never touched). The run journal is now a
  ring of `journalMaxRuns` per chat.
- **Axis counters in the chat header** (design doc §9): three text
  counters with different forms — context `≈%` (local char count over
  the request assembly, chars-per-token self-calibration), transcript
  `X / Y MB` (`transcriptMaxMB`), service disk `X / 256 MB`
  (`serviceBudgetPerChatMB`) — each with the shared band logic (calm /
  warn at the axis warn ratio / over), clickable into Settings →
  Advanced. An active turn shows its running tool-call count. Settings →
  Advanced gains a Disk Usage block: workspace service bytes against the
  global backstop plus filesystem free space.
- **Service log** (design doc §7): main's operational log in userData
  (`service.log`) — stream starts, context-gate refusals, precheck/jail
  refusals, rotation and backstop events, process registry actions,
  budget clamps — with size-based rotation (`logMaxMB`/`logKeepFiles`).

## [3.10.1] - 2026-11-30

### Added

- **Chat tooling — six tools on every offline chat** (design doc
  2026-11-28 §4, capability derived from the chat↔directory binding): a
  chat always has `read` (files with disk/buffer headers, directory
  manifests, unsaved-buffer priority), `write` (full create/overwrite,
  parent dirs on demand, refused on unsaved buffers, on `.snapshots/` and
  `.out/` always, and on `.rules.md` unless the turn's user message names
  the rules), `run` (P0: a deterministic command precheck — escapes,
  download-pipe-execute, unbounded destructive deletes — plus a
  bubblewrap jail with no network, a read-only system profile, a private
  /tmp, output and duration caps; a missing sandbox is a safe refusal,
  never an unjailed run), `get_run_output` (per-chat run journal with
  `.out/` pointers for large outputs), `search` (regex with line numbers,
  hidden classes skipped, capped results offloaded), and `tooling_rules()`
  (the lazy skill). Oversized tool results offload to the hidden `.out/`
  layer with a pointer and head/tail slices; the layer rotates by the
  named disk budgets (TTL, file count, bytes, young-file protection).
  The run console tees output to a bounded spool: small runs never touch
  the disk, large ones land in `.out/` with a pointer.
- **Persistent system layer + `.rules.md`** (design doc §5): a short
  identity/boundary layer rides every offline request; `.rules.md` (when
  it exists) is re-read from disk and appended per request, truncated to
  the named `rulesMaxBytes` with a visible marker. The chat header shows
  the tooling state: the capability line, the directory state (files /
  empty / not yet created), and a rules chip that opens (or creates)
  `.rules.md` in the editor.
- **Interim context gate** (design doc 2026-11-29 §10 T1): the assembled
  request is measured before dispatch; at ≥ `contextBudgetChars` the send
  is refused with a named state and its paths (new chat, export, delete
  messages). The chars-per-token estimate self-calibrates from API usage
  (sliding average, clamped to [2; 8], kept in memory + userData — never
  a budget override). The ordinary send path now enforces
  `messageMaxChars` too (previously steering-only). Class-based assembly
  eviction stays T2.
- **Chat header visibility** for the tooling (design doc §6) and unit
  tests for every tool and mechanism against real temporary directories
  — including live bubblewrap confinement tests (no network, no host
  paths, private /tmp, output cap, timeout) that run wherever the
  sandbox is available.

### Changed

- **✨ Ask AI is a pure composer prefill** (design doc §6): the button
  puts its question into the chat composer for the user to review and
  send — no auto-send, no message markers. The persisted
  `forceOfflineMode` setting is no longer mutated as a side effect:
  from the online view the chat surface is shown via a session-only
  offline state (explicit "Back to kimi.ai" action, the persisted
  toggle untouched). Cross-chat targeting is out of the MVP (design doc
  C.14): Alt+click is removed, the question always belongs to the
  artifact's own chat.
- **Tool iteration cap** comes from the `turnMaxIterations` budget
  (registry) instead of a hard-coded constant.

### Removed

- **The run-help marker machinery**: `Message.runHelp`,
  `runHelpPassInfo`, the sticky one-shot skill, and the five run-help
  tools (`read_artifact`, `write_artifact`, `list_artifacts`,
  `get_run_json`, and the old `get_run_output` shape) are replaced by
  the six tools above; old records carry the dead field without effect.
  The IPC payload is `tooling` now (`runHelp` retired); the
  `run-help-artifact-written` event is `tooling-artifact-written`.

## [3.10.0] - 2026-11-30

### Added

- **Per-chat send queues** — the offline chat's global serial queue is
  gone: each conversation's turn runs independently, so a reply in one
  chat never blocks another (design doc 2026-11-29 §6.2, decision C.10
  of the tooling doc). Streaming state is per-chat: the typing
  indicator, the provisional bubble and the ■ stop button all follow
  the conversation they belong to.
- **Turn steering (corrections mid-turn)** — a message sent while its
  own chat's turn is running is delivered to the model at the next
  tool-call boundary: everything queued before one boundary merges into
  a single correction block (at most one insertion per boundary), and
  the agent loop continues the same turn with it. Blocks the turn ended
  before delivering return to the queue and go out as the next turn —
  for a tool-less turn the nearest boundary is the turn's end. The
  consumed/unconsumed split is settled by a count in the stream's done
  event, so delivery state is exact, never guessed.
- **Crash semantics for interrupted turns** — a message that left the
  queue is now persisted as `syncing` (in flight), distinct from merely
  queued. At startup every conversation holding `syncing` messages is
  closed honestly: the messages stay visible as delivered (the app
  never re-sends them automatically — their requests consumed quota),
  and one marker records the interruption in the transcript; queued
  messages stay queued. Failures and stop-before-dispatch return
  in-flight messages to the queue, as before.
- **Budget registry (L0/L1/L2)** — every resource-control parameter of
  the resource-control design doc §8 (all three axes: disk, context,
  tasks) lives in one registry with a name, default and valid range —
  no nameless numbers. L1 overrides go in `settings.json` under
  `budgets`; out-of-range values are clamped to the nearest legal value
  with a visible warning (returned by the save API, logged by main,
  shown inline by the editor), never applied silently. Mutual
  constraints hold after resolution: `serviceBudgetPerChatMB` is at
  least the sum of the layer limits, and `contextWarnSoft` stays below
  `contextWarnHard`. L2: a "Resource Limits" section in Settings →
  Advanced renders the registry (grouped by axis) with per-parameter
  editors; values back at default drop the override.

### Removed

- **Dead settings `cacheSize` and `maxHistoryDays`** — removed by
  migration, not inherited (design doc 2026-11-29 A.4): `settings.json`
  still holding either key is rewritten without it on load. Chat
  auto-deletion does not exist (`maxHistoryDays` had nothing to drive),
  and the cache setting never drove anything. The orphaned
  `clearOldConversations` store method goes with them.

## [3.9.4] - 2026-11-28

### Added

- **✨ Ask AI bootstraps the first artifact** — in a brand-new chat the
  button used to be dead without an open file ("Open a file to ask about
  it"), and main rejected run-help for a chat whose directory does not
  exist yet (degrading the request to no tools). Both blockers are gone:
  the button is live in an empty chat (a dedicated trigger tells the
  model to create the first file on the user's next request), and the
  run-help tools accept a missing directory — `list_artifacts` answers
  with an empty list, `write_artifact` creates the directory on demand.
  The skill now explains the empty-chat case to the model.
- e2e: the picker probe asserts the Ask AI button is enabled in an
  empty chat.

## [3.9.3] - 2026-11-28

### Added

- **The artifact chat picker lists conversations, not directories** —
  previously a brand-new chat was invisible until its first artifact
  created the directory (chicken-and-egg: nothing to select, nothing to
  create into). The picker now merges every offline conversation (most
  recent first, mirroring the sidebar; directory-less chats read "no
  artifacts yet" and are fully selectable — their directory is created
  on the first file) with orphan directories (artifacts of deleted
  conversations, listed by name). The editor sidebar header shows the
  open chat's title and works as a chat switcher (back to the picker),
  so the association is visible and switching needs no detour through
  the chat surface.
- e2e: a picker step — a directory-less conversation is selectable and
  its first created file mkdirs the directory (self-cleaning probe).

## [3.9.2] - 2026-11-27

### Added

- **Save-time conflict guard** — a save never silently overwrites a disk
  version the buffer does not know (the editor consensus: VS Code asks
  at save time, Sublime after an edit-time ignore, Vim on a moved
  timestamp). Every save reads the disk first and reconciles through the
  same decision the revalidation uses (`decideExternalChange` on the
  single-file path, the same rule inline in save-all): a clean stale
  buffer just takes the disk version; a draft whose disk moved away from
  its baseline raises a native question — **Overwrite Disk Version** /
  **Load Disk Version** (a fresh read at click time) / **Cancel**
  (default) — that works from any surface, unlike the editor-surface
  banner. "Keep my draft" in the banner suppresses exactly the shown
  disk version: saving after it overwrites without re-asking (Sublime
  ignore semantics, now stated in the button tooltip). Ctrl+K S
  (save-all) skips diverged drafts instead of writing them, reports
  them, and re-raises the banner for the open file.
- e2e: the save-time guard step (Cancel leaves the disk untouched,
  Overwrite lands the draft, Load takes a fresh disk read, a clean stale
  buffer reloads silently) with the native dialog driven by a
  main-process patch.

## [3.9.1] - 2026-11-26

### Added

- **The editor invalidates its buffer on external file changes** — the
  open file is re-read from disk when the editor surface becomes visible
  and when the window regains focus, and run-help writes reconcile
  through the same path. A clean buffer reloads silently; when the file
  has an unsaved draft and the disk moved away from the draft's baseline
  (an AI write or an external program), a banner asks instead of
  silently picking a side: "Load disk version" or "Keep my draft"
  (suppressed until the disk changes again). Previously the draft
  silently masked the AI's write and the next save destroyed it, and
  changes made outside the app never showed up until the file was
  reopened.
- e2e: an external-write invalidation step (self-restoring).

### Fixed

- **Ctrl+S now saves from any surface** — the shortcut was gated on the
  editor being visible, so the run-help write refusal ("save (Ctrl+S)
  and retry") instructed a dead key while the user sat on the chat
  surface. The editor-only shortcuts (chords, Ctrl+F5, Ctrl+Tab, preview
  keys) stay gated.

## [3.9.0] - 2026-11-26

### Added

- **AI run-help reads the live editor buffers** — every request of a
  run-help conversation pushes the chat's unsaved drafts to main, so
  `read_artifact` returns the buffer the user is actually looking at
  instead of the stale disk. Every read starts with a header line naming
  the source ("on disk" / "unsaved editor buffer"), the byte size and the
  modification time; `list_artifacts` names the files with unsaved
  buffers; the ✨ trigger flags a dirty file up front.
- **`write_artifact` tool** — the run-help assistant can create or
  overwrite files inside the chat directory (full content, 32 K-char
  cap). A write is refused while the target has unsaved editor changes —
  the model asks for a save (Ctrl+S) and retries, so unsaved work is
  never silently overwritten — and the open editor reloads a written
  file automatically. All run-help tool paths, reads and writes alike,
  are now confined by a symlink-aware (realpath) check on top of the
  lexical one.

### Changed

- **The run-help skill rides every pass of a marked conversation** (was:
  the trigger's request only) — the API is stateless, and follow-ups are
  exactly where the model answered from stale memory of earlier reads.
  The skill now carries the freshness contract (re-read in the current
  turn before quoting; quote the header's size/mtime, never compute
  them; never claim an unread re-read) and the actual run.json schema,
  so the model stops inventing the format.

## [3.8.0] - 2026-11-26

### Added

- **✨ Ask AI in the run console** — one click asks the AI about the
  current file's last run in the chat that owns the artifacts (Alt+click:
  in a fresh conversation). The trigger message stays in the history; the
  model answers through the tool-calling agent loop — the run's command,
  exit code and output tails, the chat's files and its run.json are
  available to it read-only — and the answer streams. Follow-up questions
  in the same conversation keep tool access; the run-help skill rides
  only the trigger's request. The button highlights after a failed run
  and is disabled with an explaining tooltip when logged out. If the
  offline chat is not visible (online and not forced), asking flips the
  persisted force-offline flag on — the title-bar badge shows it, one
  click flips back.
- The run console reports the command's source level (built-in /
  run.json / free-form) to the run-help tools.

## [3.7.0] - 2026-11-26

### Added

- **Tool-calling core in main (dark)** — the AI run-help infrastructure,
  not yet reachable from the UI (the ✨ button ships separately): an
  OpenAI-style agent loop over the streaming path (≤ 6 iterations; tool
  rounds are consumed inside main, the final answer streams as ordinary
  deltas), four read-only tools confined to the chat directory
  (`get_run_output`, `read_artifact`, `list_artifacts`, `get_run_json`),
  and a per-chat last-run record teed off the run console (command,
  source level, exit code, capped stdout/stderr tails). The
  `kimi-api-stream-start` payload gains a validated `runHelp` field.
  Covered by new unit tests (dispatch, streamed tool_calls assembly,
  the agent loop).

### Removed

- **The generic `kimi-api-request` proxy** — consumer-less since the
  offline chat moved to streaming in 3.6.0 (the tool loop runs
  main-side); the authenticated surface is removed rather than kept
  dark.

## [3.6.0] - 2026-11-26

### Added

- **Streaming replies in the offline chat** — the answer grows
  token-by-token instead of appearing as one block after the full
  generation: the typing indicator covers the send → first-token gap
  (the model's reasoning phase), then a provisional bubble renders the
  partial markdown live. Only the completed reply is persisted; a stream
  failure is an ordinary send failure (dismissible notice, the message
  stays queued for a retry).
- **Stop generating** — while a reply streams, the send button becomes
  ■: stopping keeps the partial reply (real model output); stopping
  after the request went out but before the first token delivers the
  message with no reply appended; stopping while the request is still
  being prepared leaves the message queued for the next send.

### Changed

- The offline chat's message list is a log region (`role="log"`,
  `aria-busy` while a reply generates) per the UI design doc's
  accessibility minimum.

## [3.5.12] - 2026-11-25

### Fixed

- **Ctrl+K V toggles the markdown split** instead of only enabling it —
  the split is a mode of the same pane, so it now behaves like its
  sibling Ctrl+Shift+V (split → edit, anything else → split). The 3.5.0
  implementation followed VS Code's command name, where the target is a
  tab, not a mode.

## [3.5.11] - 2026-11-25

### Changed

- **Test hardening, no behavior change** — the two decision cores that
  lived inside components (artifact cycling for Ctrl+Tab; the online
  transition's spinner/reload decision) are extracted into pure modules
  (`artifactNav`, `transition`) and covered by 12 unit tests: wrap
  directions, not-in-list states, single/empty lists, wedged failed loads,
  retry-in-flight, error-over-retry dominance.

## [3.5.10] - 2026-11-25

### Fixed

- **The exit warning no longer triggers GNOME's "not responding" banner** —
  the drafts question was a window-modal dialog attached to the very
  window whose close had just been cancelled — the suspected trigger of
  GNOME's force-quit timer. The dialog is now parentless (and single: a
  repeated close request while it is up does not stack another), and
  "Quit" re-issues the close with a force flag. (If the banner ever
  resurfaces, the documented fallback is hiding the window while the
  question is up.)

## [3.5.9] - 2026-11-25

### Changed

- **Unsaved edits are drafts now, not a confirm dialog** (the Sublime
  hot-exit model, session-scoped): every keystroke is written through to
  an in-memory per-file draft store, so switching files (clicks or
  Ctrl+Tab), surfaces or chats never loses work — the "Unsaved changes
  will be lost" dialog is gone. Files with drafts show a dot in the
  artifact list and in the chat picker; reopening a file restores its
  draft with the dirty state intact.

### Added

- **Ctrl+K S saves all drafts of the current chat** (VS Code's Save All
  chord; artifacts of other chats are never touched). Failures keep their
  drafts and are reported.
- **Chat-switch guard** — pointing the editor at another chat while the
  current one holds drafts asks first: Save all & switch / Switch anyway
  (drafts stay in memory) / Cancel, with the count.
- **Exit warning** — quitting the app with drafts open shows a native
  dialog with the total count (Quit / Keep editing); drafts live only in
  memory, so this is the one destructive path left.

## [3.5.8] - 2026-11-25

### Added

- **Artifact switching shortcuts** — Ctrl+Tab opens the next artifact of
  the chat, Ctrl+Shift+Tab the previous one (sequential, wrap-around; the
  honest analog of VS Code's Ctrl+PageUp/Down, since the editor has no
  tabs or MRU set). Switching routes through the normal open path, so the
  unsaved-changes confirmation protects cycling exactly as it protects
  clicking. Listed in the F1 help panel and the README table.

## [3.5.7] - 2026-11-25

### Changed

- **Offline↔online transitions are instant after the first load** — the
  webview is now kept mounted (CSS-hidden) when the offline view shows,
  the same pattern the artifact editor already used. Returning online no
  longer reloads kimi.ai: no revalidation storm, no lost web-chat state —
  the live SPA just reappears. The webview still mounts lazily (a boot
  into offline mode renders none until the first transition), and "Try
  Reconnecting"/"Reload Page" only reload when the first load never
  finished or failed — a loaded SPA self-heals reconnects.
- **Cold load shows a skeleton, not a black screen** — while kimi.ai
  loads, the placeholder mirrors the shape of its greeting (light page,
  logo block, input card, agent chips) with a shimmer (disabled under
  reduced motion) and an honest status line, instead of four seconds of
  black.
- **The webview loads `https://www.kimi.ai` directly**, skipping the
  302 redirect hop on every cold start.

## [3.5.6] - 2026-11-25

### Added

- **Editor shortcuts that work surface-wide** — Ctrl+S saves the current
  file from any focus inside the artifact editor (previously only while
  the code editor had keyboard focus, despite the button tooltip), and
  Ctrl+F5 runs the current file (VS Code's "Run Without Debugging"). Both
  live in the editor-surface-gated listener: a hidden editor intercepts
  nothing, and Ctrl+Shift+S (sidebar) is unaffected.
- **Shortcuts & help panel** — F1 or the title-bar "?" opens a built-in
  list of every keyboard shortcut plus explanations of the non-obvious
  buttons; Esc closes it. The README shortcut table is synced.

### Changed

- **The run console's bare "?" button is now labelled "AI: run.json"** —
  the glyph read as "help" while actually arming the run.json authoring
  skill; the tooltip now spells out what arming does.

## [3.5.5] - 2026-11-25

### Fixed

- **Assistant answers can be copied** — every assistant message in the
  offline chat has a copy button (next to the timestamp, no hover needed);
  it writes the raw markdown source through the clipboard bridge, with a
  ✓/✗ acknowledgement on the button. Previously the rendered answer could
  not be copied at all.

## [3.5.4] - 2026-11-25

### Fixed

- **Run commands work in paths with spaces (and quotes)** — placeholder
  values (`{file}`, `{dir}`, `{name}`, `{base}`) are now shell-quoted at
  substitution, so a workspace or chat directory containing spaces no
  longer splits the `bash -c` command in two. The owner-visible symptom
  was misleading: a Go run failed with `go: go.mod file not found` because
  `go run` received the truncated first half of the path as a package.
  Templates must not add their own quotes around placeholders (documented
  in the run.json skill); the `cwd` field stays a plain unquoted path —
  it is a spawn option, not shell input.

## [3.5.3] - 2026-11-25

### Fixed

- **Offline→online transition no longer hangs on the loading spinner** —
  when the app booted into offline mode, the webview's load listeners were
  never attached (the listener effect ran while no webview existed and did
  not re-run when one mounted), so `did-finish-load` never cleared the
  loading overlay and the retry-on-fail logic was dead. The effect now
  re-runs when the webview (re)mounts. The transition also shows the
  "Reconnecting..." overlay while the webview loads instead of a blank
  area, and "Try Reconnecting" drives the transition immediately instead
  of waiting for the 5-second connectivity poll.
- **e2e** — new step 8 regression-covers the boot-offline→online path
  (RED on the pre-fix code: the overlay never detached); the harness now
  presets `forceOfflineMode=false` itself when the profile was saved
  forced, and restores the original settings afterwards.

## [3.5.2] - 2026-11-25

### Fixed

- **Offline chat renders markdown and TeX** — assistant replies now render
  as formatted markdown (headers, bold, lists, code, tables; links open in
  the system browser) with TeX math typeset by KaTeX (inline `$…$` and
  display `$$…$$`), instead of showing the raw markup as plain text. User
  messages stay plain text. The artifact editor's markdown preview gains
  the same TeX support through the now-shared renderer. Raw HTML in
  messages stays escaped (markdown-it `html: false`, KaTeX `trust: false`),
  and a broken formula degrades to red source text instead of failing the
  message.

## [3.5.1] - 2026-11-25

### Fixed

- **Offline chat auto-scroll** — the conversation now follows the exchange:
  opening a chat lands on the latest message, sending a message scrolls it
  into view, and replies and the typing indicator keep the list pinned to
  the bottom. Scrolling up into history disengages the pin, so an arriving
  reply no longer yanks the view; scrolling back to the bottom re-engages
  it.

## [3.5.0] - 2026-11-24

### Added

- **Artifact editor** — a third surface next to the webview and the offline
  chat, available in any network state: the title-bar toggle opens it, the
  📁 Artifacts button in the offline chat header opens it on the current
  chat. The webview stays mounted and is CSS-hidden, so switching is instant
  and the kimi.ai session keeps its state. Each chat owns a directory
  `<workspace>/<chatId>/`; every non-hidden file in it is an artifact of the
  chat (dot-files stay hidden from the list but remain accessible). Create,
  edit and save files (Ctrl+S) with dirty tracking.
- **Workspace folder** — the user-chosen root of the per-chat artifact
  directories (Settings → General). It is an API-gateway entity: the
  renderer reaches the disk only through the main process, which normalizes
  every path and refuses anything escaping the root.
- **Markdown editing** — edit ↔ preview toggle plus a split view with
  two-way scroll sync (Ctrl+Shift+V / Ctrl+K V). Rendering is markdown-it
  with `html: false`: raw HTML in the source is escaped, so the preview
  needs no sanitizer.
- **Code editing** — CodeMirror 6 with syntax highlighting by file
  extension.
- **Run console (tier 1)** — a panel docked under the editor: run the
  current file via `/bin/bash -c` in the chat directory with streaming
  stdout/stderr, the exit code and a Stop button. The command is resolved in
  three levels, later wins: a built-in extension table (zero configuration)
  < `run.json` at the chat directory root (glob → command template with
  `{file}`/`{dir}`/`{name}`/`{base}` placeholders, `env`/`cwd`/`timeoutSec`,
  most specific glob wins) < a free-form command with per-chat history.
  Files are saved before the run. There is no stdin — interactive programs
  do not fit tier 1.
- **run.json assistant skill** — the "?" button in the run panel arms the
  skill: the offline chat attaches the run.json instructions to outgoing
  messages (as a system message, never persisted), so the assistant can
  propose a ready-made configuration for the user's case.

## [3.4.1] - 2026-11-24

### Fixed

- **Offline chat no longer blocks typing while a reply is pending** — the
  input and send button were disabled until the answer arrived, which without
  network could take arbitrarily long. Messages now queue as `pending` and a
  serial queue delivers them; the input stays live and queued messages retry
  on the next send or when the network returns.
- **Shift+Enter inserts a newline** — the single-line input is now a
  multiline textarea: Enter sends, Shift+Enter breaks the line, and the field
  auto-grows to a few lines.
- **Answered messages are no longer re-sent** — the chat view kept a second,
  unsaved message list that was merged into the conversation on every save
  and never cleared, so answered messages duplicated in the database and went
  into every subsequent API request multiple times. The send flow now keeps a
  single message list on the v3 sync schema: each request carries every
  message exactly once, and exactly the sent messages are marked `synced`
  when the reply lands.
- **Fresh chats no longer overwrite each other** — "New Chat" in the sidebar
  used a shared placeholder id, so consecutive new chats saved into one
  record. The first send now mints a real id.
- **Failed sends no longer write fake assistant messages** — a failed request
  used to append an assistant-looking error to the chat, which then went back
  to the API as conversation context. Failures now show a dismissible notice
  and leave the message queued.
- **Sidebar order is stable again** — the 10-second autosave stamped
  `updatedAt` on every tick, re-sorting the conversation list without any
  user activity; conversations are now saved on activity only.

## [3.4.0] - 2026-11-24

### Added

- **Force offline mode** — an explicit switch for the offline chat UI that
  no longer requires pulling the network cable. A quick toggle button in the
  title bar (cloud-off icon) and a checkbox in Settings → Advanced flip one
  persisted setting (`forceOfflineMode`); the title bar badge reads "Forced
  Offline" to distinguish the state from a real network outage. In forced
  mode the offline view hides "Try Reconnecting" (reloading the hidden
  webview is meaningless there). Chat behavior is unchanged: responses still
  go through the Kimi Code API proxy, so offline mode keeps its established
  semantics — local persistence works without network, answers do not.

### Removed

- The "Enable Offline Mode" setting from Settings → General — it was a no-op
  left from upstream (never read by any code path; saved conversations are
  always accessible). Settings files carrying the stale key are cleaned up on
  the first save after upgrade.

## [3.3.1] - 2026-11-22

### Removed

- The constant "Kimi Code" badge from the title bar — a leftover of the
  upstream API-endpoint indicator: with a live session the green check
  already carries the same information. The offline chat's "Kimi Code Ready"
  badge is unchanged.

## [3.3.0] - 2026-11-21

### Fixed

- **Schema migrations no longer erase saved conversations** — the local chat
  database recreated its entire object store on every schema bump, which
  would have deleted all offline conversations at the first version change.
  Upgrades are now additive: the v2→v3 migration keeps every conversation
  and adds the new fields in place, with all timestamps preserved
  byte-for-byte.
- **`updatedAt` semantics fixed at the storage layer** — the store stamped
  `updatedAt` with the current time on every save, so imports and operational
  writes silently rewrote history and re-sorted the conversation list.
  Records are now written as given: `updatedAt` means "last user-visible
  activity" and is set by the caller; imported conversations keep their
  original timestamps. (The offline-chat autosave still refreshes
  `updatedAt` while a chat is open; that flow is reworked with the upcoming
  sync queue.)

### Added

- **Sync-ready message schema** — each message carries a per-conversation
  sequence number (monotonic, issued by the store) and a sync status
  (`pending` / `syncing` / `synced` / `failed`); each conversation carries a
  `hasPending` flag, indexed as the basis of the future offline sync queue.
  Conversations saved by older versions are backfilled automatically
  (`synced`, sequence by position).
- **Database migration test** — `npm run test:e2e:migration` seeds a
  database from the previous schema in a throwaway profile and verifies that
  the app migrates it without data loss, that the backfill lands, and that
  the conversation list still shows the migrated chats.

## [3.2.1] - 2026-11-21

### Fixed

- **Google sign-in actually opens the account-picker popup** — the 3.2.0 flow
  never surfaced the popup: `allowpopups` was set on the webview imperatively
  after guest attach, and a webview that gains the attribute later still drops
  every `window.open` from the guest (observed Electron 39). The attribute is
  now rendered by React at element creation, so it is present at attach time.
- **FedCM neutralization is now deterministic** — instead of patching
  `CredentialsContainer.prototype.get` from the embedder (which landed
  unreliably after guest navigations), the app disables the `FedCm`
  Chromium feature, so identity requests reject natively with
  `NotSupportedError` and Google Identity Services reliably falls back to its
  OAuth popup.

## [3.2.0] - 2026-11-20

### Added

- **Google sign-in in the webview** — "Continue with Google" now completes:
  the app neutralizes FedCM in the guest page (Google Identity Services only
  falls back to its OAuth popup when FedCM is unavailable; this Chromium
  throws while parsing GIS's FedCM options, which GIS does not treat as
  unavailable), hosts the resulting accounts.google.com popup in-app, and
  closes it after the redirect back to kimi.ai, reloading the webview into
  the logged-in state. Requires the `allowpopups` attribute on the webview
  (made reliable in 3.2.1: it must be present at guest-attach time).

### Fixed

- The webview silently dropped every `window.open` (including external
  links) because the `allowpopups` attribute never made it into the DOM;
  popups are now routed: identity-provider login popups stay in-app,
  everything else opens in the system browser.

## [3.1.0] - 2026-11-20

Kimi Dock releases (fork of kimi-desktop; versions before 3.0.0 belong to the
upstream project).

### Added

- **Clipboard bridge** — renderer access to the system clipboard through the
  main process: read text / native HTML / rich-text (RTF converted to HTML)
  / images (as data URLs); write text / HTML (with plain-text fallback) /
  images. Formats are enum-restricted over IPC, writes are size-capped, and
  failed image decodes are reported.

### Security

- **Renderer-to-main bridge hardening** — the API proxy accepts no path
  other than `GET`/`POST /chat/completions` (no GET bodies), every userData
  file access is resolved and confined to the userData directory,
  payload-bearing IPC handlers validate their inputs, and the
  `removeAllListeners` hole is removed from the preload bridge.
- Main-process CSP no longer allows `*.moonshot.ai` (leftover of the removed
  Moonshot API-key mode); both CSP enforcement points are in sync.

## [3.0.0] - 2026-11-19

### Changed

- **Kimi Code Plan authentication** — the upstream Moonshot API-key mode is
  replaced with OAuth 2.0 Device Authorization Grant against a Kimi Code
  Plan subscription (`api.kimi.com/coding/v1`). The token never leaves the
  main process (`kimi-code.json`, mode 0600); the model list is fetched at
  login and user-selectable in Settings. Product renamed to Kimi Dock.

### Added

- **arm64 deb packaging with AppArmor** — Ubuntu arm64 `.deb` with a
  postinst-installed AppArmor `userns` profile so the Chromium sandbox stays
  enabled (SUID workarounds rejected by design; AppImage not shipped because
  the profile cannot be packaged into it).
- **Playwright e2e smoke test** — `npm run test:e2e`: window shell, live
  OAuth session, webview target, clipboard roundtrips.

## [v2.0.1] - 2026-02-18

### ✨ Added

- **Offline Support** - Comprehensive offline detection with retry logic and auto-reconnect
- **System Tray Integration** - Minimize to tray, quick access menu, background running
- **Deep Linking Support** - `kimi://` protocol handler for opening specific chats
- **Window State Persistence** - Remembers size, position, and maximized state between sessions
- **Keyboard Shortcuts**
  - `Ctrl/Cmd + R` - Reload page
  - `Ctrl/Cmd + Shift + R` - Force reload (ignore cache)
  - `Ctrl/Cmd + +` - Zoom in
  - `Ctrl/Cmd + -` - Zoom out
  - `Ctrl/Cmd + 0` - Reset zoom
- **Auto-Retry Logic** - Exponential backoff retry (3 attempts) when loading fails
- **Security Hardening**
  - Content Security Policy (CSP) headers
  - Context isolation enabled
  - Sandboxing for webview content
  - Permission request handling
- **Error Boundaries** - Graceful handling of React crashes with restart option
- **Loading States** - Improved loading spinner with retry count display
- **Console Forwarding** - WebView console messages forwarded to main process for debugging
- **App Version Display** - Version shown in title bar

### 🔧 Changed

- **Refactored Styles** - Moved all inline styles to dedicated CSS files
  - `KimiWebView.css` - All webview, loading, offline, and error styles
  - `TitleBar.css` - All title bar and window control styles
- **Improved WebView Configuration**
  - Added `partition="persist:kimi"` for persistent session storage
  - Fixed `allowpopups` syntax for proper popup handling
  - Corrected `webpreferences` format (comma-separated with yes/no values)
  - Added custom user agent string
- **Enhanced Title Bar**
  - Added SVG icons for window controls (minimize, maximize, close)
  - Added app icon and version display
  - Improved hover states and visual feedback

### 🐛 Fixed

- Fixed webview not loading CSS/styles properly
- Fixed `allowpopups` incorrect syntax causing rendering issues
- Fixed CSP blocking external resources from kimi.com
- Fixed webview session not persisting cookies/storage
- Fixed window not remembering maximized state on restart

## [v1.2.0] - 2026-02-16

### 🐛 Bug Fixes

- Fixed bottom content cut-off issue with 100vh/100dvh layout
- Fixed initial window size constraints

## [v1.0.0] - 2026-02-14

- Initial release of Kimi Desktop
- Basic webview wrapper for kimi.com
- Custom title bar implementation
