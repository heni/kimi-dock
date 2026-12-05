# Glossary

**Read first in every session.** Source of truth for terms and naming: a term
renamed here is renamed in all materials — synchronization happens on **every**
renaming, not at the end of the work. Terms of subject blocks and declared
collisions live in thematic glossaries `docs/glossary/*.md`; read them when
working on the block.

Entry format:

    **Term** (*english-term*) — one-phrase definition. Parts of the project: X, Y.
    *Synonyms:* second name — [source]; third — [source]. The primary is the one
    in the external formulation of the task.
    *Difference of emphasis:* how the names differ in meaning (if they do).
    *Notation:* … *Not to be confused with:* related term.

Rules:

- A term enters here when it is used in a **second** part of the project — or
  immediately, if its meaning already diverges from the common one.
- **A term with a diverging naming tradition enters here immediately, at first
  encounter.** A diverging tradition hits three times: a domain source is not
  found by searching with the wrong word; an external reviewer uses their own
  word; different names highlight different sides of the concept, and both
  clarify it.
- In materials, synonyms are given at the **first** use of the term, in one
  phrase in parentheses. The difference of emphasis is a separate remark, not a
  footnote: it is a substantive claim about the concept.
- **False friends are recorded separately:** a word meaning different things to
  different authors is more dangerous than a synonym. Mark it explicitly in the
  entry — "not to be confused with", with analysis.
- Every number in the glossary has its source kind stated: calculation in the
  part's verification file, external document with chapter/page, or direct
  derivation.

## Naming traditions

- **Kimi Dock** — this fork (product name, repo `heni/kimi-dock`).
  _Not to be confused with:_ **kimi-desktop** — the upstream project
  (Virusilvester/kimi-desktop). The directory on disk is still named
  `kimi-desktop/`; the product, package and repo are `kimi-dock`.
- **Kimi Code Plan** — the subscription this fork authenticates against
  (`api.kimi.com/coding/v1`, OAuth device flow). _Synonyms:_ "Kimi Code",
  "Coding Plan" — [kimi-cli platforms.py]. _Not to be confused with:_ **Kimi
  Membership** (consumer subscription, web only, no API) and **Moonshot Open
  Platform** (pay-per-token API keys, `api.moonshot.ai` / `api.moonshot.cn`) —
  three separate Moonshot products, keys and billing are not interchangeable.
- **Offline mode** — the app's fallback chat UI shown when the webview fails to
  load. _Not to be confused with:_ true offline operation — chat responses
  still require network (they go through the API); only history, search and
  local message storage work without network. **Forced offline mode**
  (_force offline_) — the same UI shown on demand, without a network outage:
  the persisted setting `forceOfflineMode` (3.4.0), flipped from a title-bar
  toggle or Settings → Advanced; a debugging aid. While forced, the offline
  view hides "Try Reconnecting"; the title-bar badge reads "Forced Offline".
- **Stick-to-bottom** — the offline chat's auto-scroll policy (3.5.1):
  opening a conversation lands on the latest message; the user's own
  just-sent message always scrolls into view; replies and the typing
  indicator scroll only while the user is at the bottom (100 px threshold,
  `stickToBottomRef` in `KimiWebView.tsx`), so reading history is never
  yanked down. Re-engages when the user scrolls back to the bottom.
  The bottom-at-latest position is the **live edge** (beUI's term,
  `docs/ui-design.md` §4).
- **Streaming reply** (_SSE stream_) — the offline chat's incremental
  reply delivery (3.6.0): main parses the endpoint's `text/event-stream`
  (`src/main/chatStream.ts`), forwards content deltas over
  `kimi-api-stream-event`, and the renderer grows a provisional bubble,
  persisting only the completed reply. The model's `reasoning_content`
  is dropped in main (v1). _Not to be confused with:_ the webview
  surface's streaming — that is kimi.ai's own UI.
