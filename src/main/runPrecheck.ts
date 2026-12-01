// Tool `run` P0 layer 1: deterministic command analysis before any spawn
// (design doc 2026-11-28 §4, P0). Pure (no Electron, no fs, no
// child_process) — unit tests compile this module with the project's tsc
// and run it under node:test. This is conservative LEXICAL analysis, not a
// full bash parser: words are split with quote/escape awareness, pipelines
// and redirections are recognized outside quotes, executing contexts
// (command substitution, sub shells, here-docs, `bash -c` / `eval` /
// interpreter `-c` arguments, wrapper prefixes like `env`/`nice`) are
// unwrapped and analyzed RECURSIVELY. What the analysis cannot represent
// faithfully it treats by surface shape — a false refusal names its rule so
// the model can rephrase; the kernel jail (runJail.ts) remains the hard
// boundary this layer fronts, and the design doc states the honest caveat:
// shell hygiene is process hygiene, not a security boundary.

// A destructive operation that names a bounded file list at or below this
// count is the user's own call inside their chat directory (turn = approval,
// design doc §4); above it — or unbounded by surface shape (`.` / `*` /
// directory-ish operands) — the command is refused with the boundary
// named. Threshold tuning is design doc C.6 (open until T2).
export const DESTRUCTIVE_LIST_THRESHOLD = 8

export type PrecheckVerdict = {
  ok: boolean
  // The named rule behind a refusal (null when allowed) — a refusal always
  // names its boundary.
  rule: string | null
  reason: string
}

const allow = (): PrecheckVerdict => ({ ok: true, rule: null, reason: '' })
const deny = (rule: string, reason: string): PrecheckVerdict => ({ ok: false, rule, reason })

// --- lexical splitting --------------------------------------------------------

interface Segment {
  words: string[]
  // Redirect targets outside quotes, in order. Input redirects (`<`) are
  // recorded too — reads are confined by the jail, but the record keeps the
  // analysis lossless.
  redirects: Array<{ op: string; target: string }>
}

// Read one bare word starting at j, skipping separating whitespace first
// (`> file` is the common form). Returns the target and the index of the
// first character after it.
function readBareTarget(input: string, j: number): { target: string; next: number } {
  let target = ''
  let k = j
  while (k < input.length && (input[k] === ' ' || input[k] === '\t' || input[k] === '\n')) k++
  while (k < input.length && input[k] !== ' ' && input[k] !== '\t' && input[k] !== '\n') {
    target += input[k]
    k++
  }
  return { target, next: k }
}

// Split one pipeline stage into words (quote/escape aware) and pull out
// redirections. `2>file`, `2> file`, `&>file`, `&> file` are recognized;
// `2 > file` is NOT a redirection in real shells either (a stray word `2`
// plus redirect) and stays un-redirected — the analysis stays honest.
export function splitStage(input: string): Segment {
  const words: string[] = []
  const redirects: Array<{ op: string; target: string }> = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  const flush = (): void => {
    if (current.length > 0) {
      words.push(current)
      current = ''
    }
  }
  let i = 0
  while (i < input.length) {
    const ch = input[i]
    if (escaped) {
      current += ch
      escaped = false
      i++
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      i++
      continue
    }
    if (quote !== null) {
      // The closing delimiter is stripped with the opening one.
      if (ch === quote) {
        quote = null
        i++
        continue
      }
      current += ch
      i++
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      i++
      continue
    }
    if (ch === ' ' || ch === '\t' || ch === '\n') {
      flush()
      i++
      continue
    }
    // Number/ampersand-prefixed operators: 2> 2>> &> &>>
    if (
      current.length === 0 &&
      (ch === '2' || ch === '&') &&
      input[i + 1] === '>' &&
      (i + 2 >= input.length || input[i + 2] !== ' ')
    ) {
      let op = ch + '>'
      let j = i + 2
      if (input[j] === '>') {
        op += '>'
        j += 1
      }
      const { target, next } = readBareTarget(input, j)
      redirects.push({ op, target })
      i = next
      continue
    }
    // Plain redirections: > >> >| <. `>` mid-word still starts a redirect in
    // real shells (`echo hi>file`), so the pending word is flushed first.
    if (ch === '>' || ch === '<') {
      flush()
      let op = ch
      let j = i + 1
      if (ch === '>' && (input[j] === '>' || input[j] === '|')) {
        op += input[j]
        j += 1
      }
      const { target, next } = readBareTarget(input, j)
      redirects.push({ op, target })
      i = next
      continue
    }
    current += ch
    i++
  }
  flush()
  return { words, redirects }
}

