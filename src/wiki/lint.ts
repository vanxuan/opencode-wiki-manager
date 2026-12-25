/**
 * Deterministic wiki health report: the computed half of `/wiki lint`.
 *
 * Everything here is machine-decidable (graph structure, frontmatter,
 * git-versus-lastReviewed). Judgment checks (contradictions, missing concept
 * pages) stay the agent's job and are listed as such in the report footer.
 */
import { findPage, getWikiGraph, type WikiGraph, type WikiGraphOptions } from "./graph.js"
import { computeHotUncovered, type HotUncoveredResult } from "./coverage.js"
import type { GitWalkCache } from "./git.js"
import { normalizePageId } from "./page-parse.js"
import { analyzePageHealth, formatByteSize, PAGE_H2_WARN_COUNT, PAGE_SIZE_WARN_BYTES } from "./page-health.js"
import { createSourceResolver } from "./source-refs.js"
import {
  computeStaleness,
  emptyStalenessResult,
  formatPageStaleness,
  stalenessCounts,
  type StalenessResult,
} from "./staleness.js"

/** Options for a lint pass. */
export interface WikiLintOptions extends WikiGraphOptions {
  /** Max commits in the single git-log walk (staleness). Default 500. */
  maxCommits?: number
  /** Window in days for the hot-uncovered-files report. Default 14. */
  hotDays?: number
  /** Injected clock (tests). */
  nowMs?: number
  /** Canonical checkout, used to resolve `canonical:` and sibling roots. */
  canonical?: string
  /** Explicit logical root map for portable `sourceRefs`. */
  sourceRoots?: Record<string, string>
  /** Limit staleness/ref checks to one page (id or unique basename). */
  page?: string
  /** Limit staleness/ref checks to a directory prefix (for example `entities`). */
  dir?: string
  /** Observer for git failures; called once per repository. Must not throw. */
  onWarn?: (message: string, details?: Record<string, unknown>) => void
  /** Durable history-walk cache; survives plugin reloads when the host supplies storage. */
  gitCache?: GitWalkCache
}

/** The focus requested by a lint call, when narrowed to a page or directory. */
export interface WikiLintFocus {
  page?: string
  dir?: string
  /** Content pages that matched the focus. */
  matched: number
}

/** The full deterministic health report for one wiki. */
export interface WikiLintReport {
  wikiDir: string
  exists: boolean
  pageCount: number
  contentPages: number
  truncated: boolean
  orphans: string[]
  dangling: WikiGraph["dangling"]
  uncataloged: string[]
  duplicateCatalogEntries: WikiGraph["duplicateCatalogEntries"]
  indexEntriesMissingFile: WikiGraph["indexEntriesMissingFile"]
  pagesMissingFrontmatter: string[]
  frontmatterIssues: { id: string; message: string }[]
  /** Content pages with no sourceRefs; they can never go stale. */
  emptyRefs: string[]
  /** Pages whose refs are absolute paths, grouped with the offending refs. */
  portability: { id: string; refs: string[] }[]
  /** Pages containing U+FFFD replacement characters, with counts. */
  encodingIssues: { id: string; count: number }[]
  /** Content pages with exactly the same non-empty sourceRefs set. */
  nearDuplicates: string[][]
  /** Pages over the size/heading budget; advisory split candidates. */
  pageHealth: { id: string; bytes: number; headings: number; oversized: boolean; headingHeavy: boolean }[]
  /** Files changed most in the hot window that no page sourceRef covers (full lints only). */
  hotUncovered?: HotUncoveredResult
  staleness: StalenessResult
  /** Present when `page` or `dir` narrowed the ref checks. */
  focus?: WikiLintFocus
  /** Total deterministic findings (a page can carry several). */
  findingCount: number
}

