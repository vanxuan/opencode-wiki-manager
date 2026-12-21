/**
 * Validated, revision-aware wiki writes.
 *
 * The markdown page, catalog index, and timeline are three files that must stay
 * consistent. `writeWikiPage` builds all changes first, then writes them as one
 * ordered batch so a validation or conflict error leaves the wiki untouched.
 */
import { createHash, randomUUID } from "node:crypto"
import {
  existsSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  renameSync,
  unlinkSync,
  writeFileSync,
} from "node:fs"
import * as path from "node:path"
import {
  normalizePageId,
  pageSummary,
  type ParsedFrontmatter,
  parseWikiLinks,
  parseWikiPage,
  wikiBody,
} from "./page-parse.js"
import { parseSourceRef, type SourceResolver } from "./source-refs.js"

export type WikiWriteErrorCode =
  | "invalid-page"
  | "invalid-input"
  | "conflict"
  | "not-found"
  | "exists"
  | "encoding"
  | "dangling-link"
  | "unsafe-ref"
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
  mode?: "upsert" | "create" | "replace" | "append"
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
  /** Page ids known before this write; defaults to no link validation. */
  knownPages?: Set<string>
  resolver?: SourceResolver
  today?: string
}

export interface WikiWriteResult {
  action: "created" | "updated" | "appended" | "unchanged"
  page: string
  path: string
  rev: string
  previousRev?: string
  bytes: number
  index: "inserted" | "updated" | "unchanged"
  log: "appended" | "skipped"
  warnings: string[]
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
  tags: string[],
  sourceRefs: string[],
  lastReviewed: string,
): string {
  return [
    "---",
    `title: ${yamlValue(title)}`,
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

/** Build the complete page markdown, including the four-key frontmatter. */
export function renderWikiPage(input: {
  title: string
  tags: string[]
  sourceRefs: string[]
  lastReviewed: string
  body: string
}): string {
  const body = `${ensureH1(input.body.replace(/\r\n/g, "\n").trim(), input.title)}\n`
  return `${renderFrontmatter(input.title, input.tags, input.sourceRefs, input.lastReviewed)}${body}`
}

/** SHA-1 revision of full page content; enough for conflict detection. */
export function pageRevision(content: string): string {
  return createHash("sha1").update(content).digest("hex").slice(0, 12)
}

function indexHeading(id: string): string {
  const top = id.split("/")[0] === id ? "Pages" : id.split("/")[0]!
  return top.charAt(0).toUpperCase() + top.slice(1)
}

/**
 * Insert or update one catalog line. Pure so the write path can be tested
 * without touching the filesystem.
 */
export function updateIndexContent(
  content: string,
  entry: { page: string; summary: string },
): { content: string; action: "inserted" | "updated" | "unchanged"; collapsed: number } {
  const lines = content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")
  const prefix = content.includes("[[wiki/") ? "wiki/" : ""
  const link = `[[${prefix}${entry.page}]]`
  const next = `- ${link} - ${cleanSummary(entry.summary)}`
  const wikilinkMatcher = /^\s*[-*]\s+\[\[([^\]|#]+)(?:#[^\]|]*)?(?:\|([^\]]+))?\]\](?:\s+[-–—:]\s*(.*))?\s*$/
  const markdownMatcher = /^\s*[-*]\s+\[[^\]]*\]\((?!https?:|mailto:|#)([^)\s#]+?\.(?:md|markdown))(?:#[^)\s]*)?(?:\s+["'][^"']*["'])?\)(?:\s+[-–—:]\s*(.*))?\s*$/
  const lineMatchesPage = (line: string): boolean => {
    const wiki = wikilinkMatcher.exec(line)
    if (wiki && normalizePageId(wiki[1]!) === entry.page) return true
    const markdown = markdownMatcher.exec(line)
    return markdown !== null && normalizePageId(markdown[1]!) === entry.page
  }

  // Older indexes use standard `[Title](page.md)` entries whose summaries wrap
  // over indented continuation lines. Match the whole block so a rewrite does
  // not leave stale continuation text behind or insert a duplicate line.
  const blocks: { start: number; end: number }[] = []
  for (let index = 0; index < lines.length; index += 1) {
    if (!lineMatchesPage(lines[index]!)) continue
    let end = index + 1
    while (end < lines.length && /^\s+\S/.test(lines[end]!)) end += 1
    blocks.push({ start: index, end })
    index = end - 1
  }
  if (blocks.length > 0) {
    // Git merges can leave the same catalog line twice. Update the first and
    // drop the later copies so a write self-heals the duplicate instead of
    // leaving a stale twin behind.
    const first = blocks[0]!
    const collapsed = blocks.length - 1
    if (collapsed === 0 && first.end === first.start + 1 && lines[first.start] === next) {
      return { content, action: "unchanged", collapsed: 0 }
    }
    const result: string[] = []
    let cursor = 0
    for (const [index, block] of blocks.entries()) {
      result.push(...lines.slice(cursor, block.start))
      if (index === 0) result.push(next)
      cursor = block.end
    }
    result.push(...lines.slice(cursor))
    return {
      content: `${result.join("\n").replace(/\n+$/, "")}\n`,
      action: "updated",
      collapsed,
    }
  }

  const heading = `## ${indexHeading(entry.page)}`
  let headingAt = lines.findIndex((line) => line.trim() === heading)
  if (headingAt < 0) {
    const trimmed = lines.join("\n").trimEnd()
    const block = `\n\n${heading}\n\n${next}`
    return { content: `${trimmed}${block}\n`, action: "inserted", collapsed: 0 }
  }

  let nextHeading = headingAt + 1
  while (nextHeading < lines.length && !/^##\s+/.test(lines[nextHeading]!)) nextHeading += 1
  let insertAt = nextHeading
  while (insertAt > headingAt + 1 && lines[insertAt - 1]!.trim().length === 0) insertAt -= 1
  lines.splice(insertAt, 0, next)
  if (insertAt === nextHeading && nextHeading < lines.length) lines.splice(insertAt + 1, 0, "")
  return { content: `${lines.join("\n").replace(/\n+$/, "")}\n`, action: "inserted", collapsed: 0 }
}

/** Append one timeline entry. Pure and idempotent at the file-format level. */
export function appendLogContent(
  content: string,
  entry: { date: string; op: string; title: string; details?: string[] },
): string {
  const base = content.trim().length > 0
    ? content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").replace(/\n+$/, "")
    : "# Wiki log"
  const details = (entry.details ?? [])
    .map((detail) => detail.replace(/\s+/g, " ").trim())
    .filter(Boolean)
    .map((detail) => `- ${detail}`)
  const block = [
    "",
    `## [${entry.date}] ${entry.op} | ${entry.title.replace(/\s+/g, " ").trim()}`,
    ...details,
  ].join("\n")
  return `${base}\n${block}\n`
}

/**
 * Suggest a nearby ref when a sourceRef is missing: promote a leading segment
 * to a logical root (`magento/app/...` -> `magento:app/...`) or drop a
 * redundant leading directory inside the same root (`workspace:web/src/...` ->
 * `workspace:src/...`). Only propose a candidate whose file exists.
 */
function suggestSourceRef(raw: string, resolver: SourceResolver): string | undefined {
  const parsed = parseSourceRef(raw)
  const lineSuffix = /:\d+(?:-\d+)?$/.exec(raw)?.[0] ?? ""
  const segments = parsed.rel.split("/").filter(Boolean)
  if (segments.length < 2) return undefined
  const [first, ...rest] = segments
  const suffix = `${rest.join("/")}${lineSuffix}`
  const candidates: string[] = []
  if (parsed.kind === "relative") {
    candidates.push(`${first}:${suffix}`, `workspace:${suffix}`)
  } else if (parsed.kind === "logical" && parsed.root) {
    candidates.push(`${parsed.root}:${suffix}`, `${first}:${suffix}`)
  }
  for (const candidate of candidates) {
    if (candidate === raw) continue
    const resolved = resolver.resolve(candidate)
    if (resolved.portable && resolved.absPath && existsSync(resolved.absPath)) return candidate
  }
  return undefined
}

function validateSourceRefs(
  refs: string[],
  resolver: SourceResolver | undefined,
  warnings: string[],
): void {
  for (const raw of refs) {
    const parsed = parseSourceRef(raw)
    if (parsed.kind === "absolute") {
      throw new WikiWriteError("unsafe-ref", `sourceRef "${raw}" is absolute; use a portable root:path ref.`)
    }
    if (resolver) {
      const resolved = resolver.resolve(raw)
      if (!resolved.portable) {
        throw new WikiWriteError("unsafe-ref", `sourceRef "${raw}" escapes its root.`)
      }
      if (resolved.kind === "logical" && !resolved.absPath) {
        warnings.push(`sourceRef "${raw}" uses a root that is not available on this machine.`)
      } else if (resolved.absPath && !existsSync(resolved.absPath)) {
        const suggestion = suggestSourceRef(raw, resolver)
        warnings.push(
          `sourceRef "${raw}" does not exist yet.${suggestion ? ` Did you mean "${suggestion}"?` : ""}`,
        )
      }
    }
  }
}

function validateLinks(
  body: string,
  page: string,
  knownPages: Set<string> | undefined,
  allowDangling: boolean | undefined,
  warnings: string[],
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
}

function todayDefault(): string {
  return new Date().toISOString().slice(0, 10)
}

function readExisting(wikiDir: string, id: string): { path: string; content: string; parsed: ReturnType<typeof parseWikiPage>; rev: string } | undefined {
  const target = pagePath(wikiDir, id)
  if (!existsSync(target)) return undefined
  const content = readFileSync(target, "utf-8")
  return { path: target, content, parsed: parseWikiPage(content), rev: pageRevision(content) }
}

/** Write a page, index, and log as one rollback-capable batch. */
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
export function writeWikiPage(input: WikiWriteInput): WikiWriteResult {
  const id = validatePageId(input.page)
  const mode = input.mode ?? "upsert"
  const today = input.today && DATE.test(input.today) ? input.today : todayDefault()
  const warnings: string[] = []
  const existing = readExisting(input.wikiDir, id)

  if (mode === "create" && existing) {
    throw new WikiWriteError("exists", `Page "${id}" already exists.`)
  }
  if ((mode === "replace" || mode === "append") && !existing) {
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

  const tags = input.tags ?? existingFrontmatter?.tags ?? []
  const sourceRefs = input.sourceRefs ?? existingFrontmatter?.sourceRefs ?? []
  validateSourceRefs(sourceRefs, input.resolver, warnings)

  let body: string
  if (mode === "append") {
    if (typeof input.body !== "string") throw new WikiWriteError("invalid-input", "body is required for append mode.")
    body = `${wikiBody(existing!.content).trimEnd()}\n\n${input.body.trim()}\n`
  } else {
    const supplied = input.body ?? (existing ? wikiBody(existing.content) : undefined)
    if (typeof supplied !== "string" || supplied.trim().length === 0) {
      throw new WikiWriteError("invalid-input", "body is required when creating or replacing a page.")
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

  validateLinks(body, id, input.knownPages, input.allowDangling, warnings)

  const reviewed = typeof input.reviewed === "string"
    ? (DATE.test(input.reviewed) ? input.reviewed : today)
    : input.reviewed === true
      ? today
      : existingFrontmatter?.lastReviewedRaw ?? today

  const rendered = renderWikiPage({ title, tags, sourceRefs, lastReviewed: reviewed, body })
  const rev = pageRevision(rendered)
  const summary = cleanSummary(
    input.summary
      ?? pageSummary(rendered)
      ?? title,
  )
  if (summary.length === 0) throw new WikiWriteError("invalid-input", "A page summary is required.")

  const action: WikiWriteResult["action"] = mode === "append"
    ? "appended"
    : existing
      ? existing.content === rendered ? "unchanged" : "updated"
      : "created"

  const indexPath = path.join(path.resolve(input.wikiDir), "index.md")
  const indexContent = existsSync(indexPath) ? readFileSync(indexPath, "utf-8") : "# Wiki index\n"
  const index = updateIndexContent(indexContent, { page: id, summary })
  if (index.collapsed > 0) {
    warnings.push(
      `Collapsed ${index.collapsed} duplicate index.md entr${index.collapsed === 1 ? "y" : "ies"} for "${id}".`,
    )
  }

  const logEnabled = input.log !== false && action !== "unchanged"
  const log = input.log === false ? undefined : input.log ?? {}
  const logPath = path.join(path.resolve(input.wikiDir), "log.md")
  const logContent = logEnabled
    ? appendLogContent(
        existsSync(logPath) ? readFileSync(logPath, "utf-8") : "",
        {
          date: today,
          op: log?.op ?? (existing ? "update" : "ingest"),
          title,
          details: log?.details ?? [],
        },
      )
    : undefined

  const result: WikiWriteResult = {
    action,
    page: id,
    path: pagePath(input.wikiDir, id),
    rev,
    previousRev: existing?.rev,
    bytes: Buffer.byteLength(rendered, "utf-8"),
    index: index.action,
    log: logEnabled ? "appended" : "skipped",
    warnings,
    dryRun: input.dryRun === true,
  }

  if (input.dryRun) return result

  const changes: WikiFileChange[] = [{ path: pagePath(input.wikiDir, id), content: rendered }]
  if (index.action !== "unchanged" || !existsSync(indexPath)) {
    changes.push({ path: indexPath, content: index.content })
  }
  if (logContent !== undefined) changes.push({ path: logPath, content: logContent })
  writeWikiChanges(input.wikiDir, changes)

  return result
}