- **Chat tooling** (_тулинг чата_, до 3.10.1 — «AI run-help») —
  способность оффлайн-чата, выводимая из привязки чат↔директория:
  инструменты над `<workspaceRoot>/<chatId>/` есть у каждого оффлайн-чата
  без маркеров и кнопок включения (3.10.1, пара §2/§4). Шесть
  **инструментов тулинга**: `read` (файл с заголовком «диск/буфер», манифест
  директории), `write` (полная перезапись; отказы: несохранённый буфер,
  `.snapshots/` и `.out/` всегда, `.rules.md` только при явном упоминании
  правил в сообщении, начавшем ход), `run` (P0: детерминированный
  предчек команды плюс джейл bubblewrap — без сети, с ro-профилем
  системы, приватным /tmp, капами вывода и времени; нет bwrap — безопасный
  отказ), `get_run_output`, `search`, `tooling_rules()` (ленивый скилл).
  Кап итераций петли — `turnMaxIterations` из реестра бюджетов. ✨ Ask AI —
  чистое предзаполнение композера (не реплика, без мутации настроек;
  сессионный показ офлайн-чата, cross-chat таргетинг выпилен — C.14).
  _Synonyms:_ run-help, run-help tools — имена 3.6.0–3.10.0, механика
  заменена. _Not to be confused with:_ run-панель (инструмент
  пользователя; `run` — для собственных проверок модели).
- **Постоянный слой** (_persistent layer_) — короткая системная
  инструкция (идентичность + границы + untrusted-контент правило +
  grounding-ядро 3.10.11: утверждения о файлах только из tool-results и
  блока состояния текущего запроса, числа из заголовков, действие сделано
  при наличии результата, подтверждённое vs гипотеза), ставится
  renderer'ом каждый оффлайн-запрос; main дописывает `.rules.md` с диска на
  каждый запрос (свежесть — механика, не память модели). Не эвиктируется
  никогда (RC §4.1 A.1).
- **Блок состояния** (_[app state] block_) — свежий машинный снимок
  реальности, добавляемый main последним сообщением каждого
  оффлайн-запроса (3.10.11, аддендум 2026-12-05 §6 F1/F2): текущая дата с
  таймзоной + верхний уровень директории чата (имена, виды, размеры
  файлов; скрытые классы агрегированы по строке; отсутствующая директория
  названа явно), кап `stateSnapshotMaxEntries` с честным маркером
  усечения; без рекурсивного обхода (глубина — у `read`). Живёт только в
  запросе — в транскрипт не персистится, поэтому не устаревает.
  _Не путать с:_ манифестом `read()` (полный листинг по требованию
  модели) и с `.rules.md` (инструкции пользователя в системном слое, а
  не снимок диска).
- **Файл правил** — `.rules.md` в корне директории чата: инструкции
  пользователя/проекта; скрытый артефакт; владелец — пользователь (чип в
  шапке чата открывает/создаёт его в редакторе), модель меняет через
  детерминированный гейт (см. `write`).
- **Скрытые классы** (_hidden classes_) — служебные dot-записи
  директории чата: `.rules.md`, `.tools/` (скрипты-помощники модели),
  `.out/` (выгрузки), `.snapshots/` (откат — пока резерв; не
  адресуется инструментами). Скрыты из панели и манифеста, адресуются по
  имени; `.out/` читается по указателю.
- **Выгрузка** (_offload_) — превышение лимита результата инструмента:
  полное содержимое пишется в `.out/<дата>-<seq>.txt` (машинная запись,
  ротация слоя по именованным бюджетам), модель получает заголовок,
  начало/конец и указатель; продолжение — обычным `read` по указателю.
- **userData** — Electron's per-app data directory (`~/.config/kimi-dock` on
  Linux). Holds `kimi-code.json` (OAuth session), `settings.json`,
  `window-state.json`. _Not to be confused with:_ the IndexedDB conversation
  storage, which lives in the renderer profile under the same root.
- **Sync queue** — the set of conversations holding undelivered messages,
  derived from the database by the `hasPending` index. _Not to be confused
  with:_ a queue as a persisted entity — by design it is always recoverable
  from the database snapshot. Storage half exists since 3.3.0 (DB v3: the
  `hasPending` index + `seq`/`syncStatus`/`lastSeq` fields); the read API and
  the engine ship with the sync unit (Block 5b).
