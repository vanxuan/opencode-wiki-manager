/**
 * Merge-safe wiki history.
 *
 * The old design appended to one shared `log.md`, so two branches almost always
 * conflicted during a merge. Since 0.4 every log entry is its own immutable
 * markdown file under `<wiki>/log/` with a unique timestamped name. Git merges
 * separate files cleanly; a legacy `log.md` is still read (never written).
 */
import { randomUUID } from "node:crypto"
import { existsSync, readdirSync, readFileSync } from "node:fs"
import * as path from "node:path"

/** One parsed log entry, from the legacy `log.md` or a single-entry file. */
export interface WikiLogEntry {
  date: string
  op: string
  title: string
  /** Raw detail lines, including their list markers when parsed from markdown. */
  details: string[]
  /** Heading text without the leading `## `, e.g. `[2026-12-25] ingest | Title`. */
  heading: string
  /** `log.md` for legacy entries or `log/<file>.md` for entry files. */
  source: string
  /** Date/time sort key; legacy entries sort before files on the same day. */
  sortKey: string
}

/** Input for a new immutable log entry file. */
export interface WikiLogEntryInput {
  date: string
  op?: string
  title: string
  details?: string[]
  /** Injected clock for deterministic tests; defaults to now. */
  at?: Date
}

/** A prepared entry file, ready to pass to `writeWikiChanges`. */
export interface WikiLogEntryFile {
  relativePath: string
  path: string
  content: string
  heading: string
  entry: WikiLogEntry
}

const LOG_DIR = "log"
const LEGACY_LOG = "log.md"
const LOG_HEADING = /^\[(\d{4}-\d{2}-\d{2})\]\s+([^\s|]+)\s*\|\s*(.*)$/
const FILE_STAMP = /^(\d{4})-(\d{2})-(\d{2})T(\d{2})-(\d{2})-(\d{2})-(\d{3})Z/

function cleanText(value: string): string {
  return value.replace(/\s+/g, " ").trim()
}

function cleanOp(value: string | undefined): string {
  const op = cleanText(value ?? "") || "note"
  return op.slice(0, 40)
}