// Split a command line into analysis stages on top-level command
// separators: `|` (pipeline), `;`, `&&`, `||`, `&` (background) and `)`
// (case-clause bodies — an unquoted `)` outside case is a syntax error, so
// splitting there is false-positive free). `&&`/`||` are split like `;`:
// both sides execute, so each side must be screened on its own.
export function splitPipelines(command: string): string[] {
  const stages: string[] = []
  let current = ''
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let i = 0; i < command.length; i++) {
    const ch = command[i]
    if (escaped) {
      current += ch
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      current += ch
      escaped = true
      continue
    }
    if (quote !== null) {
      current += ch
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      current += ch
      continue
    }
    if (ch === '&' && command[i + 1] === '&') {
      stages.push(current)
      current = ''
      i++
      continue
    }
    if (ch === '|' && command[i + 1] === '|') {
      stages.push(current)
      current = ''
      i++
      continue
    }
    // `&` inside a redirection operator (2>&1, >&2, &>, 1<&0) is not the
    // background separator — splitting there would corrupt the fd token.
    if (
      ch === '&' &&
      (command[i - 1] === '>' ||
        command[i - 1] === '<' ||
        command[i + 1] === '>' ||
        command[i + 1] === '<')
    ) {
      current += ch
      continue
    }
    if (ch === '|' || ch === ';' || ch === '&' || ch === ')' || ch === '\n') {
      stages.push(current)
      current = ''
      continue
    }
    current += ch
  }
  stages.push(current)
  return stages
}

// --- executing contexts -------------------------------------------------------

// Every snippet a shell would EXECUTE, extracted for recursive analysis:
// `$(…)` and `(…)`-after-`$`, backticks, process substitution `<(…)` /
// `>(…)` (commands inside substitution execute too), and shell group
// commands `{ …; }` (function bodies). Arithmetic `$((…))` matches `$(`
// with an inner group — recursing there is harmless (the group analysis
// is shape-based and side-effect free); `${var}` parameter expansion is
// not a group and is skipped by the `$` guard on braces.
export function extractCommandGroups(command: string): string[] {
  const found: string[] = []
  let i = 0
  // Single quotes are pure data in bash — substitutions inside them never
  // execute, so quoted spans are skipped (scanning them would be a false
  // positive). Double quotes still execute $(…) and are scanned.
  while (i < command.length) {
    const ch = command[i]
    if (ch === "'") {
      const end = command.indexOf("'", i + 1)
      if (end !== -1) {
        i = end + 1
        continue
      }
    }
    if (ch === '$' && command[i + 1] === '(') {
      const inner = balancedGroup(command, i + 1, '(', ')')
      if (inner !== null) {
        found.push(inner.body)
        i = inner.end
        continue
      }
    }
    if ((ch === '<' || ch === '>') && command[i + 1] === '(') {
      const inner = balancedGroup(command, i + 1, '(', ')')
      if (inner !== null) {
        found.push(inner.body)
        i = inner.end
        continue
      }
    }
    // Bare subshell `( … )`: its commands execute in a child shell — same
    // class as `{ …; }`. (After the special `$`/`</`>` forms above, a '('
    // that is not part of a redirect operator is a subshell or an
    // arithmetic group; recursing into arithmetic is harmless.)
    if (ch === '(') {
      const inner = balancedGroup(command, i, '(', ')')
      if (inner !== null) {
        found.push(inner.body)
        i = inner.end
        continue
      }
    }
    if (ch === '{' && command[i - 1] !== '$') {
      const inner = balancedGroup(command, i, '{', '}')
      if (inner !== null) {
        found.push(inner.body)
        i = inner.end
        continue
      }
    }
    if (ch === '`') {
      const end = command.indexOf('`', i + 1)
      if (end !== -1) {
        found.push(command.slice(i + 1, end))
        i = end + 1
        continue
      }
    }
    i++
  }
  return found
}