- **Sync schema v3** (_sync schema_) — the 3.3.0 conversation-storage model:
  `Message.seq` (monotonic per conversation, issued by the store — ms
  timestamps may collide, `seq` must not), `Message.syncStatus`
  (`pending`/`syncing`/`synced`/`failed`; a missing field means `synced`),
  `Message.queuedAt`/`syncedAt` (operational lifecycle), `Message.editedAt`
  (content edits only), `Conversation.hasPending` (stored derivative,
  `1/0` — counts `pending`/`syncing`/`failed` messages; the single predicate
  is `isUndelivered()` in `offlineManagerSchema.ts`), `Conversation.lastSeq`
  (the seq counter). Since 3.10.0 `syncing` is produced for real: the queue
  persists it at dispatch (the sent messages are on the wire path), and the
  startup **crash sweep** closes any turn still holding it — marked
  delivered, one «Turn interrupted: the app restarted…» marker, never
  re-sent (auto-resend is forbidden, RC §6.2). Parts: renderer storage,
  unit tests, e2e migration.
- **Draft** (_editor draft_) — an unsaved artifact edit held in the
  in-memory per-file draft store (3.5.9): write-through on keystrokes,
  restored on open, keyed `chatId` + NUL + `path` with the disk content as
  the dirty baseline. Session-scoped by design (hot-exit persistence is
  backlog); the app-exit dialog counts drafts via a main-process mirror.
  When the disk moves away from the open file's draft baseline (an AI
  tooling write or an external change), the editor shows a **conflict
  banner** (3.9.1) — "Load disk version" / "Keep my draft" — instead of
  silently masking the disk; clean buffers simply reload on surface
  activation, window focus and tooling writes
  (`utils/editorSync.ts` decides). The **save-time guard** (3.9.2) closes
  the remaining hole: every save (single-file and Ctrl+K S) reads the
  disk first and reconciles through the same decision — a diverged,
  unsuppressed draft is never written silently; the single-file save
  asks via a native dialog (Overwrite / Load / Cancel) that works from
  any surface, save-all skips and reports the diverged drafts.
- **Workspace root** (_workspace folder_) — the user-chosen directory that
  holds every chat's artifact directory; persisted as `workspaceRoot` in
  `settings.json`. The renderer reaches it only through the main-process FS
  gateway (`src/main/workspace.ts`), which normalizes every path and refuses
  escapes (precedent: `userDataFile()`). Parts: main, preload, renderer
  (editor, Settings), e2e.
- **Chat directory** — `<workspaceRoot>/<chatId>/`, the artifact home of one
  conversation (the id is `Conversation.id`; the sidebar's `'new'` sentinel
  never reaches the disk). Created lazily on the first file write. _Not to
  be confused with:_ the conversation record in IndexedDB — the directory
  holds files, the record holds messages.
- **Chat picker** — the editor surface's chat selector (3.9.3): merges
  every offline conversation (most recent first) with orphan
  directories; a conversation without a directory reads "no artifacts
  yet" and is fully selectable — its directory appears on the first
  artifact. The sidebar header's chat title is the switcher back to the
  picker (`utils/chatPicker.ts` decides the merge).
- **Artifact** — a non-hidden file inside a chat directory (dot-files and
  dot-directories — `.venv/`, `.git/`, `.bin/` — are hidden from the
  artifact list but stay accessible to the FS gateway; `run.json` is a
  normal visible artifact). Parts: renderer (editor), main (FS gateway).
- **Корректировка хода** (_turn steering_, в коде — «steering») — доставка
  сообщения, отправленного во время хода своего чата, на ближайшей границе
  вызова инструмента (3.10.0, RC §6.2, решение C.10 пары): всё пришедшее до
  одной границы **склейка**-блоком (≤1 вставка на границу; renderer мержит
  тексты в один блок, main мержит все блоки с прошлой границы в одну
  вставку — `takeSteering` в петле тулинга (toolAgentLoop)). Доставка фиксируется счётчиком
  **`steerConsumed`** в done-событии стрима (сколько блоков рендерера ход
  потребил); непотреблённые блоки возвращаются в очередь (`pending`) и
  уходят следующим ходом — для хода без инструментов ближайшая граница это
  конец хода. Пометка и регистрация блока идут под record lock после
  успеха invoke'а, с проверкой живости стрима — иначе возможны гонки
  «persist-vs-handshake» (пометка о доставке раньше самой доставки).
  _Не путать с:_ прерыванием хода (■ — обрыв, §6.2).
