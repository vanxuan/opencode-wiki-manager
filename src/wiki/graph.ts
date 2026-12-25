/**
 * Builds the wiki link graph: pages, resolved links, backlinks, orphans,
 * dangling targets, and index coverage.
 *
 * The graph is computed on demand from the markdown files, which are the single
 * source of truth. A process-local cache keyed by a (path, mtime, size)
 * fingerprint skips re-reading until something changes.
 *
 * `index.md` and `log.md` are bookkeeping: links from them do not count as
 * inbound evidence, and they are never orphans themselves. Index coverage is
 * reported separately as `uncataloged`.
 */
import { readdirSync, readFileSync, statSync, type Dirent } from "node:fs"
import * as path from "node:path"
import {
  normalizePageId,
  pageBasename,
  parseCatalogSummaries,
  parseWikiPage,
  type ParsedWikiPage,
  type WikiLink,
} from "./page-parse.js"

/** Bookkeeping pages: excluded from orphan analysis and inbound counting. */
export const NON_CONTENT_PAGE_IDS: ReadonlySet<string> = new Set(["index", "log"])

/** Directories that never contain wiki pages, even under a custom wiki root. */
const SKIP_DIRECTORIES: ReadonlySet<string> = new Set([
  ".git",
  ".next",
  ".turbo",
  "build",
  "coverage",
  "dist",
  "node_modules",
  "target",
  "vendor",
])

/** A resolved wiki page with its graph edges. */
export interface WikiPageNode {
  /** Normalized id (posix, lowercase, no `.md`), e.g. `entities/plugin`. */
  id: string
  /** Path relative to the wiki root, posix, with suffix. */
  relPath: string
  /** Absolute path on disk. */
  absPath: string
  /** Best display title. */
  title: string
  /** Raw markdown, retained for search snippets and encoding checks. */
  content: string
  parsed: ParsedWikiPage
  /** Whether this is a content page (not index/log/templates). */
  isContent: boolean
  /** Resolved outbound links (page ids), document order, no self-links. */
  outbound: string[]
  /** Links that resolved to no page. */
  unresolved: WikiLink[]
  /** Page ids linking to this page (content pages only), sorted. */
  inbound: string[]
  /** Whether `index.md` links to this page. */
  cataloged: boolean
  /** One-line summary from the `index.md` catalog entry, when present. */
  catalogSummary?: string
}

/** A `[[link]]` written on a page that resolves to no existing page. */
export interface DanglingLink {
  /** Page id the link was written on. */
  fromId: string
  /** Link target as written. */
  raw: string
  /** Normalized target id (what the resolver looked for). */
  target: string
}

/** A complete snapshot of the wiki graph. */
export interface WikiGraph {
  /** Absolute wiki directory. */
  wikiDir: string
  /** True when the wiki directory exists at all. */
  exists: boolean
  /** Pages by normalized id. */
  pages: Map<string, WikiPageNode>
  /** Content pages with zero inbound links from other content pages. */
  orphans: string[]
  /** Links that resolve to nothing. */
  dangling: DanglingLink[]
  /** Content pages not linked from `index.md`. */
  uncataloged: string[]
  /** Content pages linked from `index.md` more than once (usually a merge artifact). */
  duplicateCatalogEntries: string[]
  /** Links written in `index.md` that resolve to nothing. */
  indexEntriesMissingFile: DanglingLink[]
  /** Content pages with no frontmatter block at all. */
  pagesMissingFrontmatter: string[]
  /** Content pages whose frontmatter carries parse issues. */
  frontmatterIssues: { id: string; message: string }[]
  /** True when the scan stopped at the page limit. */
  truncated: boolean
  /** Pages scanned (equals `pages.size`). */
  pageCount: number
}

/** Optional diagnostics for one graph lookup. */
export interface WikiGraphTrace {
  /** True when the process-local cache served the graph. */
  cached: boolean
  /** Wall-clock time for the lookup, including the cache fingerprint. */
  durationMs: number
  exists: boolean
  pages: number
  truncated: boolean
}

