/**
 * Parses wiki pages: frontmatter, `[[wikilinks]]`, and titles.
 *
 * Pure functions over strings; filesystem scanning lives in `graph.ts`. The
 * frontmatter reader is deliberately minimal because the wiki protocol defines
 * a small fixed key set (legacy pages carry the original four keys and default
 * to `kind: knowledge`), so a purpose-built parser avoids a YAML dependency.
 *
 * Link extraction ignores fenced code blocks and inline code spans: the wiki
 * protocol quotes literal `[[wiki/page-name]]` examples, and counting those as
 * links would poison every orphan and dangling-link report.
 */

import {
  normalizeRecordKind,
  type WikiRecordKind,
} from "./records.js"

/** A single `[[target]]`, `[[target|alias]]`, or `[[target#anchor]]` link. */
export interface WikiLink {
  /** Text inside the brackets, as written (for example `wiki/plugin#usage`). */
  raw: string
  /** Link target without alias or anchor, trimmed. */
  target: string
  /** Optional `#section` suffix. */
  anchor?: string
  /** Optional `|display text` suffix. */
  alias?: string
}

/** One problem found while parsing a page's frontmatter block. */
export interface FrontmatterIssue {
  key?: string
  message: string
}

/** Frontmatter of a wiki record, parsed against the protocol keys. */
export interface ParsedFrontmatter {
  /** Whether a `---` delimited block was present at the top of the file. */
  present: boolean
  title?: string
  /** Typed record kind; absent on legacy pages (which default to knowledge). */
  kind?: WikiRecordKind
  /** Raw `kind` value when present (kept to explain invalid values). */
  kindRaw?: string
  /** Persisted catalog summary; falls back to the legacy index or first paragraph. */
  summary?: string
  tags: string[]
  sourceRefs: string[]
  /** Raw `lastReviewed` value as written (kept for display). */
  lastReviewedRaw?: string
  /** Parsed `lastReviewed` as epoch milliseconds, or undefined when unparseable. */
  lastReviewedMs?: number
  /** Parse problems (missing/placeholder date, duplicate key, unknown shape). */
  issues: FrontmatterIssue[]
}

/** One heading and the text below it, for search snippets. */
export interface WikiSection {
  /** Heading text without the leading `#` markers; empty for the intro. */
  heading: string
  /** 1-6 for `#`..`######`, 0 for text before the first heading. */
  level: number
  /** 1-based line number inside the body (after frontmatter). */
  line: number
  /** Body text below the heading, excluding the heading line. */
  text: string
}

/** A parsed wiki page: metadata, links, sections, and the first H1 title if any. */
export interface ParsedWikiPage {
  frontmatter: ParsedFrontmatter
  /** Best display title: frontmatter title, first `# heading`, or file name. */
  headingTitle?: string
  /** Links in document order, fenced code and inline code excluded. */
  links: WikiLink[]
  /** Targets of standard `[text](path.md)` links (catalog evidence for index.md). */
  mdPageLinks: string[]
  /** Rough number of body words (diagnostics only). */
  wordCount: number
  /** Headings with their section text, in document order. */
  sections: WikiSection[]
  /** First non-heading paragraph, plain text, capped for display. */
  summary?: string
  /** Number of U+FFFD replacement characters in the raw page. */
  replacementChars: number
}

/**
 * Normalize a path or link target for comparison: posix separators, no
 * `.md`/`.markdown` suffix, no leading `.opencode/wiki/`, `wiki/`, or `./`
 * prefix, lowercased. `entities/plugin.md`, `wiki/entities/plugin`, and
 * `.opencode/wiki/entities/plugin` all normalize to `entities/plugin`.
 */