- **Реестр бюджетов** (_budget registry_) — единый источник параметров
  контроля ресурсов (3.10.0, RC §8): L0 — значения по умолчанию кода
  (`src/main/budgets.ts`, 41 параметр трёх осей: имя, ось, вид, дефолт,
  диапазон, единица), L1 — переопределения в `settings.json` → `budgets`
  (кламп к ближайшему легальному значению с видимым предупреждением,
  взаимные ограничения: `serviceBudgetPerChatMB` ≥ сумме слоёв,
  `contextWarnSoft` < `contextWarnHard`; загрузка толерантна per-key,
  сохранение строгое), L2 — редактор «Resource Limits» в Settings →
  Advanced, рендерящийся из реестра через `get-budgets`. Пользовательских
  бюджетов на чат нет (одинаковые лимиты для всех чатов, RC §2).
- **Resource control** (_контроль ресурсов_) — the offline-chat
  resource-envelope subsystem per design doc 2026-11-29 (pair to the
  tooling doc): three axes — КОНТЕКСТ (heuristic local token counter
  `chars/4` with API-usage autocalibration; class-based eviction of
  derivable content; transcript retention 5000 messages / 10 МБ with
  turn-collapse compression), ДИСК (watchdog per tooling doc §8 plus
  the 2026-11-29 clarifications: initiated-vs-machine writes, dirty-set
  sweep, TTL→layers→LRU order, active-window pointer pinning), ЗАДАЧИ
  (unified process registry for tool `run` and run-панель; per-chat
  queue with steering; stall-timeout; pid+start-time reaper). One
  framework for all axes: quota → enforce → sweep → backstop; all caps
  are named parameters with defaults and ranges (no nameless numbers),
  LLM is absent from the control loop. The four-way terminology:
  **выгрузка** (big tool content → disk with a pointer), **исключение из
  сборки** (derivable out of the request assembly), **ротация** (files
  off disk by age/cap), **сжатие** (old turns collapsed into one
  fact-string record). Declared collision (§2): the bare word
  «вытеснение» is not used without one of the four qualifiers in either
  design doc — reason: one word for four mechanisms hid the machine-write
  refusal defect until the design review round; the unassimilated calques
  «эвикция» and «тумбстоун» are likewise avoided (исключение из сборки,
  маркер устаревания). T1 (3.10.0–3.10.2) shipped the boundaries and
  visibility slice: per-chat queues + steering (T1-1), six tools + interim
  context gate (T1-2), and the disk watchdog + process registry + axis
  counters + service log (T1-3, 3.10.2 — modules `diskWatchdog.ts`,
  `procRegistry.ts`, `logSink.ts`; the generic service-layer rotation
  `rotateServiceLayer` lives in the watchdog, the `.out/` write shape in
  `outOffload.ts`). The T2 slice is assembly eviction, transcript
  compression and stale markers.