/** Options for a graph build. */
export interface WikiGraphOptions {
  /** Safety cap on pages scanned. Default 500. */
  maxPages?: number
  /** Optional observer for cache/scan diagnostics. Must not throw. */
  onTrace?: (trace: WikiGraphTrace) => void
}

/** Recursively collect `.md` files under `dir`, sorted for stable output. */
function collectMarkdownFiles(dir: string, limit: number): { files: string[]; truncated: boolean } {
  const files: string[] = []
  let truncated = false

  const walk = (current: string) => {
    if (truncated) return
    let entries: Dirent[]
    try {
      entries = readdirSync(current, { withFileTypes: true })
    } catch {
      return // Unreadable directory: keep the rest of the wiki.
    }
    for (const entry of entries.sort((a, b) => a.name.localeCompare(b.name))) {
      const full = path.join(current, entry.name)
      if (entry.isDirectory()) {
        if (SKIP_DIRECTORIES.has(entry.name)) continue
        walk(full)
        if (truncated) return
      } else if (entry.isFile() && /\.md$/i.test(entry.name)) {
        if (files.length >= limit) {
          // A file beyond the cap: only now is the scan actually truncated.
          truncated = true
          return
        }
        files.push(full)
      }
    }
  }

  walk(dir)
  return { files, truncated }
}

/**
 * Resolve a raw link target against the page set: exact id, then unique
 * basename. Case-insensitive on both.
 */
export function resolveLinkTarget(
  raw: string,
  idIndex: Map<string, string>,
  basenameIndex: Map<string, string[]>,
): string | undefined {
  const id = normalizePageId(raw)
  if (id.length === 0) return undefined
  const exact = idIndex.get(id)
  if (exact) return exact
  const byBase = basenameIndex.get(pageBasename(id))
  if (byBase && byBase.length === 1) return byBase[0]
  return undefined
}

/** Fingerprint of the current file set: relPath|mtimeMs|size, sorted. */
function fingerprint(files: string[], wikiDir: string): string {
  return files
    .map((file) => {
      const stat = statSync(file)
      return `${path.relative(wikiDir, file).replace(/\\/g, "/")}|${stat.mtimeMs}|${stat.size}`
    })
    .sort()
    .join(";")
}

interface CacheEntry {
  fp: string
  maxPages: number
  graph: WikiGraph
}

const graphCache = new Map<string, CacheEntry>()

const EMPTY_GRAPH: WikiGraph = {
  wikiDir: "",
  exists: false,
  pages: new Map(),
  orphans: [],
  dangling: [],
  uncataloged: [],
  duplicateCatalogEntries: [],
  indexEntriesMissingFile: [],
  pagesMissingFrontmatter: [],
  frontmatterIssues: [],
  truncated: false,
  pageCount: 0,
}

/** Whether a path exists and is a directory. */
function isDirectory(dir: string): boolean {
  try {
    return statSync(dir).isDirectory()
  } catch {
    return false
  }
}

