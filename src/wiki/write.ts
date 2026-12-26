/**
 * Validated, revision-aware wiki writes.
 *
 * Every record is one self-contained markdown file. 0.4 deliberately stops
 * rewriting shared `index.md` and `log.md`: the catalog is derived from record
 * frontmatter at read time, and history is written as one immutable file per
 * entry under `log/`, so parallel branches merge cleanly.
 */
import { createHash, randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import * as path from "node:path"
import { normalizePageId, pageSummary, type ParsedFrontmatter, parseWikiLinks, parseWikiPage, wikiBody } from "./page-parse.js"
import { analyzePageHealth, formatByteSize, PAGE_H2_WARN_COUNT, PAGE_SIZE_WARN_BYTES } from "./page-health.js"
import { parseSourceRef, suggestSourceRef, type SourceResolver } from "./source-refs.js"
import { buildWikiGraph } from "./graph.js"
import { createLogEntryFile, type WikiLogEntryFile } from "./log.js"
import {
  normalizeRecordKind,
  recordKindOf,
  WIKI_RECORD_KINDS,
  type WikiRecordKind,
} from "./records.js"

export type WikiWriteErrorCode =
  | "invalid-page"
  | "invalid-input"
  | "conflict"
  | "not-found"
  | "exists"
  | "encoding"
  | "dangling-link"
  | "unsafe-ref"
  | "missing-ref"
  | "unsafe-path"

export class WikiWriteError extends Error {
  readonly code: WikiWriteErrorCode

  constructor(code: WikiWriteErrorCode, message: string) {
    super(message)
    this.name = "WikiWriteError"
    this.code = code
  }
}

export interface WikiLogInput {
  op?: string
  details?: string[]
}

export interface WikiWriteInput {
  wikiDir: string
  page: string
  mode?: "upsert" | "create" | "replace" | "append" | "update"
  kind?: string
  title?: string
  summary?: string
  tags?: string[]
  sourceRefs?: string[]
  body?: string
  reviewed?: boolean | string
  expectedRev?: string
  log?: false | WikiLogInput
  dryRun?: boolean
  allowDangling?: boolean
  allowEncodingDamage?: boolean
  /** Append body into an existing `##`/`###` section instead of at page end. */
  appendTo?: string
  /** Existing page ids that should link to this page (added under `## Related`). */
  linkFrom?: string[]
  /** Error instead of warning when a sourceRef is missing or unresolved. */
  strictSourceRefs?: boolean
  /** Page ids known before this write; defaults to no link validation. */
  knownPages?: Set<string>
  resolver?: SourceResolver
  today?: string
}

export interface WikiDeleteInput {
  wikiDir: string
  page: string
  expectedRev?: string
  dryRun?: boolean
  log?: false | WikiLogInput
  today?: string
}

export interface WikiSuggestedLink {
  page: string
  title: string
  why: string[]
}

export interface WikiBacklink {
  page: string
  action: "linked" | "already-linked"
}

export interface WikiWriteResult {
  action: "created" | "updated" | "appended" | "unchanged"
  page: string
  path: string
  rev: string
  previousRev?: string
  bytes: number
  kind: WikiRecordKind
  summary: string
  log: "recorded" | "skipped"
  /** Relative path of the immutable log entry file when one was recorded. */
  logEntry?: string
  warnings: string[]
  /** Bounded warning counts by category for tool logs. */
  warningKinds: Record<string, number>
  /** Existing pages likely related by shared refs/tags, for curator linking. */
  suggestedLinks: WikiSuggestedLink[]
  /** Requested `linkFrom` pages and whether a backlink was added or already existed. */
  backlinks: WikiBacklink[]
  dryRun: boolean
}

export interface WikiDeleteResult {
  action: "deleted" | "would-delete"
  page: string
  path: string
  rev: string
  bytes: number
  kind: WikiRecordKind
  log: "recorded" | "skipped"
  logEntry?: string
  inboundLinks: string[]
  warnings: string[]
  warningKinds: Record<string, number>
  dryRun: boolean
}

export interface WikiFileChange {
  path: string
  content: string
}

const PAGE_ID = /^[a-z0-9][a-z0-9._-]*$/
const DATE = /^\d{4}-\d{2}-\d{2}$/
const RESERVED = new Set(["index", "log", "templates"])

/** Normalize and validate a content page id, rejecting escapes and reserved names. */
export function validatePageId(raw: string): string {
  const trimmed = raw.trim().replace(/\\/g, "/").replace(/^wiki\//i, "").replace(/\.md$/i, "")
  const id = normalizePageId(trimmed)
  if (!id || id.startsWith("/") || id.includes("..") || trimmed.includes("//")) {
    throw new WikiWriteError("invalid-page", `Invalid page id "${raw}".`)
  }
  const parts = id.split("/")
  if (parts.length === 0 || parts.some((part) => !PAGE_ID.test(part))) {
    throw new WikiWriteError("invalid-page", `Invalid page id "${raw}". Use lowercase path segments such as concepts/name.`)
  }
  if (RESERVED.has(parts[0]!) || RESERVED.has(parts[parts.length - 1]!)) {
    throw new WikiWriteError("invalid-page", `Page id "${id}" is reserved for the catalog/timeline.`)
  }
  return id
}

/** Resolve a page id to an absolute wiki path and reject directory escapes. */
export function pagePath(wikiDir: string, id: string): string {
  const root = path.resolve(wikiDir)
  const target = path.resolve(root, `${id}.md`)
  const relative = path.relative(root, target)
  if (relative.startsWith("..") || path.isAbsolute(relative)) {
    throw new WikiWriteError("unsafe-path", `Page id "${id}" escapes the wiki directory.`)
  }
  return target
}

function ensureInside(wikiDir: string, target: string): void {
  const root = existsSync(wikiDir) ? realpathSync(wikiDir) : path.resolve(wikiDir)
  let ancestor = path.dirname(target)
  while (!existsSync(ancestor) && path.dirname(ancestor) !== ancestor) ancestor = path.dirname(ancestor)

  const contained = (candidate: string, label: string): void => {
    const relative = path.relative(root, candidate)
    if (relative.startsWith("..") || path.isAbsolute(relative)) {
      throw new WikiWriteError("unsafe-path", `Refusing to write ${label} outside ${wikiDir}.`)
    }
  }

  // Check the nearest existing ancestor before creating directories, so a
  // symlinked parent cannot redirect the write outside the wiki.
  contained(realpathSync(ancestor), "through a symlink")
  mkdirSync(path.dirname(target), { recursive: true })
  contained(realpathSync(path.dirname(target)), "through a symlink")
}

function yamlValue(value: string): string {
  if (/^[A-Za-z0-9_./-]+$/.test(value)) return value
  return JSON.stringify(value)
}

function yamlList(values: string[]): string {
  return `[${values.map(yamlValue).join(", ")}]`
}

function renderFrontmatter(
  title: string,
  kind: WikiRecordKind,
  summary: string,
  tags: string[],
  sourceRefs: string[],
  lastReviewed: string,
): string {
  return [
    "---",
    `title: ${yamlValue(title)}`,
    `kind: ${kind}`,
    `summary: ${yamlValue(summary)}`,
    `tags: ${yamlList(tags)}`,
    `sourceRefs: ${yamlList(sourceRefs)}`,
    `lastReviewed: ${lastReviewed}`,
    "---",
    "",
  ].join("\n")
}

function ensureH1(body: string, title: string): string {
  return /^#\s+/m.test(body) ? body : `# ${title}\n\n${body}`
}

function cleanSummary(value: string): string {
  return value.replace(/\s+/g, " ").trim().slice(0, 240)
}

/** Build the complete record markdown, including the protocol frontmatter. */
export function renderWikiPage(input: {
  title: string
  kind: WikiRecordKind
  summary: string
  tags: string[]
  sourceRefs: string[]
  lastReviewed: string
  body: string
}): string {
  const body = `${ensureH1(input.body.replace(/\r\n/g, "\n").trim(), input.title)}\n`
  return `${renderFrontmatter(
    input.title,
    input.kind,
    input.summary,
    input.tags,
    input.sourceRefs,
    input.lastReviewed,
  )}${body}`
}

/** SHA-1 revision of full page content; enough for conflict detection. */
export function pageRevision(content: string): string {
  return createHash("sha1").update(content).digest("hex").slice(0, 12)
}

/**
 * Warning categories kept in result.warningKinds. Every warning added by
 * writeWikiPage/deleteWikiPage (or the ingest tool's orphan check) increments
 * exactly one category, so the kind counts sum to result.warnings.length.
 */
export type WikiWarningKind =
  | "missingRefs"
  | "unresolvedRoots"
  | "danglingLinks"
  | "duplicateAppend"
  | "danglingInbound"
  | "logWriteFailed"
  | "orphan"
  | "oversizedPage"
  | "tooManyHeadings"

function rootHint(resolver: SourceResolver, root: string): string {
  const alternatives = resolver.suggestRoot(root)
  const match =
    alternatives.find((item) => item.name.toLowerCase() === root.toLowerCase()) ?? alternatives[0]
  if (!match) return ""
  return ` Sibling checkout "${match.relative}" exists; configure sourceRoots.${root} = "../${match.relative.split("/").pop()}" in wiki-manager.json.`
}

/** Validate refs, collecting warnings and category counts; strict mode throws. */
export function validateSourceRefs(
  refs: string[],
  resolver: SourceResolver | undefined,
  warnings: string[],
  options: { strict?: boolean; kinds?: Record<string, number>; checkRenames?: boolean } = {},
): void {
  const count = (kind: WikiWarningKind) => {
    if (options.kinds) options.kinds[kind] = (options.kinds[kind] ?? 0) + 1
  }
  for (const raw of refs) {
    const parsed = parseSourceRef(raw)
    if (parsed.kind === "absolute") {
      throw new WikiWriteError("unsafe-ref", `sourceRef "${raw}" is absolute; use a portable root:path ref.`)
    }
    if (!resolver) continue
    const resolved = resolver.resolve(raw)
    if (!resolved.portable) {
      throw new WikiWriteError("unsafe-ref", `sourceRef "${raw}" escapes its root.`)
    }
    if (resolved.kind === "logical" && !resolved.absPath) {
      const root = resolved.root ?? ""
      const message = `sourceRef "${raw}" uses a root that is not available on this machine.${rootHint(resolver, root)}`
      if (options.strict) {
        throw new WikiWriteError("missing-ref", `Strict sourceRefs: ${message}`)
      }
      warnings.push(message)
      count("unresolvedRoots")
      continue
    }
    if (resolved.absPath && !existsSync(resolved.absPath)) {
      const suggestion = suggestSourceRef(raw, resolver)
      const message =
        `sourceRef "${raw}" does not exist yet.${suggestion ? ` Did you mean "${suggestion}"?` : ""}`
      if (options.strict) {
        throw new WikiWriteError("missing-ref", `Strict sourceRefs: ${message}`)
      }
      warnings.push(message)
      count("missingRefs")
    }
  }
}

function validateLinks(
  body: string,
  page: string,
  knownPages: Set<string> | undefined,
  allowDangling: boolean | undefined,
  warnings: string[],
  kinds?: Record<string, number>,
): void {
  if (!knownPages) return
  const known = new Set(knownPages)
  known.add(page)
  const dangling: string[] = []
  for (const link of parseWikiLinks(body)) {
    const target = normalizePageId(link.target)
    if (!target || target.startsWith("#") || /^https?:/i.test(target)) continue
    if (!known.has(target)) dangling.push(target)
  }
  if (dangling.length === 0) return
  const list = [...new Set(dangling)]
  if (!allowDangling) {
    throw new WikiWriteError(
      "dangling-link",
      `Body links to missing page(s): ${list.slice(0, 8).join(", ")}. Create them first or set allowDangling.`,
    )
  }
  warnings.push(`Dangling wiki link(s): ${list.slice(0, 8).join(", ")}.`)
  if (kinds) kinds.danglingLinks = (kinds.danglingLinks ?? 0) + 1
}

function todayDefault(): string {
  return new Date().toISOString().slice(0, 10)
}

/** Bounded error detail for a failed best-effort log entry write. */
function logWriteReason(error: unknown): string {
  const detail = (error instanceof Error ? error.message : String(error))
    .replace(/\s+/g, " ")
    .trim()
  return detail.length > 160 ? `${detail.slice(0, 157)}...` : detail
}

function logWriteWarning(id: string, verb: string, error: unknown): string {
  const reason = logWriteReason(error)
  return `Log entry for ${verb} "${id}" could not be written${reason ? `: ${reason}` : "."}`
}

function readExisting(wikiDir: string, id: string): { path: string; content: string; parsed: ReturnType<typeof parseWikiPage>; rev: string } | undefined {
  const target = pagePath(wikiDir, id)
  if (!existsSync(target)) return undefined
  const content = readFileSync(target, "utf-8")
  return { path: target, content, parsed: parseWikiPage(content), rev: pageRevision(content) }
}

/** Write a set of file changes as one rollback-capable batch. */
export function writeWikiChanges(wikiDir: string, changes: WikiFileChange[]): string[] {
  const changed: WikiFileChange[] = []
  for (const change of changes) {
    ensureInside(wikiDir, change.path)
    const previous = existsSync(change.path) ? readFileSync(change.path, "utf-8") : undefined
    if (previous === change.content) continue
    changed.push({ ...change, previous } as WikiFileChange & { previous?: string })
  }
  if (changed.length === 0) return []

  const temps: { target: string; temp: string; previous?: string }[] = []
  const written: { target: string; previous?: string }[] = []

  try {
    for (const change of changed) {
      const temp = path.join(
        path.dirname(change.path),
        `.${path.basename(change.path)}.tmp-${process.pid}-${randomUUID().slice(0, 8)}`,
      )
      writeFileSync(temp, change.content, "utf-8")
      temps.push({
        target: change.path,
        temp,
        previous: (change as WikiFileChange & { previous?: string }).previous,
      })
    }

    for (const item of temps) {
      try {
        renameSync(item.temp, item.target)
      } catch {
        writeFileSync(item.target, readFileSync(item.temp, "utf-8"), "utf-8")
        unlinkSync(item.temp)
      }
      written.push({ target: item.target, previous: item.previous })
    }
  } catch (error) {
    for (const item of written.reverse()) {
      try {
        if (item.previous === undefined) unlinkSync(item.target)
        else writeFileSync(item.target, item.previous, "utf-8")
      } catch {
        // Best effort: the original error is more useful.
      }
    }
    for (const item of temps) {
      try {
        if (existsSync(item.temp)) unlinkSync(item.temp)
      } catch {
        // Ignore cleanup failure.
      }
    }
    throw error
  }

  return changed.map((change) => change.path)
}

/** Validate and write one wiki page plus its catalog and timeline entries. */
/** Heading lines with fence tracking; excludes fenced code blocks. */
function sectionsOf(body: string): { level: number; title: string; line: number }[] {
  const lines = body.replace(/\r\n?/g, "\n").split("\n")
  const sections: { level: number; title: string; line: number }[] = []
  let fence: string | undefined
  for (let line = 0; line < lines.length; line++) {
    const raw = lines[line] ?? ""
    const fenceMatch = /^\s*(```|~~~)/.exec(raw)
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "```"
      if (!fence) fence = marker
      else if (raw.trim().startsWith(fence)) fence = undefined
      continue
    }
    if (fence) continue
    const heading = /^(#{1,6})\s+(.+?)\s*#*\s*$/.exec(raw)
    if (!heading) continue
    sections.push({ level: (heading[1] ?? "#").length, title: (heading[2] ?? "").trim(), line })
  }
  return sections
}

function normalizeHeading(value: string): string {
  return value.trim().replace(/^#+\s*/, "").replace(/\s+/g, " ").toLowerCase()
}

/**
 * Insert `addition` at the end of the named existing section, before the next
 * heading of the same or higher level. Throws when the section is missing or
 * ambiguous so an append never silently lands under the wrong heading.
 */
export function appendToSection(body: string, title: string, addition: string, pageId = "page"): string {
  const wanted = normalizeHeading(title)
  const allSections = sectionsOf(body)
  const sections = allSections.filter((section) => normalizeHeading(section.title) === wanted)
  if (sections.length === 0) {
    const available = allSections.slice(0, 12).map((section) => `${"#".repeat(section.level)} ${section.title}`)
    const hint =
      available.length > 0
        ? ` Available sections: ${available.join(", ")}${allSections.length > 12 ? ", ..." : ""}.`
        : " The page has no markdown headings."
    throw new WikiWriteError("invalid-input", `Section "${title}" does not exist in "${pageId}".${hint}`)
  }
  if (sections.length > 1) {
    throw new WikiWriteError("invalid-input", `Section "${title}" appears ${sections.length} times in "${pageId}"; use a unique heading.`)
  }
  const target = sections[0]!
  const lines = body.replace(/\r\n?/g, "\n").split("\n")
  let end = lines.length
  let fence: string | undefined
  for (let line = target.line + 1; line < lines.length; line++) {
    const raw = lines[line] ?? ""
    const fenceMatch = /^\s*(```|~~~)/.exec(raw)
    if (fenceMatch) {
      if (!fence) fence = fenceMatch[1]
      else if (fenceMatch[1] && raw.trim().startsWith(fence)) fence = undefined
      continue
    }
    if (fence) continue
    const heading = /^(#{1,6})\s+/.exec(raw)
    if (heading && heading[1]!.length <= target.level) {
      end = line
      break
    }
  }
  let insertAt = end
  while (insertAt > target.line + 1 && (lines[insertAt - 1] ?? "").trim() === "") insertAt--
  const additionLines = addition.replace(/\r\n?/g, "\n").trim().split("\n")
  const before = lines.slice(0, insertAt)
  const after = lines.slice(end)
  const merged = [...before, "", ...additionLines, ...(after.length > 0 ? ["", ...after] : [""])]
  return merged.join("\n").replace(/\n{3,}/g, "\n\n").trimEnd() + "\n"
}

const MAX_LINK_FROM = 5

function normalizeLinkFrom(raw: string[] | undefined, selfId: string): string[] {
  if (!raw || raw.length === 0) return []
  const ids: string[] = []
  for (const candidate of raw) {
    const id = validatePageId(candidate)
    if (id === selfId) {
      throw new WikiWriteError("invalid-input", `linkFrom cannot include the page being written ("${selfId}").`)
    }
    if (!ids.includes(id)) ids.push(id)
  }
  if (ids.length > MAX_LINK_FROM) {
    throw new WikiWriteError("invalid-input", `linkFrom accepts at most ${MAX_LINK_FROM} pages.`)
  }
  return ids
}

/** Split a page into its frontmatter prefix and body, preserving the prefix text. */
function splitRawPage(content: string): { prefix: string; body: string } {
  const text = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  const lines = text.split("\n")
  if (lines[0]?.trim() !== "---") return { prefix: "", body: text }
  for (let index = 1; index < lines.length; index++) {
    const marker = lines[index]!.trim()
    if (marker === "---" || marker === "...") {
      return {
        prefix: `${lines.slice(0, index + 1).join("\n")}\n`,
        body: lines.slice(index + 1).join("\n"),
      }
    }
  }
  return { prefix: "", body: text }
}

/** Append one bullet at the end of a unique section (`## Related`), keeping lists tight. */
function appendBulletToSection(body: string, title: string, bullet: string): string {
  const wanted = normalizeHeading(title)
  const target = sectionsOf(body).find((section) => normalizeHeading(section.title) === wanted)
  if (!target) return `${body.trimEnd()}\n\n## ${title}\n\n${bullet}\n`
  const lines = body.replace(/\r\n?/g, "\n").split("\n")
  let end = lines.length
  let fence: string | undefined
  for (let line = target.line + 1; line < lines.length; line++) {
    const raw = lines[line] ?? ""
    const fenceMatch = /^\s*(```|~~~)/.exec(raw)
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "```"
      if (!fence) fence = marker
      else if (raw.trim().startsWith(fence)) fence = undefined
      continue
    }
    if (fence) continue
    const heading = /^(#{1,6})\s+/.exec(raw)
    if (heading && heading[1]!.length <= target.level) {
      end = line
      break
    }
  }
  let last = end - 1
  while (last > target.line && (lines[last] ?? "").trim() === "") last--
  const lastIsList = last > target.line && /^\s*([-*+]|\d+\.)\s+/.test(lines[last] ?? "")
  const insert = lastIsList ? [bullet] : ["", bullet]
  lines.splice(last + 1, 0, ...insert)
  return `${lines.join("\n").replace(/\n+$/, "")}\n`
}

/** Add a backlink under `## Related` unless the page already links to the target. */
function addBacklink(content: string, targetId: string, sourceId: string): { content: string; changed: boolean } {
  const normalized = content.replace(/^\uFEFF/, "").replace(/\r\n/g, "\n").replace(/\r/g, "\n")
  if (parseWikiLinks(wikiBody(normalized)).some((link) => normalizePageId(link.target) === targetId)) {
    return { content, changed: false }
  }
  const { prefix, body } = splitRawPage(normalized)
  const bullet = `- [[${targetId}]]`
  const related = sectionsOf(body).filter(
    (section) => section.level === 2 && normalizeHeading(section.title) === "related",
  )
  let nextBody: string
  if (related.length === 1) {
    nextBody = appendBulletToSection(body, "Related", bullet)
  } else if (related.length === 0) {
    nextBody = `${body.trimEnd()}\n\n## Related\n\n${bullet}\n`
  } else {
    nextBody = `${body.trimEnd()}\n\n${bullet}\n`
  }
  return { content: `${prefix}${nextBody}`, changed: true }
}

/** Normalize a body block for duplicate-append detection. */
function normalizeBlock(text: string): string {
  return text.replace(/\r\n?/g, "\n").replace(/[ \t]+$/gm, "").trim()
}

/** True when the block occurs as whole lines already in the page body. */
function containsBlock(body: string, block: string): boolean {
  const lines = body
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter((line) => line.length > 0)
  const want = block.split(/\r?\n/).map((line) => line.trim()).filter((line) => line.length > 0)
  if (want.length === 0) return false
  for (let start = 0; start + want.length <= lines.length; start++) {
    let matched = true
    for (let index = 0; index < want.length; index++) {
      if (lines[start + index] !== want[index]) {
        matched = false
        break
      }
    }
    if (matched) return true
  }
  return false
}

/** Existing pages related to this page by shared refs, tags, or title terms. */
function findSuggestedLinks(
  wikiDir: string,
  selfId: string,
  title: string,
  tags: readonly string[],
  sourceRefs: readonly string[],
  limit = 5,
): WikiSuggestedLink[] {
  const root = path.resolve(wikiDir)
  const pages: { id: string; title: string; tags: string[]; refs: string[] }[] = []
  const visit = (dir: string) => {
    let entries: { name: string; isDirectory(): boolean; isFile(): boolean }[]
    try {
      entries = readdirSync(dir, { withFileTypes: true }) as unknown as {
        name: string
        isDirectory(): boolean
        isFile(): boolean
      }[]
    } catch {
      return
    }
    for (const entry of entries) {
      const name = entry.name
      if (name.startsWith(".") || name === "node_modules" || name === "log") continue
      const full = path.join(dir, name)
      if (entry.isDirectory()) {
        visit(full)
        continue
      }
      if (!name.endsWith(".md") || pages.length >= 500) continue
      const relative = path.relative(root, full).replace(/\\/g, "/")
      if (relative === "index.md" || relative === "log.md" || !relative.includes("/")) continue
      const raw = readFileSync(full, "utf-8")
      if (!raw.startsWith("---")) continue
      const parsed = parseWikiPage(raw)
      const fm = parsed.frontmatter
      if (!fm.title) continue
      pages.push({
        id: relative.replace(/\.md$/, ""),
        title: fm.title,
        tags: fm.tags,
        refs: fm.sourceRefs,
      })
    }
  }
  visit(root)
  const selfTags = new Set(tags.map((tag) => tag.toLowerCase()))
  const selfRefs = new Set(sourceRefs.map((ref) => ref.toLowerCase()))
  const titleTerms = new Set(
    title.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length >= 4),
  )
  const scored: { page: WikiSuggestedLink; score: number }[] = []
  for (const page of pages) {
    if (page.id === selfId) continue
    const why: string[] = []
    let score = 0
    const sharedRefs = page.refs.filter((ref) => selfRefs.has(ref.toLowerCase()))
    if (sharedRefs.length > 0) {
      score += sharedRefs.length * 5
      why.push(`shares sourceRef ${sharedRefs[0]}`)
    }
    const sharedTags = page.tags.filter((tag) => selfTags.has(tag.toLowerCase()))
    if (sharedTags.length > 0) {
      score += sharedTags.length * 3
      why.push(`shares tag ${sharedTags.slice(0, 2).join(", ")}`)
    }
    const pageTerms = new Set(
      `${page.title} ${page.id}`.toLowerCase().split(/[^a-z0-9]+/).filter((term) => term.length >= 4),
    )
    const overlap = [...titleTerms].filter((term) => pageTerms.has(term))
    if (overlap.length > 0) {
      score += overlap.length * 2
      why.push(`title matches ${overlap.slice(0, 2).join(", ")}`)
    }
    if (score > 0) scored.push({ page: { page: page.id, title: page.title, why }, score })
  }
  return scored
    .sort((left, right) => right.score - left.score || left.page.page.localeCompare(right.page.page))
    .slice(0, limit)
    .map((entry) => entry.page)
}

function resolveKindInput(value: string | undefined, fallback: WikiRecordKind): WikiRecordKind {
  if (value === undefined) return fallback
  const normalized = normalizeRecordKind(value)
  if (!normalized) {
    throw new WikiWriteError(
      "invalid-input",
      `Invalid kind "${value}". Use one of: ${WIKI_RECORD_KINDS.join(", ")}.`,
    )
  }
  return normalized
}

export function writeWikiPage(input: WikiWriteInput): WikiWriteResult {
  const id = validatePageId(input.page)
  const linkFrom = normalizeLinkFrom(input.linkFrom, id)
  const mode = input.mode ?? "upsert"
  const today = input.today && DATE.test(input.today) ? input.today : todayDefault()
  const warnings: string[] = []
  const warningKinds: Record<string, number> = {}
  const existing = readExisting(input.wikiDir, id)

  if (mode === "create" && existing) {
    throw new WikiWriteError("exists", `Page "${id}" already exists.`)
  }
  if ((mode === "replace" || mode === "append" || mode === "update") && !existing) {
    throw new WikiWriteError("not-found", `Page "${id}" does not exist.`)
  }
  if (input.expectedRev && existing && input.expectedRev !== existing.rev) {
    throw new WikiWriteError(
      "conflict",
      `Revision conflict for "${id}": expected ${input.expectedRev}, current ${existing.rev}. Re-read the page and retry.`,
    )
  }

  const existingFrontmatter: ParsedFrontmatter | undefined = existing?.parsed.frontmatter
  const title = (input.title ?? existingFrontmatter?.title)?.trim()
  if (!title) throw new WikiWriteError("invalid-input", "A title is required when creating a page.")

  const kind = resolveKindInput(input.kind, recordKindOf(existingFrontmatter?.kind))
  const tags = input.tags ?? existingFrontmatter?.tags ?? []
  const sourceRefs = input.sourceRefs ?? existingFrontmatter?.sourceRefs ?? []
  validateSourceRefs(sourceRefs, input.resolver, warnings, {
    strict: input.strictSourceRefs === true,
    kinds: warningKinds,
  })

  let body: string
  let duplicateAppend = false
  if (mode === "append") {
    if (typeof input.body !== "string") throw new WikiWriteError("invalid-input", "body is required for append mode.")
    const existingBody = wikiBody(existing!.content)
    const normalizedAddition = normalizeBlock(input.body)
    if (normalizedAddition.length === 0) {
      throw new WikiWriteError("invalid-input", "body is required for append mode.")
    }
    if (containsBlock(existingBody, normalizedAddition)) {
      duplicateAppend = true
      body = existingBody
    } else if (input.appendTo) {
      body = appendToSection(existingBody, input.appendTo, input.body, id)
    } else {
      body = `${existingBody.trimEnd()}\n\n${input.body.trim()}\n`
    }
  } else {
    const supplied = input.body ?? (existing ? wikiBody(existing.content) : undefined)
    const mustHaveBody = mode === "create" || !existing
    if (
      typeof supplied !== "string" ||
      (supplied.trim().length === 0 && (mustHaveBody || input.body !== undefined))
    ) {
      throw new WikiWriteError(
        "invalid-input",
        mode === "create"
          ? "body is required when creating a page."
          : "body is required when replacing a page.",
      )
    }
    body = supplied
  }

  if (/^\s*---/.test(body)) {
    throw new WikiWriteError("invalid-input", "Do not supply frontmatter in body; the tool writes it from the fields.")
  }
  if (/\uFFFD/.test(body) && !input.allowEncodingDamage) {
    throw new WikiWriteError("encoding", "Body contains U+FFFD replacement characters; fix the text before writing.")
  }
  if (/\uFFFD/.test(title)) {
    throw new WikiWriteError("encoding", "Title contains U+FFFD replacement characters.")
  }

  validateLinks(body, id, input.knownPages, input.allowDangling, warnings, warningKinds)

  const reviewed = typeof input.reviewed === "string"
    ? (DATE.test(input.reviewed) ? input.reviewed : today)
    : input.reviewed === true
      ? today
      : existingFrontmatter?.lastReviewedRaw ?? today

  if (mode === "append" && duplicateAppend) {
    warnings.push(`Append block already exists in "${id}"; page left unchanged.`)
    warningKinds.duplicateAppend = (warningKinds.duplicateAppend ?? 0) + 1
  }

  // Summary lives in frontmatter so the catalog is derived from records and is
  // never a shared mutable index.md. Omitted on a metadata-only update keeps
  // the old summary; omitted with new body content derives it from the body.
  const preserveExistingSummary =
    existingFrontmatter?.summary !== undefined &&
    (mode === "append" || ((mode === "upsert" || mode === "update" || mode === "replace") && input.body === undefined))
  const candidateSummary =
    input.summary ??
    (preserveExistingSummary ? existingFrontmatter?.summary : undefined) ??
    pageSummary(body) ??
    existingFrontmatter?.summary ??
    title
  const summary = cleanSummary(candidateSummary)
  if (summary.length === 0) throw new WikiWriteError("invalid-input", "A page summary is required.")
  if (/\uFFFD/.test(summary) && !input.allowEncodingDamage) {
    throw new WikiWriteError("encoding", "Summary contains U+FFFD replacement characters; fix the text before writing.")
  }

  const rendered = mode === "append" && duplicateAppend
    ? existing!.content
    : renderWikiPage({ title, kind, summary, tags, sourceRefs, lastReviewed: reviewed, body })
  const rev = pageRevision(rendered)
  const finalKind = mode === "append" && duplicateAppend
    ? recordKindOf(existingFrontmatter?.kind)
    : kind
  const finalSummary = mode === "append" && duplicateAppend
    ? existingFrontmatter?.summary ?? pageSummary(rendered) ?? title
    : summary

  const action: WikiWriteResult["action"] = mode === "append"
    ? duplicateAppend ? "unchanged" : "appended"
    : existing
      ? existing.content === rendered ? "unchanged" : "updated"
      : "created"

  // Page-shape health: growing pages by dated appends turn references into
  // timelines. Warn (not block) when a write creates or grows an oversized page.
  if (action !== "unchanged") {
    const health = analyzePageHealth(rendered)
    if (health.oversized) {
      warnings.push(
        `Page "${id}" is over ${PAGE_SIZE_WARN_BYTES.toLocaleString("en-US")} bytes (${formatByteSize(health.bytes)}); split current state into focused pages and record history with the log.`,
      )
      warningKinds.oversizedPage = (warningKinds.oversizedPage ?? 0) + 1
    }
    if (health.headingHeavy) {
      warnings.push(
        `Page "${id}" has ${health.headings} level-2 headings (limit ${PAGE_H2_WARN_COUNT}); keep the current-state page focused instead of one heading per change.`,
      )
      warningKinds.tooManyHeadings = (warningKinds.tooManyHeadings ?? 0) + 1
    }
  }

  const suggestedLinks = findSuggestedLinks(input.wikiDir, id, title, tags, sourceRefs)
  const backlinks: WikiBacklink[] = []
  const backlinkChanges: WikiFileChange[] = []
  if (!(mode === "append" && duplicateAppend)) {
    for (const sourceId of linkFrom) {
      const source = readExisting(input.wikiDir, sourceId)
      if (!source) {
        throw new WikiWriteError("not-found", `linkFrom page "${sourceId}" does not exist.`)
      }
      const linked = addBacklink(source.content, id, sourceId)
      backlinks.push({ page: sourceId, action: linked.changed ? "linked" : "already-linked" })
      if (linked.changed) backlinkChanges.push({ path: source.path, content: linked.content })
    }
  }

  // An unchanged target record can still change linked records through
  // `linkFrom`; that mutation needs a log entry just like a page write.
  const backlinksChanged = backlinkChanges.length > 0
  const logInput = input.log === false ? undefined : input.log ?? {}
  const logFile: WikiLogEntryFile | undefined =
    input.log !== false && !(mode === "append" && duplicateAppend) && (action !== "unchanged" || backlinksChanged)
      ? createLogEntryFile(input.wikiDir, {
          date: today,
          op: logInput?.op ?? (existing ? "update" : "ingest"),
          title,
          details: logInput?.details ?? [],
        })
      : undefined

  const result: WikiWriteResult = {
    action,
    page: id,
    path: pagePath(input.wikiDir, id),
    rev,
    previousRev: existing?.rev,
    bytes: Buffer.byteLength(rendered, "utf-8"),
    kind: finalKind,
    summary: finalSummary,
    log: logFile ? "recorded" : "skipped",
    ...(logFile ? { logEntry: logFile.relativePath } : {}),
    warnings,
    warningKinds,
    suggestedLinks,
    backlinks,
    dryRun: input.dryRun === true,
  }

  if (input.dryRun) return result

  // A duplicate append leaves every file as-is.
  if (mode === "append" && duplicateAppend) return result

  const changes: WikiFileChange[] = [
    { path: pagePath(input.wikiDir, id), content: rendered },
    ...backlinkChanges,
  ]
  writeWikiChanges(input.wikiDir, changes)

  // The log entry is best-effort: an unwritable log/ directory must not lose
  // the record and its backlinks (the 0.4.0 Magento EACCES regression made
  // wiki_ingest fail until the caller disabled logging with log:false).
  if (logFile) {
    try {
      writeWikiChanges(input.wikiDir, [{ path: logFile.path, content: logFile.content }])
    } catch (error) {
      result.log = "skipped"
      delete result.logEntry
      warnings.push(logWriteWarning(id, "writing", error))
      warningKinds.logWriteFailed = (warningKinds.logWriteFailed ?? 0) + 1
    }
  }

  return result
}

/** Delete one record by id. Links from other pages are reported, never rewritten. */
export function deleteWikiPage(input: WikiDeleteInput): WikiDeleteResult {
  const id = validatePageId(input.page)
  const today = input.today && DATE.test(input.today) ? input.today : todayDefault()
  const existing = readExisting(input.wikiDir, id)
  if (!existing) throw new WikiWriteError("not-found", `Page "${id}" does not exist.`)
  if (input.expectedRev && input.expectedRev !== existing.rev) {
    throw new WikiWriteError(
      "conflict",
      `Revision conflict for "${id}": expected ${input.expectedRev}, current ${existing.rev}. Re-read the page and retry.`,
    )
  }

  const warnings: string[] = []
  const warningKinds: Record<string, number> = {}
  let inboundLinks: string[] = []
  try {
    const graph = buildWikiGraph(input.wikiDir)
    inboundLinks = (graph.pages.get(id)?.inbound ?? []).slice().sort()
  } catch {
    inboundLinks = []
  }
  if (inboundLinks.length > 0) {
    warnings.push(
      `Page "${id}" is linked from ${inboundLinks.length} page(s): ${inboundLinks.slice(0, 8).join(", ")}. Deleting it leaves dangling links.`,
    )
    warningKinds.danglingInbound = (warningKinds.danglingInbound ?? 0) + 1
  }

  const title = existing.parsed.frontmatter.title ?? existing.parsed.headingTitle ?? id
  const kind = recordKindOf(existing.parsed.frontmatter.kind)
  const logEnabled = input.log !== false
  const logInput = input.log === false ? undefined : input.log ?? {}
  const logFile: WikiLogEntryFile | undefined = logEnabled
    ? createLogEntryFile(input.wikiDir, {
        date: today,
        op: logInput?.op ?? "delete",
        title,
        details: logInput?.details ?? [],
      })
    : undefined

  const dryRun = input.dryRun === true
  const result: WikiDeleteResult = {
    action: dryRun ? "would-delete" : "deleted",
    page: id,
    path: existing.path,
    rev: existing.rev,
    bytes: Buffer.byteLength(existing.content, "utf-8"),
    kind,
    log: logFile ? "recorded" : "skipped",
    ...(logFile ? { logEntry: logFile.relativePath } : {}),
    inboundLinks,
    warnings,
    warningKinds,
    dryRun,
  }
  if (dryRun) return result

  ensureInside(input.wikiDir, existing.path)
  unlinkSync(existing.path)
  if (logFile) {
    try {
      writeWikiChanges(input.wikiDir, [{ path: logFile.path, content: logFile.content }])
    } catch (error) {
      result.log = "skipped"
      delete result.logEntry
      warnings.push(logWriteWarning(id, "deleting", error))
      warningKinds.logWriteFailed = (warningKinds.logWriteFailed ?? 0) + 1
    }
  }
  return result
}