/** Run the deterministic lint pass. */
export async function lintWiki(
  wikiDir: string,
  cwd: string,
  options: WikiLintOptions = {},
): Promise<WikiLintReport> {
  const graph = getWikiGraph(wikiDir, {
    maxPages: options.maxPages,
    ...(options.onTrace ? { onTrace: options.onTrace } : {}),
  })
  const focusRequested = Boolean(options.page || options.dir)
  const focusPage = options.page ? findPage(graph, options.page) : undefined
  const dirPrefix = options.dir ? normalizePageId(options.dir) : undefined
  const inFocus = (id: string): boolean => {
    if (options.page) return focusPage !== undefined && id === focusPage.id
    if (dirPrefix) return id === dirPrefix || id.startsWith(`${dirPrefix}/`)
    return true
  }

  if (!graph.exists) {
    return {
      wikiDir,
      exists: false,
      pageCount: 0,
      contentPages: 0,
      truncated: false,
      orphans: [],
      dangling: [],
      uncataloged: [],
      duplicateCatalogEntries: [],
      indexEntriesMissingFile: [],
      pagesMissingFrontmatter: [],
      frontmatterIssues: [],
      emptyRefs: [],
      portability: [],
      encodingIssues: [],
      nearDuplicates: [],
      pageHealth: [],
      staleness: emptyStalenessResult(),
      ...(focusRequested
        ? {
            focus: {
              ...(options.page ? { page: options.page } : {}),
              ...(options.dir ? { dir: options.dir } : {}),
              matched: 0,
            },
          }
        : {}),
      findingCount: 0,
    }
  }

  const staleness = await computeStaleness(graph, cwd, {
    maxCommits: options.maxCommits,
    nowMs: options.nowMs,
    ...(options.canonical ? { canonical: options.canonical } : {}),
    ...(options.sourceRoots ? { sourceRoots: options.sourceRoots } : {}),
    ...(focusRequested ? { pageFilter: inFocus } : {}),
    ...(options.onWarn ? { onWarn: options.onWarn } : {}),
    ...(options.gitCache ? { gitCache: options.gitCache } : {}),
  })
  const counts = stalenessCounts(staleness)
  const contentPages = [...graph.pages.values()].filter((page) => page.isContent).length
  const focusedContent = [...graph.pages.values()].filter(
    (page) => page.isContent && inFocus(page.id),
  )
  const emptyRefs = focusedContent
    .filter((page) => page.parsed.frontmatter.sourceRefs.length === 0)
    .map((page) => page.id)
    .sort()
  const portability = staleness.pages
    .map((page) => ({
      id: page.id,
      refs: page.refs.filter((ref) => !ref.portable).map((ref) => ref.ref),
    }))
    .filter((entry) => entry.refs.length > 0)
  const encodingIssues = focusedContent
    .filter((page) => page.parsed.replacementChars > 0)
    .map((page) => ({ id: page.id, count: page.parsed.replacementChars }))
    .sort((left, right) => left.id.localeCompare(right.id))
  // Two content pages tracking the exact same non-empty sourceRefs likely
  // describe the same feature/change; flag them for curator consolidation.
  const refGroups = new Map<string, string[]>()
  for (const page of focusedContent) {
    const refs = page.parsed.frontmatter.sourceRefs.map((ref) => ref.toLowerCase()).sort()
    if (refs.length === 0) continue
    const key = refs.join("\n")
    const group = refGroups.get(key) ?? []
    group.push(page.id)
    refGroups.set(key, group)
  }
  const nearDuplicates = [...refGroups.values()]
    .filter((group) => group.length > 1)
    .map((group) => [...group].sort())
    .sort((left, right) => (left[0] ?? "").localeCompare(right[0] ?? ""))
  const pageHealth = focusedContent
    .map((page) => ({ id: page.id, ...analyzePageHealth(page.content) }))
    .filter((entry) => entry.oversized || entry.headingHeavy)
    .sort((left, right) => left.id.localeCompare(right.id))
  let hotUncovered: HotUncoveredResult | undefined
  if (!focusRequested) {
    const resolver = createSourceResolver({
      workspace: cwd,
      canonical: options.canonical ?? cwd,
      ...(options.sourceRoots ? { roots: options.sourceRoots } : {}),
    })
    const hot = await computeHotUncovered({
      graph,
      workspace: cwd,
      resolver,
      days: options.hotDays ?? 14,
      maxCommits: options.maxCommits ?? 500,
      ...(options.nowMs !== undefined ? { nowMs: options.nowMs } : {}),
      ...(options.gitCache ? { gitCache: options.gitCache } : {}),
    })
    if (hot.ok) hotUncovered = hot
  }
  const pageHealthFindings = pageHealth.reduce(
    (sum, entry) => sum + (entry.oversized ? 1 : 0) + (entry.headingHeavy ? 1 : 0),
    0,
  )
  const findingCount =
    graph.orphans.length +
    graph.dangling.length +
    graph.uncataloged.length +
    graph.duplicateCatalogEntries.length +
    graph.pagesMissingFrontmatter.length +
    graph.frontmatterIssues.length +
    counts.stale +
    counts["missing-refs"] +
    counts["unresolved-refs"] +
    counts["unverified-refs"] +
    emptyRefs.length +
    encodingIssues.length +
    nearDuplicates.length +
    pageHealthFindings

  return {
    wikiDir,
    exists: true,
    pageCount: graph.pageCount,
    contentPages,
    truncated: graph.truncated,
    orphans: graph.orphans,
    dangling: graph.dangling,
    uncataloged: graph.uncataloged,
    duplicateCatalogEntries: graph.duplicateCatalogEntries,
    indexEntriesMissingFile: graph.indexEntriesMissingFile,
    pagesMissingFrontmatter: graph.pagesMissingFrontmatter,
    frontmatterIssues: graph.frontmatterIssues,
    emptyRefs,
    portability,
    encodingIssues,
    nearDuplicates,
    pageHealth,
    ...(hotUncovered ? { hotUncovered } : {}),
    staleness,
    ...(focusRequested
      ? {
          focus: {
            ...(options.page ? { page: options.page } : {}),
            ...(options.dir ? { dir: options.dir } : {}),
            matched: focusedContent.length,
          },
        }
      : {}),
    findingCount,
  }
}