/** Build the wiki graph, reading every page. */
export function buildWikiGraph(wikiDir: string, options: WikiGraphOptions = {}): WikiGraph {
  const maxPages = Math.max(1, options.maxPages ?? 500)
  if (!isDirectory(wikiDir)) return { ...EMPTY_GRAPH, wikiDir }

  let files: string[]
  let truncated: boolean
  try {
    const collected = collectMarkdownFiles(wikiDir, maxPages)
    files = collected.files
    truncated = collected.truncated
  } catch {
    return { ...EMPTY_GRAPH, wikiDir }
  }
  if (files.length === 0) return { ...EMPTY_GRAPH, wikiDir, exists: true, truncated }

  const parsedPages: { absPath: string; content: string; parsed: ParsedWikiPage }[] = []
  for (const absPath of files) {
    let content: string
    try {
      content = readFileSync(absPath, "utf-8")
    } catch {
      continue // Unreadable file: skip; lint cannot invent content.
    }
    parsedPages.push({ absPath, content, parsed: parseWikiPage(content) })
  }

  const relOf = (abs: string) => path.relative(wikiDir, abs).replace(/\\/g, "/")
  const idOf = (abs: string) => normalizePageId(relOf(abs))

  // Two ids can only collide via case (filesystems aside): first wins.
  const idIndex = new Map<string, string>()
  const basenameIndex = new Map<string, string[]>()
  const nodes = new Map<string, WikiPageNode>()

  for (const { absPath, content, parsed } of parsedPages) {
    const id = idOf(absPath)
    if (id.length === 0 || nodes.has(id)) continue

    idIndex.set(id, id)
    const base = pageBasename(id)
    const list = basenameIndex.get(base) ?? []
    list.push(id)
    basenameIndex.set(base, list)

    nodes.set(id, {
      id,
      relPath: relOf(absPath),
      absPath,
      title: parsed.frontmatter.title ?? parsed.headingTitle ?? base,
      content,
      parsed,
      isContent: !NON_CONTENT_PAGE_IDS.has(id) && !id.startsWith("templates/"),
      outbound: [],
      unresolved: [],
      inbound: [],
      cataloged: false,
    })
  }

  // Pass 1: resolve links.
  const edges: { from: string; to: string }[] = []
  const dangling: DanglingLink[] = []
  const indexEntriesMissingFile: DanglingLink[] = []
  const indexLinkCounts = new Map<string, number>()
  const countIndexLink = (target: string) => {
    indexLinkCounts.set(target, (indexLinkCounts.get(target) ?? 0) + 1)
  }

  for (const node of nodes.values()) {
    for (const link of node.parsed.links) {
      const target = resolveLinkTarget(link.target, idIndex, basenameIndex)
      if (!target || target === node.id) {
        const entry = {
          fromId: node.id,
          raw: link.target,
          target: normalizePageId(link.target),
        }
        if (target === node.id) continue // Self-link: not dangling, just noise.
        // log.md is append-only history: a link to a page that existed then is
        // not a current health finding. index.md is reported separately below.
        if (node.id === "log") continue
        dangling.push(entry)
        if (node.id === "index") indexEntriesMissingFile.push(entry)
        continue
      }
      node.outbound.push(target)
      edges.push({ from: node.id, to: target })
      if (node.id === "index") countIndexLink(target)
    }
  }

  // Pass 2: backlinks (content pages only contribute inbound evidence) and
  // index cataloging. Catalog evidence accepts both wikilinks and standard
  // [text](page.md) links.
  for (const { from, to } of edges) {
    const toNode = nodes.get(to)
    if (!toNode) continue
    if (from === "index") toNode.cataloged = true
    if (from === "index" || from === "log") continue
    if (!toNode.inbound.includes(from)) toNode.inbound.push(from)
  }

  const indexNode = nodes.get("index")
  if (indexNode) {
    for (const [id, summary] of parseCatalogSummaries(indexNode.content)) {
      const target = nodes.get(id)
      if (target) target.catalogSummary = summary
    }
    for (const raw of indexNode.parsed.mdPageLinks) {
      const target = resolveLinkTarget(raw, idIndex, basenameIndex)
      if (target) {
        const toNode = nodes.get(target)
        if (toNode) {
          toNode.cataloged = true
          countIndexLink(target)
        }
      } else {
        const entry = { fromId: "index", raw, target: normalizePageId(raw) }
        indexEntriesMissingFile.push(entry)
        if (!dangling.some((d) => d.fromId === "index" && d.raw === raw)) dangling.push(entry)
      }
    }
  }

  const orphans: string[] = []
  const uncataloged: string[] = []
  const pagesMissingFrontmatter: string[] = []
  const frontmatterIssues: { id: string; message: string }[] = []

  for (const node of nodes.values()) {
    if (!node.isContent) continue
    if (node.inbound.length === 0) orphans.push(node.id)
    if (!node.cataloged) uncataloged.push(node.id)
    if (!node.parsed.frontmatter.present) pagesMissingFrontmatter.push(node.id)
    for (const issue of node.parsed.frontmatter.issues) {
      frontmatterIssues.push({ id: node.id, message: issue.message })
    }
  }

  const duplicateCatalogEntries = [...indexLinkCounts.entries()]
    .filter(([id, count]) => count > 1 && nodes.get(id)?.isContent === true)
    .map(([id]) => id)
    .sort()

  for (const node of nodes.values()) node.inbound.sort()
  orphans.sort()
  uncataloged.sort()

  return {
    wikiDir,
    exists: true,
    pages: nodes,
    orphans,
    dangling,
    uncataloged,
    duplicateCatalogEntries,
    indexEntriesMissingFile,
    pagesMissingFrontmatter,
    frontmatterIssues,
    truncated,
    pageCount: nodes.size,
  }
}