function slug(value: string, fallback: string, maxChars = 36): string {
  const normalized = value
    .normalize("NFKD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, maxChars)
    .replace(/-+$/g, "")
  return normalized || fallback
}

function timestampFor(at: Date | undefined): string {
  const iso = (at ?? new Date()).toISOString()
  return iso.replace(/[:.]/g, "-")
}

export function logEntryDirectory(wikiDir: string): string {
  return path.join(path.resolve(wikiDir), LOG_DIR)
}

/** Heading text shared by the legacy timeline and single-entry files. */
export function logHeading(input: { date: string; op: string; title: string }): string {
  return `[${input.date}] ${input.op} | ${cleanText(input.title).slice(0, 200)}`
}

/** Render one standalone log entry file. */
export function renderLogEntry(input: { date: string; op: string; title: string; details?: string[] }): string {
  const details = (input.details ?? [])
    .map((detail) => cleanText(detail))
    .filter(Boolean)
    .map((detail) => `- ${detail}`)
  const heading = logHeading(input)
  return [`## ${heading}`, ...details].join("\n") + "\n"
}

function parseHeading(heading: string): { date: string; op: string; title: string } {
  const match = LOG_HEADING.exec(heading)
  if (!match) return { date: "", op: "", title: heading.trim() }
  return { date: match[1] ?? "", op: match[2] ?? "", title: (match[3] ?? "").trim() }
}

/** Parse one markdown log stream (legacy timeline or a single-entry file). */
export function parseLogText(content: string): Omit<WikiLogEntry, "source" | "sortKey">[] {
  const entries: Omit<WikiLogEntry, "source" | "sortKey">[] = []
  let current: { heading: string; lines: string[] } | undefined
  const flush = () => {
    if (!current) return
    const parsed = parseHeading(current.heading)
    entries.push({ ...parsed, heading: current.heading, details: current.lines.slice() })
  }
  let inFence = false
  for (const line of content.replace(/\r\n?/g, "\n").split("\n")) {
    const fence = /^\s*(```|~~~)/.test(line)
    if (!fence && !inFence && /^##\s+\[/.test(line)) {
      flush()
      current = { heading: line.replace(/^##\s+/, "").trim(), lines: [] }
      continue
    }
    if (fence) inFence = !inFence
    if (current && line.trim().length > 0) current.lines.push(line.trim())
  }
  flush()
  return entries
}

function fileSortKey(filename: string, date: string): string {
  const match = FILE_STAMP.exec(filename)
  if (match) {
    const [, y, mo, d, h, mi, s, ms] = match
    return `${y}-${mo}-${d}T${h}:${mi}:${s}.${ms}Z|1|${filename}`
  }
  return `${date || "0000-00-00"}T00:00:00.000Z|1|${filename}`
}

function legacySortKey(date: string, index: number): string {
  return `${date || "0000-00-00"}T00:00:00.000Z|0|${String(index).padStart(6, "0")}`
}

/**
 * Read all log entries: legacy `log.md` first (read-only) plus every immutable
 * file under `log/`, sorted by date/time.
 */
export function readLogEntries(wikiDir: string): WikiLogEntry[] {
  const root = path.resolve(wikiDir)
  const entries: WikiLogEntry[] = []

  const legacyPath = path.join(root, LEGACY_LOG)
  const legacyExists = existsSync(legacyPath)
  if (legacyExists) {
    try {
      const parsed = parseLogText(readFileSync(legacyPath, "utf-8"))
      parsed.forEach((entry, index) => {
        entries.push({
          ...entry,
          source: LEGACY_LOG,
          sortKey: legacySortKey(entry.date, index),
        })
      })
    } catch {
      // An unreadable legacy file must not hide the immutable entry files.
    }
  }

  const dir = path.join(root, LOG_DIR)
  if (existsSync(dir)) {
    let files: string[] = []
    try {
      files = readdirSync(dir, { withFileTypes: true })
        .filter((entry) => entry.isFile() && entry.name.toLowerCase().endsWith(".md"))
        .map((entry) => entry.name)
        .sort()
    } catch {
      files = []
    }
    for (const filename of files) {
      try {
        const parsed = parseLogText(readFileSync(path.join(dir, filename), "utf-8"))
        for (const [index, entry] of parsed.entries()) {
          entries.push({
            ...entry,
            source: `log/${filename}`,
            sortKey: `${fileSortKey(filename, entry.date)}-${String(index).padStart(3, "0")}`,
          })
        }
      } catch {
        // Skip an unreadable entry file.
      }
    }
  }

  return entries.sort((left, right) => left.sortKey.localeCompare(right.sortKey))
}

/** Build a unique single-entry log file (not written yet). */
export function createLogEntryFile(wikiDir: string, input: WikiLogEntryInput): WikiLogEntryFile {
  const date = /^\d{4}-\d{2}-\d{2}$/.test(input.date) ? input.date : new Date().toISOString().slice(0, 10)
  const op = cleanOp(input.op)
  const title = cleanText(input.title) || "note"
  const details = (input.details ?? []).map(cleanText).filter(Boolean)
  const stamp = timestampFor(input.at)
  const base = `${stamp}-${slug(op, "note", 16)}-${slug(title, "entry")}`
  let filename = ""
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const candidate = `${base}-${randomUUID().slice(0, 6)}.md`
    if (!existsSync(path.join(logEntryDirectory(wikiDir), candidate))) {
      filename = candidate
      break
    }
  }
  if (!filename) filename = `${base}-${randomUUID().slice(0, 12)}.md`
  const relativePath = `log/${filename}`
  const absPath = path.join(logEntryDirectory(wikiDir), filename)
  const content = renderLogEntry({ date, op, title, details })
  const heading = logHeading({ date, op, title })
  return {
    relativePath,
    path: absPath,
    content,
    heading,
    entry: {
      date,
      op,
      title,
      details: details.map((detail) => `- ${detail}`),
      heading,
      source: relativePath,
      sortKey: fileSortKey(filename, date),
    },
  }
}

/** Latest log heading with its `## ` prefix, or undefined when empty. */
export function latestLogHeading(wikiDir: string): string | undefined {
  const entries = readLogEntries(wikiDir)
  const last = entries.at(-1)
  return last ? `## ${last.heading}` : undefined
}

/** Most recent log headings (without `## `), oldest first. */
export function recentLogHeadings(wikiDir: string, limit = 3): string[] {
  return readLogEntries(wikiDir)
    .slice(-Math.max(1, limit))
    .map((entry) => entry.heading)
}