- **Компактификация префикса** (_prefix compaction_) — подмена префикса
  чата в **сборке запроса** сводкой, написанной моделью (3.10.3,
  RC-док §4.3): запись теряет ничего — старые ходы остаются в транскрипте,
  удаление сообщения-сводки (роль `compact`) возвращает полный префикс;
  сводка — помеченный контекст, не инструкции, и не участвует в контуре
  контроля (квоты и ротация детерминированы). Сборка после сводки =
  постоянный слой + `.rules.md` + сводка + всё после сводки без обрезки
  (3.10.7; инвариант: каждый ход либо в сводке, либо дословно в сборке —
  как у поля: Gemini `/compress`, Claude Code `/compact`); до первой
  сводки — полная история (интерим §4.1 до T2).
  K = `transcriptWirePairsKeepTurns` — граница свежести в момент свёртки
  (последние K ходов не суммаризуются), сборку не режет. История правок:
  K-окно на всех запросах (3.10.3) молча теряло старшие ходы и не давало
  счётчику упасть (чинено 3.10.6); скользящее окно после сводки теряло
  вышедшие из него несуммаризованные ходы (чинено 3.10.7). Триггеры: кнопка в шапке, предложение ≥ `contextWarnSoft`,
  авто один раз на превышение `contextWarnHard` (`contextAutoCompact`,
  по умолчанию вкл); вызов суммаризатора нестриминговый, лимит
  `contextSummaryMaxChars`, манифест директории прикладывается как
  ground truth. UI-глагол — «compact» («⇤ compact», «Compact», «Export,
  then compact»), не «collapse»: одно действие — один термин (3.10.4).
  _Не путать с:_ **сжатие** (RC §4.2 — детерминированная
  свёртка записи под лимиты транскрипта; механика не реализована) и с
  исключением из сборки (RC §4.1 — детерминированное выкидывание
  деривабельных tool-выводов; не реализовано).
- **Пауза хода по бюджету итераций** (_turn pause_, _continuation_) —
  исчерпание `turnMaxIterations` — чекпоинт, не ошибка (3.10.10, RC-док
  §6): цикл возвращает wire-состояние (`{kind:'capped', convo}` вместо
  throw), main паркует его session-only (`pausedLoops`, одно на чат) и
  шлёт событие `paused`; частичный ответ персистится (политика ■ — вывод
  модели не теряется), доставленные сообщения settle'ятся synced; янтарная
  заметка предлагает Continue (продолжение из припаркованного состояния —
  результаты инструментов не переоплачиваются; свежее окно бюджета
  резолвится в момент клика) или Dismiss. Повторный кап — снова пауза
  (счётчик раундов копится). Свежая отправка в чате форкает историю и
  роняет припаркованное состояние; рестарт приложения теряет продолжение,
  но не частичный ответ; `.rules.md` на resume не переприменяется (заметка
  уже в состоянии — повторное добавление дублировало бы её).
  _Не путать с:_ обрывом хода (■ — пользовательский, без продолжения) и с
  компактификацией (та работает над записью чата; пауза — над
  wire-состоянием одного хода).
- **Run console** (_run panel_, _tier-1 run_) — the panel docked under the
  editor that runs the current file via `/bin/bash -c` with cwd = chat
  directory, streaming output, no stdin. Command resolution, later wins:
  built-in extension table → `run.json` at the chat directory root →
  free-form command. _Not to be confused with:_ a terminal — tier 2 (a real
  PTY) is a separate future unit over the same IPC surface.
- **run.json** — the per-chat run configuration: top-level `"run"` mapping
  glob → command template (string) or `{ command, env, cwd, timeoutSec }`;
  placeholders `{file} {dir} {name} {base}`; most specific glob wins;
  `*.ext` matches at any depth. Resolution logic is pure in
  `src/main/runConfig.ts`; the assistant-facing schema/recipes live in
  `resources/skills/run-json/SKILL.md`.
- **Surface** — one of the three switchable main-area views: webview /
  offline chat / artifact editor. The webview is never unmounted on a
  switch — it is CSS-hidden (unmounting reloads the kimi.ai SPA).

## Dependencies between parts

The app has a fixed three-process layout: the main process owns secrets and
the network bridge; the preload exposes a controlled API; the renderer owns
UI and the conversation database. Cross-references follow this direction:
renderer → preload → main. Code that moves data the other way (main →
renderer beyond IPC events) is a design violation.

- **AGENTS-md (отраслевое имя, намеренно искажено)** — в
  committed-материалах проекта имя convention-файла отрасли (аналог
  CLAUDE.md, шесть заглавных букв плюс расширение m-d) не пишется
  буквально: буквальная форма коллидирует с локальным pipeline-файлом
  правил сессии и ловится pipeline-leak гейтом (`git grep` по tracked
  файлам). Обозначение: «CLAUDE.md-стиль видимых convention-файлов».
  Declared collision (§2), reason stated at usage.