/**
 * Cached wrapper around {@link buildWikiGraph}: returns the cached graph while
 * the fingerprint of the file set is unchanged.
 */
export function getWikiGraph(wikiDir: string, options: WikiGraphOptions = {}): WikiGraph {
  const maxPages = Math.max(1, options.maxPages ?? 500)
  const startedAt = Date.now()
  const report = (graph: WikiGraph, cached: boolean): WikiGraph => {
    try {
      options.onTrace?.({
        cached,
        durationMs: Date.now() - startedAt,
        exists: graph.exists,
        pages: graph.pageCount,
        truncated: graph.truncated,
      })
    } catch {
      // Diagnostics must not affect the tool result.
    }
    return graph
  }

  if (!isDirectory(wikiDir)) {
    graphCache.delete(wikiDir)
    return report({ ...EMPTY_GRAPH, wikiDir }, false)
  }

  try {
    const { files } = collectMarkdownFiles(wikiDir, maxPages)
    const fp = fingerprint(files, wikiDir)
    const hit = graphCache.get(wikiDir)
    if (hit && hit.fp === fp && hit.maxPages === maxPages) return report(hit.graph, true)

    const graph = buildWikiGraph(wikiDir, { maxPages })
    graphCache.set(wikiDir, { fp, maxPages, graph })
    return report(graph, false)
  } catch {
    // A concurrent delete or permission change: report a fresh empty snapshot
    // rather than failing the tool call.
    graphCache.delete(wikiDir)
    return report(buildWikiGraph(wikiDir, { maxPages }), false)
  }
}

/** BFS neighborhood of a page over both edge directions. */
export function graphNeighbors(graph: WikiGraph, pageId: string, depth: number): string[] {
  const seen = new Set<string>([pageId])
  let frontier = [pageId]
  const max = Math.min(3, Math.max(1, depth))

  for (let d = 0; d < max; d++) {
    const next: string[] = []
    for (const id of frontier) {
      const node = graph.pages.get(id)
      if (!node) continue
      for (const neighbor of [...node.outbound, ...node.inbound]) {
        if (!seen.has(neighbor)) {
          seen.add(neighbor)
          next.push(neighbor)
        }
      }
    }
    frontier = next
    if (frontier.length === 0) break
  }

  seen.delete(pageId)
  return [...seen].sort()
}

/**
 * Find the page a user-facing `page` argument refers to. Accepts an exact id or
 * a unique basename, case-insensitively, with or without the wiki prefix.
 */
export function findPage(graph: WikiGraph, page: string): WikiPageNode | undefined {
  const id = normalizePageId(page)
  const exact = graph.pages.get(id)
  if (exact) return exact
  const matches = [...graph.pages.values()].filter(
    (node) => pageBasename(node.id) === pageBasename(id),
  )
  return matches.length === 1 ? matches[0] : undefined
}