/** Cap list rendering so the report stays token-lean. */
function cappedList(items: string[], cap: number): string {
  const shown = items
    .slice(0, cap)
    .map((item) => `\`${item}\``)
    .join(", ")
  return items.length > cap ? `${shown} (+${items.length - cap} more)` : shown
}

/** Render a lint report as compact markdown (agent or tool output). */
export function formatLintReport(report: WikiLintReport, cap = 25): string {
  if (!report.exists) {
    return `No wiki at \`${report.wikiDir}\`. Run \`/wiki seed\` to generate the initial pages.`
  }

  const lines: string[] = []
  lines.push(
    `**Wiki lint** - ${report.pageCount} pages (${report.contentPages} content)` +
      (report.truncated ? " _(scan hit the page cap)_" : ""),
  )
  if (report.focus) {
    const target = report.focus.page
      ? `page \`${report.focus.page}\``
      : report.focus.dir
        ? `directory \`${report.focus.dir}\``
        : "focused pages"
    lines.push(
      `_Focus: ${target} - ${report.focus.matched} content page(s) checked for refs. This is a focused lint, not a full-wiki result._`,
    )
  }
  lines.push(
    `Deterministic findings: **${report.findingCount}**` +
      (report.portability.length > 0
        ? ` | portability warnings: **${report.portability.length}**`
        : ""),
  )
  lines.push("")

  const stalePages = report.staleness.pages.filter((page) => page.state === "stale")
  const missingPages = report.staleness.pages.filter((page) => page.state === "missing-refs")
  const unresolvedPages = report.staleness.pages.filter((page) => page.state === "unresolved-refs")
  const unverifiedPages = report.staleness.pages.filter(
    (page) => page.state === "unverified-refs",
  )
  const unknownPages = report.staleness.pages.filter((page) => page.state === "unknown")

  lines.push(
    `- **Stale pages** (sourceRefs changed after lastReviewed): ${stalePages.length}`,
  )
  for (const page of stalePages.slice(0, cap)) lines.push(...formatPageStaleness(page))
  if (stalePages.length > cap) lines.push(`    _(+${stalePages.length - cap} more pages)_`)

  lines.push(`- **Dead sourceRefs** (file no longer exists): ${missingPages.length}`)
  for (const page of missingPages.slice(0, cap)) lines.push(...formatPageStaleness(page))

  lines.push(
    `- **Unresolved sourceRefs** (no root mapping on this machine): ${unresolvedPages.length}`,
  )
  for (const page of unresolvedPages.slice(0, cap)) lines.push(...formatPageStaleness(page))

  lines.push(
    `- **Unverified sourceRefs** (git could not confirm freshness): ${unverifiedPages.length}`,
  )
  for (const page of unverifiedPages.slice(0, cap)) lines.push(...formatPageStaleness(page))
  if (unverifiedPages.length > cap) {
    lines.push(`    _(+${unverifiedPages.length - cap} more pages)_`)
  }

  lines.push(
    `- **Content pages with no sourceRefs** (cannot go stale): ${report.emptyRefs.length}`,
  )
  if (report.emptyRefs.length > 0) lines.push(`    ${cappedList(report.emptyRefs, cap)}`)

  lines.push(
    `- **Pages missing lastReviewed** (cannot judge staleness): ${unknownPages.length}`,
  )
  if (unknownPages.length > 0) {
    lines.push(`    ${cappedList(unknownPages.map((page) => page.id), cap)}`)
  }

  if (report.portability.length > 0) {
    lines.push(
      `- **Non-portable sourceRefs** (absolute paths; rewrite as \`root:path\`): ${report.portability.length}`,
    )
    for (const entry of report.portability.slice(0, cap)) {
      lines.push(`    \`${entry.id}\`: ${entry.refs.join(", ")}`)
    }
    if (report.portability.length > cap) {
      lines.push(`    _(+${report.portability.length - cap} more pages)_`)
    }
  }

  lines.push(`- **Encoding damage** (U+FFFD replacement characters): ${report.encodingIssues.length}`)
  for (const entry of report.encodingIssues.slice(0, cap)) {
    lines.push(`    \`${entry.id}\`: ${entry.count}`)
  }
  if (report.encodingIssues.length > cap) {
    lines.push(`    _(+${report.encodingIssues.length - cap} more pages)_`)
  }

  if (report.pageHealth.length > 0) {
    lines.push(
      `- **Oversized pages** (over ${PAGE_SIZE_WARN_BYTES.toLocaleString("en-US")} bytes or ${PAGE_H2_WARN_COUNT} level-2 headings; split current state from history): ${report.pageHealth.length}`,
    )
    for (const entry of report.pageHealth.slice(0, cap)) {
      const flags = [
        entry.oversized ? "oversized" : "",
        entry.headingHeavy ? "too many headings" : "",
      ].filter(Boolean)
      lines.push(
        `    \`${entry.id}\`: ${formatByteSize(entry.bytes)}, ${entry.headings} H2 (${flags.join(", ")})`,
      )
    }
    if (report.pageHealth.length > cap) {
      lines.push(`    _(+${report.pageHealth.length - cap} more pages)_`)
    }
  }

  if (report.hotUncovered && report.hotUncovered.files.length > 0) {
    lines.push(
      `- **Hot uncovered files** (most changed in ${report.hotUncovered.days} day(s), no page sourceRef): ${report.hotUncovered.files.length}`,
    )
    for (const file of report.hotUncovered.files.slice(0, cap)) {
      lines.push(`    \`${file.path}\`: ${file.commits} commit(s)`)
    }
    if (report.hotUncovered.files.length > cap) {
      lines.push(`    _(+${report.hotUncovered.files.length - cap} more files)_`)
    }
  }

  if (report.nearDuplicates.length > 0) {
    lines.push(
      `- **Near-duplicate pages** (same sourceRefs; consider merging): ${report.nearDuplicates.length}`,
    )
    for (const group of report.nearDuplicates.slice(0, cap)) {
      lines.push(`    ${group.map((id) => `\`${id}\``).join(" | ")}`)
    }
    if (report.nearDuplicates.length > cap) {
      lines.push(`    _(+${report.nearDuplicates.length - cap} more)_`)
    }
  }

  lines.push(`- **Orphans** (no inbound link from a content page): ${report.orphans.length}`)
  if (report.orphans.length > 0) lines.push(`    ${cappedList(report.orphans, cap)}`)

  lines.push(`- **Dangling links** (resolve to no page): ${report.dangling.length}`)
  for (const dangling of report.dangling.slice(0, cap)) {
    lines.push(`    \`${dangling.fromId}\` -> [[${dangling.raw}]]`)
  }
  if (report.dangling.length > cap) {
    lines.push(`    _(+${report.dangling.length - cap} more)_`)
  }

  lines.push(
    `- **Uncataloged** (content page not linked from index.md): ${report.uncataloged.length}`,
  )
  if (report.uncataloged.length > 0) {
    lines.push(`    ${cappedList(report.uncataloged, cap)}`)
  }

  if (report.duplicateCatalogEntries.length > 0) {
    lines.push(
      `- **Duplicate index entries** (page cataloged more than once): ${report.duplicateCatalogEntries.length}`,
    )
    lines.push(`    ${cappedList(report.duplicateCatalogEntries, cap)}`)
  }

  if (report.indexEntriesMissingFile.length > 0) {
    lines.push(`- **index.md entries with no file**: ${report.indexEntriesMissingFile.length}`)
    for (const dangling of report.indexEntriesMissingFile.slice(0, cap)) {
      lines.push(`    index.md -> [[${dangling.raw}]]`)
    }
  }

  lines.push(`- **Pages without frontmatter**: ${report.pagesMissingFrontmatter.length}`)
  if (report.pagesMissingFrontmatter.length > 0) {
    lines.push(`    ${cappedList(report.pagesMissingFrontmatter, cap)}`)
  }

  if (report.frontmatterIssues.length > 0) {
    lines.push(`- **Frontmatter issues**: ${report.frontmatterIssues.length}`)
    for (const issue of report.frontmatterIssues.slice(0, cap)) {
      lines.push(`    \`${issue.id}\`: ${issue.message}`)
    }
  }

  for (const note of report.staleness.notes) lines.push(`_Note:_ ${note}`)

  lines.push("")
  lines.push(
    "_Judgment checks the tool cannot compute: contradictions between pages, concepts mentioned in 3+ pages without their own page, and pages that lost their reason to exist._",
  )

  return lines.join("\n")
}

/** JSON-safe plain object of a report. */
export function lintReportToJson(report: WikiLintReport): Record<string, unknown> {
  return JSON.parse(JSON.stringify(report)) as Record<string, unknown>
}