// Extract the body of a balanced group starting at `open` (command[open]
// must be the opening delimiter), honoring quotes. Returns the inner text
// and the index one past the closing delimiter.
function balancedGroup(
  command: string,
  open: number,
  openCh: string,
  closeCh: string
): { body: string; end: number } | null {
  let depth = 0
  let quote: "'" | '"' | null = null
  let escaped = false
  for (let j = open; j < command.length; j++) {
    const ch = command[j]
    if (escaped) {
      escaped = false
      continue
    }
    if (ch === '\\' && quote !== "'") {
      escaped = true
      continue
    }
    if (quote !== null) {
      if (ch === quote) quote = null
      continue
    }
    if (ch === "'" || ch === '"') {
      quote = ch
      continue
    }
    if (ch === openCh) depth++
    else if (ch === closeCh) {
      depth--
      if (depth === 0) return { body: command.slice(open + 1, j), end: j + 1 }
    }
  }
  return null
}

// Here-string: `cmd <<< 'text'` feeds the string on stdin; for a shell
// head that text is a program. Extract the word after `<<<` from the raw
// stage (quote-aware).
function hereStringCode(stageRaw: string): string | null {
  const marker = stageRaw.indexOf('<<<')
  if (marker === -1) return null
  let j = marker + 3
  while (j < stageRaw.length && (stageRaw[j] === ' ' || stageRaw[j] === '\t')) j++
  if (j >= stageRaw.length) return null
  const quote = stageRaw[j]
  if (quote === "'" || quote === '"') {
    const end = stageRaw.indexOf(quote, j + 1)
    return end === -1 ? null : stageRaw.slice(j + 1, end)
  }
  const match = /^[^\s]+/.exec(stageRaw.slice(j))
  return match === null ? null : match[0]
}

// Wrapper prefixes that only re-launch the real command: `env`,
// `nice`, `command`, `builtin`, `exec`, `nohup`, `setsid`, `busybox`
// (the next word is the applet), and `timeout` (takes a DURATION argument
// first — dropped together with its prefix). Dropping them exposes the
// actual verb to the pattern rules.
const WRAPPER_WORDS = new Set([
  'env',
  'nice',
  'command',
  'builtin',
  'exec',
  'nohup',
  'setsid',
  'busybox',
  'timeout'
])
// Shell keywords that precede the actual command inside a compound
// command — `if …; then rm …; fi` splits into stages whose head is
// `then`; dropping the keyword exposes the verb to the pattern rules.
const KEYWORD_WORDS = new Set([
  'if',
  'then',
  'elif',
  'else',
  'do',
  'done',
  'fi',
  'while',
  'until',
  'for',
  'select',
  'case',
  'esac',
  'time',
  'coproc',
  '!',
  '{',
  '}'
])
const DURATION_WORD = /^[0-9]+(\.[0-9]+)?[smhd]?$/
// Wrapper flags that consume the NEXT word as their argument (`nice -n 19`,
// `timeout -s KILL 10 …`).
const WRAPPER_FLAG_ARG = new Map<string, string[]>([
  ['nice', ['-n']],
  ['timeout', ['-s', '-k']]
])

function unwrapWrappers(words: string[]): string[] {
  const out = [...words]
  // Skip leading flags (with arguments for known arg-taking flags): the
  // same shapes appear after wrappers (`nice -n 19`) and keywords
  // (`time -p`).
  const skipFlags = (argFlags: string[]): void => {
    while (out[0] !== undefined && out[0].startsWith('-')) {
      const flag = out.shift() as string
      if (argFlags.includes(flag) && out[0] !== undefined && !out[0].startsWith('-')) {
        out.shift()
      }
    }
  }
  for (;;) {
    const head = out[0]
    if (head === undefined) break
    if (/^[A-Za-z_][A-Za-z0-9_]*=/.test(head)) {
      out.shift()
      continue
    }
    const base = baseName(head)
    if (KEYWORD_WORDS.has(base)) {
      out.shift()
      skipFlags([])
      continue
    }
    if (WRAPPER_WORDS.has(base)) {
      out.shift()
      skipFlags(WRAPPER_FLAG_ARG.get(base) ?? [])
      if (base === 'timeout' && out[0] !== undefined && DURATION_WORD.test(out[0])) {
        out.shift()
      }
      if (base === 'nice' && out[0] !== undefined && /^-?\d+$/.test(out[0])) {
        out.shift()
      }
      continue
    }
    break
  }
  return out
}

