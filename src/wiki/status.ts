/**
 * Cheap structural status for a wiki: page counts, layout, latest log entry,
 * and deterministic graph health. No git walk; `wiki_lint` owns staleness.
 */
import { realpathSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { getWikiGraph, type WikiGraphTrace } from "./graph.js"
import type { CoverageEntry } from "./coverage.js"
import { latestLogHeading, readLogEntries } from "./log.js"
import { analyzePageHealth, formatByteSize, PAGE_H2_WARN_COUNT, PAGE_SIZE_WARN_BYTES } from "./page-health.js"
import {
  emptyRecordKindCounts,
  formatRecordKindCounts,
  recordKindOf,
  type WikiRecordKindCounts,
} from "./records.js"
import type { SourceRootInfo } from "./source-refs.js"
import type { WikiContentComparison } from "./sync.js"

/** Structural status of one wiki. */
export interface WikiStatusReport {
  wikiDir: string
  exists: boolean
  pageCount: number
  contentPages: number
  /** Typed record counts by kind (knowledge, skill, instruction). */
  recordKinds: WikiRecordKindCounts
  /** Sorted content page ids, used to compare a worktree with canonical. */
  contentPageIds: string[]
  /** Directory (posix, root shown as `(root)`) -> page count. */
  directories: { directory: string; pages: number }[]
  /** Legacy `index.md` presence (read-only; the catalog is derived). */
  hasIndex: boolean
  /** True when legacy `log.md` or any immutable `log/` entry file exists. */
  hasLog: boolean
  /** Number of immutable log entry files (legacy log.md not counted). */
  logEntries: number
  /** Last `## ...` heading from legacy log.md or log entry files, if any. */
  latestLogEntry?: string
  orphans: number
  dangling: number
  uncataloged: number
  pagesMissingFrontmatter: number
  frontmatterIssues: number
  /** Pages over the size/heading budget; advisory split candidates. */
  pageHealth: { id: string; bytes: number; headings: number; oversized: boolean; headingHeavy: boolean }[]
  truncated: boolean
  /** Pages whose frontmatter lastReviewed is older than the requested window. */
  aging?: {
    staleDays: number
    count: number
    pages: { id: string; lastReviewed: string | null }[]
    truncated: boolean
  }
}

/** Page counts of the canonical checkout's wiki, for worktree comparison. */
export interface WikiStatusCanonical {
  displayDir: string
  exists: boolean
  pageCount: number
  contentPages: number
  /** Sorted content page ids; absent when the caller only has counts. */
  contentPageIds?: string[]
  truncated: boolean
}

/** Options for the cheap status pass. */
export interface WikiStatusOptions {
  /** Report content pages not reviewed for more than this many days. */
  staleDays?: number
  /** Injected clock (tests). */
  nowMs?: number
  /** Observer for the graph cache/timing (diagnostics). */
  onTrace?: (trace: WikiGraphTrace) => void
}

/** Inspect a wiki directory. */
export function inspectWiki(
  wikiDir: string,
  maxPages?: number,
  options: WikiStatusOptions = {},
): WikiStatusReport {
  const graph = getWikiGraph(wikiDir, {
    maxPages,
    ...(options.onTrace ? { onTrace: options.onTrace } : {}),
  })
  if (!graph.exists) {
    return {
      wikiDir,
      exists: false,
      pageCount: 0,
      contentPages: 0,
      recordKinds: emptyRecordKindCounts(),
      contentPageIds: [],
      directories: [],
      hasIndex: false,
      hasLog: false,
      logEntries: 0,
      orphans: 0,
      dangling: 0,
      uncataloged: 0,
      pagesMissingFrontmatter: 0,
      frontmatterIssues: 0,
      pageHealth: [],
      truncated: false,
    }
  }

  const contentNodes = [...graph.pages.values()].filter((node) => node.isContent)
  const contentPageIds = contentNodes.map((node) => node.id).sort()
  const recordKinds = emptyRecordKindCounts()
  for (const node of contentNodes) recordKinds[recordKindOf(node.kind)] += 1
  // Only immutable `log/` entry files count; legacy `log.md` is read-only history.
  const logEntries = readLogEntries(wikiDir).filter((entry) => entry.source !== "log.md").length
  const latestLogEntry = latestLogHeading(wikiDir)
  const pageHealth = contentNodes
    .map((node) => ({ id: node.id, ...analyzePageHealth(node.content) }))
    .filter((entry) => entry.oversized || entry.headingHeavy)
    .sort((left, right) => left.id.localeCompare(right.id))
  const counts = new Map<string, number>()
  for (const node of graph.pages.values()) {
    const slash = node.id.lastIndexOf("/")
    const directory = slash >= 0 ? node.id.slice(0, slash) : "(root)"
    counts.set(directory, (counts.get(directory) ?? 0) + 1)
  }

  const aging =
    options.staleDays !== undefined
      ? (() => {
          const cutoff =
            (options.nowMs ?? Date.now()) - options.staleDays! * 24 * 3600_000
          const pages = [...graph.pages.values()]
            .filter(
              (node) =>
                node.isContent &&
                node.parsed.frontmatter.lastReviewedMs !== undefined &&
                node.parsed.frontmatter.lastReviewedMs < cutoff,
            )
            .map((node) => ({
              id: node.id,
              lastReviewed: node.parsed.frontmatter.lastReviewedRaw ?? null,
            }))
            .sort((a, b) => a.id.localeCompare(b.id))
          return {
            staleDays: options.staleDays!,
            count: pages.length,
            pages: pages.slice(0, 25),
            truncated: pages.length > 25,
          }
        })()
      : undefined

  return {
    wikiDir,
    exists: true,
    pageCount: graph.pageCount,
    contentPages: contentNodes.length,
    recordKinds,
    contentPageIds,
    directories: [...counts.entries()]
      .sort(([a], [b]) => a.localeCompare(b))
      .map(([directory, pages]) => ({ directory, pages })),
    hasIndex: graph.pages.has("index"),
    hasLog: graph.pages.has("log") || logEntries > 0,
    logEntries,
    latestLogEntry,
    orphans: graph.orphans.length,
    dangling: graph.dangling.length,
    uncataloged: graph.uncataloged.length,
    pagesMissingFrontmatter: graph.pagesMissingFrontmatter.length,
    frontmatterIssues: graph.frontmatterIssues.length,
    pageHealth,
    truncated: graph.truncated,
    ...(aging ? { aging } : {}),
  }
}

/** Cap a page-id list so the status line stays token-lean. */
function pageIdList(ids: string[], cap = 10): string {
  const shown = ids
    .slice(0, cap)
    .map((id) => `\`${id}\``)
    .join(", ")
  return ids.length > cap ? `${shown} (+${ids.length - cap} more)` : shown
}

/** Render a status report for the agent or a tool result. */
export function formatWikiStatus(
  report: WikiStatusReport,
  displayDir: string,
  canonical?: WikiStatusCanonical,
  content?: WikiContentComparison,
  roots?: SourceRootInfo[],
  coverage?: readonly CoverageEntry[],
): string {
  if (!report.exists) {
    if (canonical?.exists) {
      return [
        `No wiki at \`${displayDir}\`.`,
        `- Canonical wiki: \`${canonical.displayDir}\` has ${canonical.pageCount} pages (${canonical.contentPages} content)${canonical.truncated ? " - **scan hit the page cap**" : ""}`,
        "This checkout has no local copy. Run `/wiki seed` to create one, or copy the canonical wiki before relying on it.",
      ].join("\n")
    }
    return `No wiki at \`${displayDir}\`. Run \`/wiki seed\` to generate the initial pages.`
  }

  const dirs = report.directories
    .map((entry) =>
      entry.directory === "(root)" ? `(root) (${entry.pages})` : `${entry.directory}/ (${entry.pages})`,
    )
    .join(", ")
  const lines = [
    `**Wiki status** - \`${displayDir}\``,
    `- Pages: ${report.pageCount} (${report.contentPages} content)${report.truncated ? " - **scan hit the page cap; counts are floors**" : ""}`,
    `- Records by kind: ${formatRecordKindCounts(report.recordKinds)}`,
    `- By directory: ${dirs || "(none)"}`,
    `- Catalog: derived from record frontmatter${report.hasIndex ? " (legacy index.md present, read-only)" : ""}`,
    `- History: ${report.logEntries} immutable log entr${report.logEntries === 1 ? "y" : "ies"}${report.hasLog ? "" : " (none yet)"}; legacy log.md is read-only`,
    report.latestLogEntry ? `- Latest log: \`${report.latestLogEntry}\`` : "- Latest log: no entries",
    `- Structure: orphans ${report.orphans} | dangling ${report.dangling} | uncataloged ${report.uncataloged} | missing frontmatter ${report.pagesMissingFrontmatter} | frontmatter issues ${report.frontmatterIssues}`,
    `- Page health: ${report.pageHealth.length} flagged` +
      (report.pageHealth.length > 0
        ? ` (over ${PAGE_SIZE_WARN_BYTES.toLocaleString("en-US")} bytes or ${PAGE_H2_WARN_COUNT} level-2 headings): ${report.pageHealth
            .slice(0, 10)
            .map((entry) => `\`${entry.id}\` (${formatByteSize(entry.bytes)}, ${entry.headings} H2)`)
            .join(", ")}${report.pageHealth.length > 10 ? ", ..." : ""}`
        : ` (over ${PAGE_SIZE_WARN_BYTES.toLocaleString("en-US")} bytes or ${PAGE_H2_WARN_COUNT} level-2 headings)`),
  ]

  if (coverage && coverage.length > 0) {
    const listed = coverage
      .slice(0, 10)
      .map((entry) => `\`${entry.path}\` (${entry.count}x)`)
      .join(", ")
    lines.push(
      `- Coverage backlog (requested by \`wiki_context\`, no page sourceRef): ${coverage.length}${listed ? `: ${listed}${coverage.length > 10 ? ", ..." : ""}` : ""}`,
    )
  }

  if (roots && roots.length > 0) {
    const listed = roots
      .slice(0, 20)
      .map((root) =>
        root.dir ? `\`${root.name}\` (${root.source})` : `\`${root.name}\` (**unresolved**)`,
      )
      .join(", ")
    lines.push(`- sourceRoots: ${listed}${roots.length > 20 ? ` (+${roots.length - 20} more)` : ""}`)
  }

  if (report.aging) {
    const aging = report.aging
    const listed = aging.pages
      .slice(0, 10)
      .map((page) => `\`${page.id}\` (${page.lastReviewed ?? "no date"})`)
      .join(", ")
    lines.push(
      `- Unreviewed > ${aging.staleDays} days: ${aging.count} page(s)${aging.truncated ? " (list capped)" : ""} - frontmatter only; run \`wiki_lint\` for git staleness` +
        (listed ? `: ${listed}${aging.count > 10 ? ", ..." : ""}` : ""),
    )
  }

  if (canonical) {
    lines.push(
      canonical.exists
        ? `- Canonical wiki: \`${canonical.displayDir}\` has ${canonical.pageCount} pages (${canonical.contentPages} content)${canonical.truncated ? " - **scan hit the page cap**" : ""}`
        : `- Canonical wiki: no wiki at \`${canonical.displayDir}\``,
    )
    if (canonical.exists && canonical.contentPageIds) {
      const localIds = new Set(report.contentPageIds)
      const canonicalIds = new Set(canonical.contentPageIds)
      const canonicalOnly = canonical.contentPageIds.filter((id) => !localIds.has(id))
      const localOnly = report.contentPageIds.filter((id) => !canonicalIds.has(id))
      if (canonicalOnly.length === 0 && localOnly.length === 0) {
        lines.push("- Page set: in sync with canonical")
      } else {
        if (canonicalOnly.length > 0) {
          lines.push(`- Canonical-only pages: ${pageIdList(canonicalOnly)}`)
        }
        if (localOnly.length > 0) {
          lines.push(`- Local-only pages: ${pageIdList(localOnly)}`)
        }
      }
    }
  }

  if (content) {
    if (!content.enabled) {
      lines.push(`- Content comparison: ${content.reason ?? "unavailable"}`)
    } else {
      const parts = [
        `${content.same} same`,
        `${content.localOnly.length} local-only`,
        `${content.canonicalOnly.length} canonical-only`,
        `${content.diverged.length} diverged`,
      ]
      lines.push(`- Content comparison: ${parts.join(" | ")}${content.truncated ? " (lists capped)" : ""}`)
      if (content.diverged.length > 0) lines.push(`- Diverged pages: ${pageIdList(content.diverged)}`)
      if (content.canonicalOnly.length > 0) lines.push(`- Canonical-only content: ${pageIdList(content.canonicalOnly)}`)
      if (content.localOnly.length > 0) lines.push(`- Local-only content: ${pageIdList(content.localOnly)}`)
    }
  }

  lines.push(`- Git staleness: run \`wiki_lint\` (or \`/wiki lint\`).`)
  return lines.join("\n")
}