export function normalizePageId(target: string): string {
  let id = target.trim().replace(/\\/g, "/")
  id = id.replace(/\.(md|markdown)$/i, "")
  id = id.replace(/^\.\//, "")
  id = id.replace(/^(\.opencode\/)?wiki\//i, "")
  id = id.replace(/\/+$/, "").replace(/^\/+/, "")
  return id.toLowerCase()
}

/** Extract the basename of a normalized page id (`entities/plugin` -> `plugin`). */
export function pageBasename(pageId: string): string {
  const idx = pageId.lastIndexOf("/")
  return idx >= 0 ? pageId.slice(idx + 1) : pageId
}

/** Strip surrounding single or double quotes and whitespace from a scalar. */
function unquote(value: string): string {
  const v = value.trim()
  if (v.length >= 2 && v.startsWith('"') && v.endsWith('"')) {
    try {
      const parsed = JSON.parse(v) as unknown
      if (typeof parsed === "string") return parsed.trim()
    } catch {
      // Fall through to the simple quote strip for hand-written values.
    }
  }
  if (v.length >= 2 && v.startsWith("'") && v.endsWith("'")) {
    return v.slice(1, -1).trim()
  }
  return v
}

/** Parse an inline `[a, b, c]` array or a comma-separated scalar into items. */
function splitList(value: string): string[] {
  const inner = /^\[(.*)\]$/.exec(value)?.[1] ?? value
  return inner
    .split(",")
    .map((s) => unquote(s))
    .filter((s) => s.length > 0)
}

/**
 * Parse `lastReviewed` leniently: bare `YYYY-MM-DD`, optional time, or any
 * string `Date.parse` accepts. Placeholder values like `<date>` are reported,
 * not parsed.
 */
function parseReviewDate(raw: string): { ms?: number; issue?: string } {
  const v = unquote(raw)
  if (v.length === 0) return { issue: "lastReviewed is empty" }
  if (/^<.*>$/.test(v)) return { issue: `lastReviewed is an unreplaced placeholder ("${v}")` }

  const m =
    /^(\d{4})-(\d{2})-(\d{2})(?:[T ]\d{2}:\d{2}(?::\d{2})?(?:Z|[+-]\d{2}:?\d{2})?)?$/.exec(v)
  if (!m) {
    const fallback = Date.parse(v)
    return Number.isFinite(fallback)
      ? { ms: fallback }
      : { issue: `lastReviewed is not a date ("${v}")` }
  }

  // `Date.parse` normalizes impossible dates (2026-02-30 becomes March 2),
  // so validate the calendar day before parsing.
  const year = Number(m[1])
  const month = Number(m[2])
  const day = Number(m[3])
  const leap = (year % 4 === 0 && year % 100 !== 0) || year % 400 === 0
  const daysInMonth = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]
  if (month < 1 || month > 12 || day < 1 || day > (daysInMonth[month - 1] ?? 0)) {
    return { issue: `lastReviewed is not a real date ("${v}")` }
  }

  const iso = m[0].includes("T")
    ? m[0]
    : m[0].includes(" ")
      ? m[0].replace(" ", "T")
      : `${m[0]}T00:00:00`
  const ms = Date.parse(iso)
  return Number.isFinite(ms) ? { ms } : { issue: `lastReviewed is not a real date ("${v}")` }
}

/**
 * Parse the YAML frontmatter block of a wiki page.
 *
 * Accepts only the protocol keys (`title`, `tags`, `sourceRefs`,
 * `lastReviewed`); other keys are ignored. Handles scalar values, inline
 * arrays, comma lists, and `- item` block lists. Missing frontmatter is a lint
 * finding, not a parse error.
 */
export function parseFrontmatter(content: string): ParsedFrontmatter {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const result: ParsedFrontmatter = { present: false, tags: [], sourceRefs: [], issues: [] }

  const lines = text.split("\n")
  if (lines[0]?.trim() !== "---") return result
  result.present = true

  let end = -1
  for (let i = 1; i < lines.length; i++) {
    const t = lines[i]!.trim()
    if (t === "---" || t === "...") {
      end = i
      break
    }
  }
  if (end < 0) {
    result.issues.push({ message: "frontmatter block is never closed" })
    end = lines.length
  }

  const seen = new Set<string>()
  let currentListKey: string | undefined
  let pendingList: string[] = []

  const flushPending = () => {
    if (currentListKey && pendingList.length > 0) {
      if (currentListKey === "tags") result.tags = pendingList.slice()
      else if (currentListKey === "sourceRefs") result.sourceRefs = pendingList.slice()
    }
    pendingList = []
    currentListKey = undefined
  }

  for (let i = 1; i < end; i++) {
    const line = lines[i]!
    const itemMatch = /^\s+-\s+(.*)$/.exec(line)
    if (itemMatch && currentListKey) {
      pendingList.push(unquote(itemMatch[1]!))
      continue
    }
    flushPending()

    const kv = /^([A-Za-z][\w-]*):[ \t]*(.*)$/.exec(line)
    if (!kv) continue
    const key = kv[1]!
    const value = kv[2]!.trim()
    if (seen.has(key)) result.issues.push({ key, message: `duplicate key "${key}" (last one wins)` })
    seen.add(key)

    switch (key) {
      case "title":
        result.title = unquote(value) || undefined
        break
      case "kind": {
        const rawKind = unquote(value)
        result.kindRaw = rawKind
        if (rawKind.length === 0) {
          result.issues.push({ key, message: 'required key "kind" is empty' })
        } else {
          const normalized = normalizeRecordKind(rawKind)
          if (normalized) result.kind = normalized
          else {
            result.issues.push({
              key,
              message: `kind must be one of knowledge, skill, instruction (found "${rawKind}")`,
            })
          }
        }
        break
      }
      case "summary": {
        const summary = unquote(value).replace(/\s+/g, " ").trim()
        if (summary.length > 0) result.summary = summary
        break
      }
      case "tags":
      case "sourceRefs": {
        if (value.length === 0) {
          // A block list may follow: collect `- item` lines until the next key.
          currentListKey = key
          pendingList = []
        } else if (value === "[]") {
          // Explicit empty list.
        } else {
          const items = splitList(value)
          if (key === "tags") result.tags = items
          else result.sourceRefs = items
        }
        break
      }
      case "lastReviewed": {
        result.lastReviewedRaw = unquote(value)
        const parsed = parseReviewDate(value)
        if (parsed.ms !== undefined) result.lastReviewedMs = parsed.ms
        if (parsed.issue) result.issues.push({ key, message: parsed.issue })
        break
      }
      default:
        break // Unknown keys are legal, just not protocol keys.
    }
  }

  flushPending()

  // The protocol defines four keys. A block that omits one still parses, but
  // lint should surface the gap instead of silently accepting it.
  if (!seen.has("title")) {
    result.issues.push({ key: "title", message: 'missing required key "title"' })
  } else if (!result.title) {
    result.issues.push({ key: "title", message: 'required key "title" is empty' })
  }
  for (const key of ["tags", "sourceRefs", "lastReviewed"] as const) {
    if (!seen.has(key)) {
      result.issues.push({ key, message: `missing required key "${key}"` })
    }
  }

  return result
}

/**
 * Extract wikilinks from page content, skipping fenced code blocks (``` or
 * ~~~) and inline backtick spans.
 */
export function parseWikiLinks(content: string): WikiLink[] {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const links: WikiLink[] = []
  let inFence = false

  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    // Drop inline code spans so `[[wiki/example]]` in prose is not a link.
    const scrubbed = line.replace(/`[^`\n]*`/g, "")
    for (const m of scrubbed.matchAll(/\[\[([^\][\n]+)\]\]/g)) {
      const raw = m[1]!.trim()
      if (raw.length === 0) continue

      const [targetPart, ...aliasParts] = raw.split("|")
      const alias = aliasParts.length > 0 ? aliasParts.join("|").trim() : undefined
      const [target, ...anchorParts] = (targetPart ?? "").split("#")
      const anchor = anchorParts.length > 0 ? anchorParts.join("#").trim() : undefined
      const targetClean = (target ?? "").trim()
      if (targetClean.length === 0) continue

      links.push({ raw, target: targetClean, anchor, alias })
    }
  }

  return links
}

/**
 * Extract standard markdown links pointing at local `.md` files. Used only for
 * `index.md` catalog detection; cross-reference edges stay wikilink-based.
 */
export function parseMarkdownPageLinks(content: string): string[] {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const targets: string[] = []
  let inFence = false

  for (const line of text.split("\n")) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      continue
    }
    if (inFence) continue

    const scrubbed = line.replace(/`[^`\n]*`/g, "")
    for (const m of scrubbed.matchAll(
      /\[[^\]]*\]\((?!https?:|mailto:|#)([^)\s#]+?\.md)(?:#[^)\s]*)?(?:\s+"[^"]*")?\)/g,
    )) {
      const target = m[1]?.trim()
      if (target) targets.push(target)
    }
  }

  return targets
}

/** Split off a leading frontmatter block, mirroring `parseFrontmatter`. */
function splitFrontmatter(content: string): { body: string; present: boolean } {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const lines = text.split("\n")
  if (lines[0]?.trim() !== "---") return { body: text, present: false }

  for (let i = 1; i < lines.length; i++) {
    const trimmed = lines[i]!.trim()
    if (trimmed === "---" || trimmed === "...") {
      return { body: lines.slice(i + 1).join("\n"), present: true }
    }
  }

  // An unclosed block is entirely frontmatter; it cannot contribute links.
  return { body: "", present: true }
}

/** Body text with any leading frontmatter block removed. */
export function wikiBody(content: string): string {
  return splitFrontmatter(content).body
}

/** Reduce inline markdown to readable text for summaries. */
function plainInline(text: string): string {
  return text
    .replace(/\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\]/g, (_match, target: string, alias?: string) => alias ?? target)
    .replace(/\[([^\]]+)\]\([^)]+\)/g, "$1")
    .replace(/[*_`~]/g, "")
    .replace(/\s+/g, " ")
    .trim()
}

/** Split body text into headings and their content, ignoring fenced code. */
export function parseWikiSections(content: string): WikiSection[] {
  const body = wikiBody(content).replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const lines = body.split("\n")
  const sections: WikiSection[] = []
  let heading = ""
  let level = 0
  let start = 1
  let buffer: string[] = []
  let inFence = false

  const flush = () => {
    const text = buffer.join("\n").trim()
    if (heading.length > 0 || text.length > 0) {
      sections.push({ heading, level, line: start, text })
    }
    buffer = []
  }

  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]!
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      buffer.push(line)
      continue
    }
    const match = inFence ? null : /^(#{1,6})\s+(.+)$/.exec(line)
    if (match) {
      flush()
      heading = match[2]!.trim()
      level = match[1]!.length
      start = index + 1
      continue
    }
    buffer.push(line)
  }
  flush()

  return sections.length > 0 ? sections : [{ heading: "", level: 0, line: 1, text: body.trim() }]
}

const CATALOG_WIKILINK =
  /^\s*[-*+]\s+\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\](?:\s+[-–—:]\s*(.*))?\s*$/
const CATALOG_MARKDOWN =
  /^\s*[-*+]\s+\[[^\]]*\]\((?!https?:|mailto:|#)([^)\s#]+?\.(?:md|markdown))(?:#[^)\s]*)?(?:\s+["'][^"']*["'])?\)(?:\s+[-–—:]\s*(.*))?\s*$/

/**
 * Parse catalog summaries from `index.md` entries.
 *
 * Accepts wikilink and markdown catalog lines and wrapped summary lines
 * indented under them. Returns normalized page id -> plain summary.
 */
export function parseCatalogSummaries(indexContent: string): Map<string, string> {
  const text = indexContent.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const lines = text.split("\n")
  const summaries = new Map<string, string>()
  let inFence = false
  let current: { id: string; summary: string } | undefined

  const flush = () => {
    if (!current) return
    const summary = plainInline(current.summary)
    if (summary.length > 0 && !summaries.has(current.id)) summaries.set(current.id, summary)
    current = undefined
  }

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      flush()
      inFence = !inFence
      continue
    }
    if (inFence) continue

    if (current && /^\s+\S/.test(line)) {
      current.summary = `${current.summary} ${line.trim()}`
      continue
    }
    flush()

    const wiki = CATALOG_WIKILINK.exec(line)
    if (wiki) {
      current = { id: normalizePageId(wiki[1] ?? ""), summary: wiki[3] ?? "" }
      continue
    }
    const markdown = CATALOG_MARKDOWN.exec(line)
    if (markdown) {
      current = { id: normalizePageId(markdown[1] ?? ""), summary: markdown[2] ?? "" }
    }
  }
  flush()

  return summaries
}

/** First readable paragraph in the body, capped for an index summary. */
export function pageSummary(content: string, maxChars = 240): string | undefined {
  const body = wikiBody(content).replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const lines = body.split("\n")
  let inFence = false
  let paragraph: string[] = []

  const finish = (): string | undefined => {
    const text = plainInline(paragraph.join(" "))
    if (!text) return undefined
    return text.length > maxChars ? `${text.slice(0, Math.max(0, maxChars - 1)).trimEnd()}...` : text
  }

  for (const line of lines) {
    if (/^\s*(```|~~~)/.test(line)) {
      inFence = !inFence
      if (paragraph.length > 0) {
        const text = finish()
        if (text) return text
      }
      continue
    }
    if (inFence) continue
    const trimmed = line.trim()
    if (trimmed.startsWith("#")) {
      if (paragraph.length > 0) {
        const text = finish()
        if (text) return text
      }
      continue
    }
    if (trimmed.length === 0) {
      if (paragraph.length > 0) {
        const text = finish()
        if (text) return text
      }
      continue
    }
    paragraph.push(trimmed)
  }

  return paragraph.length > 0 ? finish() : undefined
}

/** Parse a wiki page from its raw content. */
export function parseWikiPage(content: string): ParsedWikiPage {
  const frontmatter = parseFrontmatter(content)
  const body = wikiBody(content)
  const links = parseWikiLinks(body)
  const h1 = /^#\s+(.+)$/m.exec(body)
  const wordCount = body.split(/\s+/).filter((word) => word.length > 0).length
  const normalized = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n")

  return {
    frontmatter,
    headingTitle: h1?.[1]?.trim(),
    links,
    mdPageLinks: parseMarkdownPageLinks(body),
    wordCount,
    sections: parseWikiSections(content),
    summary: pageSummary(content),
    replacementChars: (normalized.match(/\uFFFD/g) ?? []).length,
  }
}