const SHELL_HEADS = new Set(['sh', 'bash', 'dash', 'zsh', 'ksh', 'fish'])
const INTERPRETER_HEADS = new Set(['python', 'python3', 'perl', 'ruby', 'node', 'php', 'lua'])
// awk takes its program as a bare argument — scanned across all words.
const AWK_HEADS = new Set(['awk', 'gawk', 'mawk', 'nawk'])
// Destructive-call names scanned inside interpreter inline code — a
// lexical screen, not a code parser; the named boundary points at the
// honest path (write a script into `.tools/` and run that).
const DESTRUCTIVE_CODE_RE =
  /\b(rmtree|rmSync|rmdirSync|unlinkSync|os\.remove|os\.unlink|os\.rmdir|os\.removedirs|os\.system|os\.popen|subprocess\.(run|call|Popen))\b|\bsystem\s*\(|\bqx\s*\(/
const INTERPRETED_DELETE_VERBS = new Set(['rm', 'rmdir', 'unlink', 'truncate', 'mv', 'shred'])

// Index of the inline-code flag in argv: `-c` anywhere (python, shells),
// `-e` for the interpreters that use it (node, perl, ruby). Combined short
// flags (`sh -ec 'cmd'`) count: the code is the NEXT word.
function inlineCodeIndex(words: string[], head: string): number {
  const flags =
    head === 'node' || head === 'perl' || head === 'ruby'
      ? ['c', 'e']
      : head === 'php'
        ? ['r']
        : head === 'lua'
          ? ['e']
          : ['c']
  for (let i = 1; i < words.length; i++) {
    const w = words[i]
    // node --eval / perl --eval long forms.
    if ((head === 'node' || head === 'perl') && w === '--eval') return i
    if (w.startsWith('--')) continue
    if (w.startsWith('-') && flags.some((f) => w.slice(1).includes(f))) return i
  }
  return -1
}

// --- path classification ------------------------------------------------------

// Where a path operand points relative to the chat directory (the jailed
// cwd). Lexical only — the jail is the enforcing layer.
export type PathReach = 'inside' | 'tmp' | 'escape' | 'devnull'

export function classifyPath(operandRaw: string): PathReach {
  // Redirect targets are read bare (quote chars included) — strip matched
  // surrounding quotes before classification.
  const operand = operandRaw.replace(/^"(.*)"$/s, '$1').replace(/^'(.*)'$/s, '$1')
  if (operand === '/dev/null' || operand.startsWith('/dev/fd/')) return 'devnull'
  // Tilde expands to the user's home — always outside the chat directory.
  if (operand === '~' || operand.startsWith('~/')) return 'escape'
  if (operand === '/tmp' || operand.startsWith('/tmp/')) return 'tmp'
  if (operand.startsWith('/')) return 'escape'
  const parts = operand.split('/')
  let depth = 0
  for (const part of parts) {
    if (part === '' || part === '.') continue
    if (part === '..') {
      depth -= 1
      if (depth < 0) return 'escape'
    } else {
      depth += 1
    }
  }
  return 'inside'
}

// --- pattern rules ------------------------------------------------------------

const PRIVILEGE_WORDS = new Set(['sudo', 'doas', 'su'])
const DOWNLOADER_WORDS = new Set(['curl', 'wget', 'fetch', 'nc', 'netcat', 'scp', 'ftp', 'sftp'])
const SHELL_WORDS = new Set([
  'sh',
  'bash',
  'dash',
  'zsh',
  'ksh',
  'fish',
  'python',
  'python3',
  'perl',
  'ruby',
  'node',
  'php',
  'eval',
  'exec',
  'source'
])
const FIND_DELETE_EXEC = new Set(['rm', 'rmdir', 'mv', 'unlink', 'shred'])

const baseName = (word: string): string => {
  const idx = word.lastIndexOf('/')
  return idx === -1 ? word : word.slice(idx + 1)
}

const unescapeWord = (word: string): string => word.replace(/\\(["'\\ ])/g, '$1')

const hasFlag = (words: string[], flags: string[]): boolean =>
  words.slice(1).some((w) => w.startsWith('-') && flags.some((f) => w.slice(1).includes(f)))

const RECURSIVE_FLAGS = ['r', 'R']

// rm with recursive flags: escapes and unbounded shapes are refused; a long
// but explicit file list above the threshold is refused; a short named list
// stands (turn = approval, design doc §4).
function analyzeRm(words: string[]): PrecheckVerdict | null {
  if (!hasFlag(words, RECURSIVE_FLAGS)) return null
  const operands = words
    .slice(1)
    .filter((w) => !w.startsWith('-'))
    .map(unescapeWord)
  const escapes = operands.filter((o) => classifyPath(o) === 'escape')
  if (escapes.length > 0) {
    return deny(
      'recursive-delete-escape',
      `recursive delete targets a path outside the chat directory: ${escapes.join(', ')}`
    )
  }
  const unbounded = operands.filter(
    (o) =>
      o === '.' ||
      o === '*' ||
      o === './*' ||
      o.endsWith('/') ||
      o.includes('*') ||
      o.includes('?') ||
      o.includes('[') ||
      // Variable/command operands have unknown breadth — the loop over
      // them is exactly the unbounded delete class.
      o.includes('$') ||
      o.includes('`')
  )
  if (unbounded.length > 0) {
    return deny(
      'recursive-delete-unbounded',
      `recursive delete with an unbounded operand (${unbounded.join(', ')}) — name the files, or delete via the editor`
    )
  }
  if (operands.length > DESTRUCTIVE_LIST_THRESHOLD) {
    return deny(
      'recursive-delete-list',
      `recursive delete lists ${String(operands.length)} paths (cap ${String(DESTRUCTIVE_LIST_THRESHOLD)}) — split the cleanup into smaller commands`
    )
  }
  return allow()
}

function analyzeFind(words: string[], depth: number): PrecheckVerdict | null {
  const deleteIndex = words.findIndex((w) => w === '-delete')
  // -execdir runs the command in the found file's directory — the same
  // delete class as -exec.
  const execIndex = words.findIndex((w) => w === '-exec' || w === '-execdir')
  if (deleteIndex === -1 && execIndex === -1) return null
  const operands = words.slice(1).filter((w) => !w.startsWith('-'))
  const start = operands[0] ?? '.'
  if (classifyPath(unescapeWord(start)) === 'escape') {
    return deny('find-escape', `find starts outside the chat directory: ${start}`)
  }
  if (deleteIndex !== -1) {
    return deny(
      'find-delete',
      'find -delete is refused — enumerate with find, remove the named files via write or the editor'
    )
  }
  const execVerb = baseName(words[execIndex + 1] ?? '')
  if (FIND_DELETE_EXEC.has(execVerb)) {
    return deny('find-exec-delete', `find -exec ${execVerb} is refused — name the files instead`)
  }
  // find -exec/-execdir launching a shell or interpreter per found file:
  // screen the inline code with the full rule set; a delete inside runs
  // once PER FILE (stdin-driven, unbounded by construction). Wrappers
  // (`-exec env rm …`, `-execdir nice shred …`) are unwrapped first.
  const sub = unwrapWrappers(words.slice(execIndex + 1))
  const execVerbUnwrapped = baseName(sub[0] ?? '')
  if (FIND_DELETE_EXEC.has(execVerbUnwrapped)) {
    return deny(
      'find-exec-delete',
      `find -exec ${execVerbUnwrapped} is refused — name the files instead`
    )
  }
  if (
    SHELL_HEADS.has(execVerbUnwrapped) ||
    INTERPRETER_HEADS.has(execVerbUnwrapped) ||
    execVerbUnwrapped === 'eval'
  ) {
    let code = ''
    if (execVerbUnwrapped === 'eval') {
      code = sub.slice(1).join(' ')
    } else {
      const flagIndex = inlineCodeIndex(sub, execVerbUnwrapped)
      code = flagIndex === -1 ? '' : (sub[flagIndex + 1] ?? '')
    }
    if (code.length > 0) {
      if (INTERPRETER_HEADS.has(execVerbUnwrapped) && DESTRUCTIVE_CODE_RE.test(code)) {
        return deny(
          'interpreter-destructive',
          `find -exec ${execVerbUnwrapped} with destructive inline code is refused — name the files instead`
        )
      }
      if (SHELL_HEADS.has(execVerbUnwrapped) || execVerbUnwrapped === 'eval') {
        const inner = precheckCommand(code, depth + 1)
        if (!inner.ok) {
          return deny(
            inner.rule ?? 'shell-c',
            `inside find -exec ${execVerbUnwrapped}: ${inner.reason}`
          )
        }
        if (/\b(rm|rmdir|truncate|shred|unlink)\s/.test(code)) {
          return deny(
            'find-exec-delete',
            `find -exec ${execVerbUnwrapped} running a delete command runs per found file (unbounded) — name the files instead`
          )
        }
      }
    }
  }
  return null
}

// tar --remove-files deletes the archived files: with a glob or `.` that
// is the unbounded delete-in-cwd class; a bounded named list is the
// turn's own call (same policy as rm).
function analyzeTar(words: string[]): PrecheckVerdict | null {
  if (baseName(words[0]) !== 'tar') return null
  if (!words.some((w) => w === '--remove-files')) return null
  const operands = words
    .slice(1)
    .filter((w) => !w.startsWith('-'))
    .map(unescapeWord)
  const unbounded = operands.filter(
    (o) =>
      o === '.' ||
      o === './*' ||
      o.endsWith('/') ||
      o.includes('*') ||
      o.includes('?') ||
      o.includes('[') ||
      o.includes('$') ||
      o.includes('`')
  )
  if (unbounded.length > 0) {
    return deny(
      'tar-remove-files',
      `tar --remove-files with an unbounded operand (${unbounded.join(', ')}) — archive first, remove the named files via the editor`
    )
  }
  if (operands.length > DESTRUCTIVE_LIST_THRESHOLD) {
    return deny(
      'tar-remove-files-list',
      `tar --remove-files lists ${String(operands.length)} paths (cap ${String(DESTRUCTIVE_LIST_THRESHOLD)}) — split the cleanup`
    )
  }
  return null
}

function analyzeGitClean(words: string[]): PrecheckVerdict | null {
  if (baseName(words[0]) !== 'git') return null
  // `git <globals> clean …`: walk past -C and the other argument-taking
  // global flags (-c, --git-dir, --work-tree) to the subcommand; the -C
  // path is checked only for the destructive subcommand (a read-only
  // `git -C status` outside the repo simply fails at runtime — refusing
  // it would be a false positive).
  let cleanIndex = -1
  let cPathEscape: string | null = null
  const ARG_TAKING_GLOBAL = new Set(['-c', '--git-dir', '--work-tree', '--namespace'])
  for (let i = 1; i < words.length; i++) {
    const w = words[i]
    if (w === '-C') {
      const target = words[i + 1]
      if (target !== undefined && classifyPath(unescapeWord(target)) === 'escape') {
        cPathEscape = target
      }
      i++
      continue
    }
    if (ARG_TAKING_GLOBAL.has(w)) {
      i++ // its argument (or the =form is a single word — skipped by startsWith('-') anyway)
      continue
    }
    if (w === 'clean') {
      cleanIndex = i
      break
    }
    if (w.startsWith('-')) continue
    break
  }
  if (cleanIndex === -1) return null
  if (cPathEscape !== null) {
    return deny(
      'git-clean-escape',
      `git -C targets a path outside the chat directory: ${cPathEscape}`
    )
  }
  const rest = words.slice(cleanIndex + 1)
  const force = rest.some(
    (w) => w === '--force' || (w.startsWith('-') && !w.startsWith('--') && w.slice(1).includes('f'))
  )
  if (!force) return null
  const escapes = rest.filter(
    (w) => !w.startsWith('-') && classifyPath(unescapeWord(w)) === 'escape'
  )
  if (escapes.length > 0) {
    return deny(
      'git-clean-escape',
      `git clean targets a path outside the chat directory: ${escapes.join(', ')}`
    )
  }
  return deny(
    'git-clean',
    'git clean -f wipes untracked files broadly — remove the named files instead'
  )
}

function analyzeTruncate(words: string[]): PrecheckVerdict | null {
  if (baseName(words[0]) !== 'truncate') return null
  const operands = words.slice(1).filter((w) => !w.startsWith('-'))
  const unbounded = operands.find((o) => o.includes('*') || o === '.' || o.endsWith('/'))
  if (unbounded !== undefined) {
    return deny(
      'truncate-unbounded',
      `truncate with an unbounded operand (${unbounded}) is refused`
    )
  }
  const escapes = operands.filter((o) => classifyPath(unescapeWord(o)) === 'escape')
  if (escapes.length > 0) {
    return deny(
      'truncate-escape',
      `truncate targets a path outside the chat directory: ${escapes.join(', ')}`
    )
  }
  return null
}

function analyzeWriteVerb(words: string[]): PrecheckVerdict | null {
  if (words.length === 0) return null
  const verb = baseName(words[0])
  if (verb === 'cp' || verb === 'mv' || verb === 'ln') {
    const operands = words
      .slice(1)
      .filter((w) => !w.startsWith('-'))
      .map(unescapeWord)
    const target = operands[1]
    if (target !== undefined && classifyPath(target) === 'escape') {
      return deny('write-escape', `${verb} writes outside the chat directory: ${target}`)
    }
    return null
  }
  if (verb === 'tee') {
    const targets = words.slice(1).filter((w) => !w.startsWith('-'))
    const escape = targets.find((t) => classifyPath(unescapeWord(t)) === 'escape')
    if (escape !== undefined) {
      return deny('write-escape', `tee writes outside the chat directory: ${escape}`)
    }
    return null
  }
  if (verb === 'dd') {
    const of = words.find((w) => w.startsWith('of='))
    if (of !== undefined && classifyPath(unescapeWord(of.slice(3))) === 'escape') {
      return deny('write-escape', `dd writes outside the chat directory: ${of.slice(3)}`)
    }
    return null
  }
  return null
}

// The full deterministic analysis. `depth` guards the recursion: a
// pathological nesting of executing contexts (~$($($(...)))) would
// otherwise overflow the stack — the refusal is a safe failure.
const ANALYSIS_MAX_DEPTH = 32

export function precheckCommand(command: string, depth = 0): PrecheckVerdict {
  if (command.trim().length === 0) return deny('empty', 'empty command')
  if (depth > ANALYSIS_MAX_DEPTH) {
    return deny('analysis-depth', 'command nesting exceeds the analysis depth — split the command')
  }
  // Every executing snippet inside the line is analyzed with the full rule
  // set: $(…), <(…), >(…), backticks, { …; } groups. Empty groups (`{}`
  // find placeholders, `()`) carry no commands and are skipped.
  for (const group of extractCommandGroups(command)) {
    if (group.trim().length === 0) continue
    const inner = precheckCommand(group, depth + 1)
    if (!inner.ok) {
      return deny(inner.rule ?? 'substitution', `inside $(…): ${inner.reason}`)
    }
  }
  const rawStages = splitPipelines(command)
  const stages = rawStages.map((s) => splitStage(s))
  const unwrapped = stages.map((s) => unwrapWrappers(s.words))

  // Privilege escalation anywhere in the line.
  for (const words of unwrapped) {
    for (const word of words) {
      if (PRIVILEGE_WORDS.has(baseName(word))) {
        return deny('privilege', `${baseName(word)} is not available inside the chat sandbox`)
      }
    }
  }

  // A downloader feeding an interpreter stage: fetched content is never
  // executed (the jail has no network either — this names the boundary).
  for (let i = 0; i < unwrapped.length - 1; i++) {
    const left = baseName(unwrapped[i][0] ?? '')
    const right = baseName(unwrapped[i + 1][0] ?? '')
    if (DOWNLOADER_WORDS.has(left) && SHELL_WORDS.has(right)) {
      return deny(
        'pipe-download-execute',
        `piping ${left} into ${right} is refused — the sandbox has no network, and fetched content is never executed`
      )
    }
  }

  for (let s = 0; s < stages.length; s++) {
    const stage = stages[s]
    const words = unwrapped[s]
    if (words.length === 0 && stage.redirects.length === 0) continue // empty stage
    const head = words.length === 0 ? '' : baseName(words[0])

    // Executing contexts with their own grammar. (Here-doc bodies need no
    // special handling: newline splitting already makes each body line its
    // own stage, analyzed with the full rule set.)
    if (SHELL_HEADS.has(head)) {
      const cIndex = inlineCodeIndex(words, head)
      if (cIndex !== -1 && typeof words[cIndex + 1] === 'string' && words[cIndex + 1].length > 0) {
        const inner = precheckCommand(words[cIndex + 1], depth + 1)
        if (!inner.ok) {
          return deny(inner.rule ?? 'shell-c', `inside ${head} -c: ${inner.reason}`)
        }
      }
      // Here-strings: `bash <<< 'program'` feeds the string as stdin.
      const heredocString = hereStringCode(rawStages[s])
      if (heredocString !== null && heredocString.trim().length > 0) {
        const inner = precheckCommand(heredocString, depth + 1)
        if (!inner.ok) {
          return deny(inner.rule ?? 'here-string', `inside the here-string: ${inner.reason}`)
        }
      }
    }
    if (head === 'eval' && words.length > 1) {
      const inner = precheckCommand(words.slice(1).join(' '), depth + 1)
      if (!inner.ok) {
        return deny(inner.rule ?? 'eval', `inside eval: ${inner.reason}`)
      }
    }
    if (INTERPRETER_HEADS.has(head)) {
      const cIndex = inlineCodeIndex(words, head)
      const code = cIndex === -1 ? '' : (words[cIndex + 1] ?? '')
      if (code.length > 0 && DESTRUCTIVE_CODE_RE.test(code)) {
        return deny(
          'interpreter-destructive',
          `${head} inline code with destructive calls is refused — write the script into .tools/ with write and run it by name instead`
        )
      }
    }
    if (AWK_HEADS.has(head)) {
      const program = words.slice(1).filter((w) => !w.startsWith('-') && !w.includes('='))
      if (program.some((w) => DESTRUCTIVE_CODE_RE.test(w))) {
        return deny(
          'interpreter-destructive',
          'awk with destructive calls (system/qx) is refused — write the script into .tools/ with write and run it by name instead'
        )
      }
    }
    if (head === 'xargs') {
      const deleteVerb = words
        .slice(1)
        .map(baseName)
        .find((w) => INTERPRETED_DELETE_VERBS.has(w))
      if (deleteVerb !== undefined) {
        return deny(
          'xargs-delete',
          `xargs ${deleteVerb} takes its targets from stdin (unbounded) — name the files instead`
        )
      }
      // xargs launching a shell/interpreter per line (`xargs -I{} bash -c
      // '…'`) — screen the inline code with the full rule set.
      for (let w = 1; w < words.length; w++) {
        const base = baseName(words[w])
        if (!SHELL_HEADS.has(base) && !INTERPRETER_HEADS.has(base) && base !== 'eval') continue
        const sub = words.slice(w)
        const cIndex = inlineCodeIndex(sub, base)
        const code = cIndex === -1 ? '' : (sub[cIndex + 1] ?? '')
        if (base === 'eval') {
          const inner = precheckCommand(sub.slice(1).join(' '), depth + 1)
          if (!inner.ok) {
            return deny(inner.rule ?? 'eval', `inside xargs eval: ${inner.reason}`)
          }
          continue
        }
        if (code.length > 0) {
          if (INTERPRETER_HEADS.has(base) && DESTRUCTIVE_CODE_RE.test(code)) {
            return deny(
              'interpreter-destructive',
              `xargs ${base} inline code with destructive calls is refused — name the files instead`
            )
          }
          if (SHELL_HEADS.has(base)) {
            const inner = precheckCommand(code, depth + 1)
            if (!inner.ok) {
              return deny(inner.rule ?? 'shell-c', `inside xargs ${base} -c: ${inner.reason}`)
            }
            // xargs feeds the code from stdin: even a per-invocation
            // bounded delete repeats for every input line — unbounded.
            if (/\b(rm|rmdir|truncate|shred|unlink)\s/.test(code)) {
              return deny(
                'xargs-delete',
                `xargs ${base} running a delete command takes its targets from stdin (unbounded) — name the files instead`
              )
            }
          }
        }
      }
    }

    for (const redirect of stage.redirects) {
      if (redirect.target.length === 0) {
        return deny('redirect-missing-target', `redirection ${redirect.op} has no target`)
      }
      if (redirect.op !== '<' && classifyPath(unescapeWord(redirect.target)) === 'escape') {
        return deny(
          'redirect-escape',
          `redirection ${redirect.op} targets a path outside the chat directory: ${redirect.target}`
        )
      }
    }
    if (head === 'rm') {
      const verdict = analyzeRm(words)
      if (verdict && !verdict.ok) return verdict
    }
    if (head === 'find') {
      const verdict = analyzeFind(words, depth)
      if (verdict && !verdict.ok) return verdict
    }
    if (head === 'git') {
      const verdict = analyzeGitClean(words)
      if (verdict && !verdict.ok) return verdict
    }
    if (head === 'truncate') {
      const verdict = analyzeTruncate(words)
      if (verdict && !verdict.ok) return verdict
    }
    if (head === 'tar') {
      const verdict = analyzeTar(words)
      if (verdict && !verdict.ok) return verdict
    }
    const writeVerdict = analyzeWriteVerb(words)
    if (writeVerdict && !writeVerdict.ok) return writeVerdict
  }
  return allow()
}