/** Resolve symlinks in the deepest existing part of a path. */
function resolveExisting(pathname: string): string {
  try {
    return realpathSync.native(pathname)
  } catch {
    const parent = path.dirname(pathname)
    if (parent === pathname) return pathname
    return path.join(resolveExisting(parent), path.basename(pathname))
  }
}

/**
 * Whether a configured wiki root would scan the workspace or an ancestor.
 * Compares real paths so a symlinked wiki cannot escape the lexical check.
 */
export function isUnsafeWikiDirectory(wikiDir: string, workspace: string): boolean {
  const rel = path.relative(resolveExisting(wikiDir), resolveExisting(workspace))
  return rel === "" || (!rel.startsWith("..") && !path.isAbsolute(rel))
}

/**
 * Whether the wiki root is outside the current checkout. An external wiki is
 * shared state: worktree isolation does not apply to it, and it is not
 * committed with the checkout.
 */
export function isWikiOutsideWorkspace(wikiDir: string, workspace: string): boolean {
  const rel = path.relative(resolveExisting(workspace), resolveExisting(wikiDir))
  return rel !== "" && (rel.startsWith("..") || path.isAbsolute(rel))
}

/** Resolve the configured wiki root against the current checkout. */
export function resolveWikiDirectory(directory: string, workspace: string): string {
  const raw = directory.trim() || ".opencode/wiki"
  const expanded =
    raw === "~"
      ? os.homedir()
      : /^~[\\/]/.test(raw)
        ? path.join(os.homedir(), raw.slice(2))
        : raw
  return path.resolve(path.isAbsolute(expanded) ? expanded : path.join(workspace, expanded))
}

/** Display a wiki root relative to the workspace when it is inside it. */
export function displayWikiDirectory(wikiDir: string, workspace: string): string {
  const rel = path.relative(workspace, wikiDir)
  if (!rel || rel.startsWith("..") || path.isAbsolute(rel)) return wikiDir.replace(/\\/g, "/")
  return rel.replace(/\\/g, "/")
}
