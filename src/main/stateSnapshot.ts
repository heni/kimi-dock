// The [app state] block (design doc 2026-12-05 §6 F1/F2): a fresh,
// machine-read snapshot of reality appended to every offline-chat request —
// the current date and the chat directory's top level. It anchors the model
// in the actual state of affairs instead of its memory of earlier turns.
// Pure (no Electron, no fs): index.ts collects the listing through the
// workspace gateway and wires the block into the request body; unit tests
// compile this module with the project's tsc and run it under node:test.
//
// Cost bound (Q1): one readdir of the top level plus a stat per top-level
// file — never a recursive walk (a build tree like target/ would price every
// request in thousands of stats). Depth belongs to the read tool.

export interface SnapshotEntry {
  name: string
  isDirectory: boolean
  size: number
}

// A hidden service class (.rules.md, .tools/, .out/, .snapshots/): shown as
// one aggregated line, never expanded (design doc §6 F1).
export interface HiddenClass {
  name: string
  isDirectory: boolean
  entries: number | null
}

export type DirectoryState =
  | { kind: 'missing' }
  | { kind: 'present'; entries: SnapshotEntry[]; hidden: HiddenClass[] }

function entryLine(entry: SnapshotEntry): string {
  return entry.isDirectory
    ? `- ${entry.name}/ (dir)`
    : `- ${entry.name} (file, ${String(entry.size)} bytes)`
}

function hiddenLine(hidden: HiddenClass): string {
  if (!hidden.isDirectory) return `- ${hidden.name} (hidden)`
  const count = hidden.entries === null ? 'unreadable' : `${String(hidden.entries)} entries`
  return `- ${hidden.name}/ (${count}, hidden service class)`
}

export function buildStateBlock(input: {
  dateLocal: string
  timeZone: string
  state: DirectoryState
  maxEntries: number
}): string {
  const lines = [
    '[app state — injected by the app, fresh at this request]',
    `Date: ${input.dateLocal} (${input.timeZone})`
  ]
  if (input.state.kind === 'missing') {
    lines.push('Chat directory: does not exist yet — the first write creates it.')
    return lines.join('\n')
  }
  const { entries, hidden } = input.state
  if (entries.length === 0 && hidden.length === 0) {
    lines.push('Chat directory: empty (no artifacts yet).')
    return lines.join('\n')
  }
  const shown = entries.slice(0, input.maxEntries)
  const omitted = entries.length - shown.length
  lines.push(`Chat directory top level (${String(entries.length)} entries):`)
  for (const entry of shown) lines.push(entryLine(entry))
  for (const item of hidden) lines.push(hiddenLine(item))
  if (omitted > 0) {
    lines.push(`… and ${String(omitted)} more entries — call read() for the full manifest.`)
  }
  return lines.join('\n')
}

// The block rides as the LAST message of the request (design doc §6 F2):
// fresh facts at the generation point, and the stable history prefix is not
// rebuilt when the directory changes. The mutation touches only the outgoing
// request body — the transcript in the renderer never sees the block, so
// nothing is persisted and the next request gets a freshly built one.
export function appendStateBlock(body: Record<string, unknown>, block: string): void {
  const messages = body.messages
  if (!Array.isArray(messages)) return
  messages.push({ role: 'system', content: block })
}
