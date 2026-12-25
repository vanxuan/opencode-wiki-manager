/**
 * Agent tools for the wiki workflow: status, graph, lint, search, context,
 * ingest, log, and help. The files remain the only source of truth.
 */
import * as path from "node:path"
import type { ToolInfo } from "./context.js"
import {
  findPage,
  getWikiGraph,
  graphNeighbors,
  type WikiGraph,
  type WikiGraphTrace,
} from "./wiki/graph.js"
import { compareWikiContent } from "./wiki/sync.js"
import { formatLintReport, lintReportToJson, lintWiki } from "./wiki/lint.js"
import { createSourceResolver } from "./wiki/source-refs.js"
import { formatWikiStatus, inspectWiki, type WikiStatusCanonical } from "./wiki/status.js"
import {
  inputRecord,
  integerValue,
  noWiki,
  stringValue,
  withDebug,
  type WikiToolsConfig,
} from "./tools/common.js"
import { searchTool, WIKI_SEARCH_TOOL } from "./tools/search.js"
import { contextTool, WIKI_CONTEXT_TOOL } from "./tools/context.js"
import { helpTool, WIKI_HELP_TOOL } from "./tools/help.js"
import { ingestTool, logTool, WIKI_INGEST_TOOL, WIKI_LOG_TOOL } from "./tools/write.js"

export type { WikiToolsConfig } from "./tools/common.js"
export { WIKI_SEARCH_TOOL, WIKI_CONTEXT_TOOL, WIKI_HELP_TOOL, WIKI_INGEST_TOOL, WIKI_LOG_TOOL }

export const WIKI_STATUS_TOOL = "wiki_status"
export const WIKI_GRAPH_TOOL = "wiki_graph"
export const WIKI_LINT_TOOL = "wiki_lint"

const GRAPH_MODES = [
  "overview",
  "backlinks",
  "outlinks",
  "neighbors",
  "orphans",
  "dangling",
] as const
type GraphMode = (typeof GRAPH_MODES)[number]

function pageLine(graph: WikiGraph, id: string): string {
  const node = graph.pages.get(id)
  if (!node) return `- \`${id}\``
  return `- \`${node.id}\` - ${node.title} _(in ${node.inbound.length}, out ${node.outbound.length})_`
}

/** Create the `wiki_status` tool. */
function statusTool(config: WikiToolsConfig): ToolInfo {
  return {
    name: WIKI_STATUS_TOOL,
    description:
      `Structural status of the project wiki at \`${config.displayDir}\`: page and directory counts, index/log presence, latest log entry, page health, graph health (orphans, dangling links, index coverage, frontmatter), the coverage backlog recorded by \`wiki_context\`, optional frontmatter aging, and the canonical checkout's page count plus drift when running in a worktree. ` +
      "Fast and git-free; use `wiki_lint` for staleness, hot uncovered files, and page-health details.",
    input: {
      type: "object",
      properties: {
        staleDays: {
          type: "integer",
          minimum: 1,
          description: "Also list content pages whose frontmatter lastReviewed is older than this many days.",
        },
        compare: {
          type: "string",
          enum: ["pages", "content"],
          description: "Compare page sets (default) or content hashes with the canonical wiki when in a worktree.",
        },
      },
      additionalProperties: false,
    },
    options: { codemode: false },
    async execute(rawInput) {
      const input = inputRecord(rawInput)
      const requestedDays = integerValue(input.staleDays)
      const staleDays = requestedDays !== undefined && requestedDays >= 1 ? requestedDays : undefined
      let graphTrace: WikiGraphTrace | undefined
      const report = inspectWiki(config.wikiDir, config.maxPages, {
        ...(staleDays !== undefined ? { staleDays } : {}),
        onTrace: (trace: WikiGraphTrace) => {
          graphTrace = trace
        },
      })
      const canonical =
        config.canonicalWikiDir &&
        path.resolve(config.canonicalWikiDir) !== path.resolve(config.wikiDir)
          ? inspectWiki(config.canonicalWikiDir, config.maxPages)
          : undefined
      const comparison: WikiStatusCanonical | undefined = canonical
        ? {
            displayDir: config.canonicalDisplayDir ?? config.canonicalWikiDir ?? "",
            exists: canonical.exists,
            pageCount: canonical.pageCount,
            contentPages: canonical.contentPages,
            contentPageIds: canonical.contentPageIds,
            truncated: canonical.truncated,
          }
        : undefined
      const contentComparison =
        stringValue(input.compare) === "content" && config.canonicalWikiDir
          ? compareWikiContent(config.wikiDir, config.canonicalWikiDir, config.maxPages)
          : undefined

      const resolver = createSourceResolver({
        workspace: config.workspace,
        canonical: config.canonical ?? config.workspace,
        roots: config.sourceRoots,
      })
      const roots = resolver.listRoots()
      const unresolvedRoots = roots.filter((root) => !root.dir).map((root) => root.name)
      let coverage: Awaited<ReturnType<NonNullable<typeof config.coverageStore>["list"]>> | undefined
      if (config.coverageStore) {
        try {
          coverage = await config.coverageStore.list()
        } catch {
          coverage = []
        }
      }
      return {
        content: formatWikiStatus(report, config.displayDir, comparison, contentComparison, roots, coverage),
        metadata: {
          tool: WIKI_STATUS_TOOL,
          exists: report.exists,
          ...(unresolvedRoots.length > 0 ? { unresolvedRoots } : {}),
          pages: report.pageCount,
          contentPages: report.contentPages,
          truncated: report.truncated,
          ...(graphTrace
            ? { graphCached: graphTrace.cached, graphMs: graphTrace.durationMs }
            : {}),
          ...(report.aging ? { aging: report.aging.count } : {}),
          pageHealth: report.pageHealth.length,
          ...(coverage ? { coverageBacklog: coverage.length } : {}),
          ...(comparison ? { canonicalPages: comparison.pageCount } : {}),
          ...(contentComparison
            ? {
                canonicalSame: contentComparison.same,
                localOnly: contentComparison.localOnly.length,
                canonicalOnly: contentComparison.canonicalOnly.length,
                diverged: contentComparison.diverged.length,
              }
            : {}),
        },
      }
    },
  }
}

/** Create the `wiki_graph` tool. */
function graphTool(config: WikiToolsConfig): ToolInfo {
  return {
    name: WIKI_GRAPH_TOOL,
    description:
      `Wiki link-graph queries over \`${config.displayDir}\`. ` +
      "Modes: `overview` (counts and health), `backlinks`, `outlinks`, `neighbors` (needs `page`), " +
      "`orphans` (content pages with no inbound content link), and `dangling` (links resolving to no page). " +
      "Computed from the files on every call; use `wiki_lint` for git-backed health.",
    input: {
      type: "object",
      properties: {
        mode: {
          type: "string",
          enum: [...GRAPH_MODES],
          description: "Query mode. Default: overview.",
        },
        page: {
          type: "string",
          description:
            "Page id or unique basename (for example `entities/config-system`). Required for backlinks, outlinks, and neighbors.",
        },
        depth: {
          type: "integer",
          minimum: 1,
          maximum: 3,
          description: "Neighbors mode: hops to expand (1-3, default 1).",
        },
      },
      additionalProperties: false,
    },
    options: { codemode: false },
    async execute(rawInput) {
      const input = inputRecord(rawInput)
      const requested = stringValue(input.mode)?.toLowerCase() ?? "overview"
      if (!GRAPH_MODES.includes(requested as GraphMode)) {
        return {
          content: `Unknown mode "${requested}". Use one of: ${GRAPH_MODES.join(", ")}.`,
        }
      }
      const mode = requested as GraphMode
      const logger = config.logger
      const graph = getWikiGraph(config.wikiDir, {
        maxPages: config.maxPages,
        ...(logger
          ? {
              onTrace: (trace) =>
                logger.debug("graph scan", { tool: WIKI_GRAPH_TOOL, mode, ...trace }),
            }
          : {}),
      })
      if (!graph.exists) return { content: noWiki(config.displayDir) }

      if (mode === "backlinks" || mode === "outlinks" || mode === "neighbors") {
        const page = stringValue(input.page)
        if (!page) {
          return {
            content: `Mode "${mode}" needs a \`page\` argument (an id or unique basename).`,
          }
        }
        const node = findPage(graph, page)
        if (!node) {
          return {
            content: `No wiki page matches "${page}" (ambiguous or unknown). Run mode "overview" to list counts.`,
          }
        }

        const lines: string[] = [`## ${node.title}`, `\`${node.id}\` (${node.relPath})`, ""]
        if (mode === "backlinks" || mode === "neighbors") {
          lines.push(`**Backlinks (${node.inbound.length}):**`)
          lines.push(
            node.inbound.length === 0
              ? "_none - this page is an orphan_"
              : node.inbound.map((id) => pageLine(graph, id)).join("\n"),
          )
          lines.push("")
        }
        if (mode === "outlinks" || mode === "neighbors") {
          lines.push(`**Outbound links (${node.outbound.length}):**`)
          lines.push(
            node.outbound.length === 0
              ? "_none_"
              : node.outbound.map((id) => pageLine(graph, id)).join("\n"),
          )
          if (node.unresolved.length > 0) {
            lines.push("")
            lines.push(
              `**Dangling (${node.unresolved.length}):** ` +
                node.unresolved.map((link) => `[[${link.target}]]`).join(", "),
            )
          }
          lines.push("")
        }
        if (mode === "neighbors") {
          const depth = Math.min(3, Math.max(1, integerValue(input.depth) ?? 1))
          const neighbors = graphNeighbors(graph, node.id, depth)
          lines.push(`**Neighborhood within ${depth} hop(s) (${neighbors.length}):**`)
          lines.push(
            neighbors.length === 0
              ? "_nobody_"
              : neighbors.map((id) => pageLine(graph, id)).join("\n"),
          )
        }

        return {
          content: lines.join("\n"),
          metadata: {
            tool: WIKI_GRAPH_TOOL,
            mode,
            page: node.id,
            in: node.inbound.length,
            out: node.outbound.length,
          },
        }
      }

      if (mode === "orphans") {
        return {
          content:
            graph.orphans.length === 0
              ? "No orphan pages - every content page has at least one inbound content link."
              : `**Orphan pages (${graph.orphans.length})** - no inbound [[link]] from a content page:\n\n` +
                graph.orphans.map((id) => pageLine(graph, id)).join("\n"),
          metadata: { tool: WIKI_GRAPH_TOOL, mode, count: graph.orphans.length },
        }
      }

      if (mode === "dangling") {
        return {
          content:
            graph.dangling.length === 0
              ? "No dangling links - every [[link]] resolves to an existing page."
              : `**Dangling links (${graph.dangling.length})** - written but resolving to no page:\n\n` +
                graph.dangling
                  .map((dangling) => `- \`${dangling.fromId}\` -> [[${dangling.raw}]]`)
                  .join("\n"),
          metadata: { tool: WIKI_GRAPH_TOOL, mode, count: graph.dangling.length },
        }
      }

      const dirs = new Map<string, number>()
      for (const node of graph.pages.values()) {
        const slash = node.id.lastIndexOf("/")
        const directory = slash >= 0 ? node.id.slice(0, slash) : "(root)"
        dirs.set(directory, (dirs.get(directory) ?? 0) + 1)
      }
      const degree = [...graph.pages.values()]
        .map((node) => node.inbound.length + node.outbound.length)
        .sort((a, b) => a - b)
      const median = degree.length > 0 ? degree[Math.floor(degree.length / 2)] : 0
      const hub = [...graph.pages.values()].sort((a, b) => b.inbound.length - a.inbound.length)[0]

      const lines = [
        "## Wiki overview",
        `Pages: ${graph.pageCount} (content: ${[...graph.pages.values()].filter((node) => node.isContent).length})${graph.truncated ? " - **scan hit the page cap; counts are floors**" : ""}`,
        `By directory: ${[...dirs.entries()]
          .sort()
          .map(([directory, count]) => `${directory}/${count}`)
          .join(", ")}`,
        `Links: outbound ${[...graph.pages.values()].reduce((sum, node) => sum + node.outbound.length, 0)} | inbound-median degree ${median} | most linked: ${hub ? `\`${hub.id}\` (${hub.inbound.length}x)` : "-"}`,
        `Health: orphans ${graph.orphans.length} | dangling ${graph.dangling.length} | uncataloged ${graph.uncataloged.length} | duplicate index ${graph.duplicateCatalogEntries.length} | missing frontmatter ${graph.pagesMissingFrontmatter.length}`,
        graph.orphans.length > 0
          ? `Orphans: ${graph.orphans
              .slice(0, 15)
              .map((id) => `\`${id}\``)
              .join(", ")}${graph.orphans.length > 15 ? ` (+${graph.orphans.length - 15})` : ""}`
          : "",
        graph.dangling.length > 0
          ? `Dangling: ${graph.dangling
              .slice(0, 15)
              .map((dangling) => `${dangling.fromId}->[[${dangling.raw}]]`)
              .join(", ")}${graph.dangling.length > 15 ? ` (+${graph.dangling.length - 15})` : ""}`
          : "",
        "",
        `Per-page detail: \`${WIKI_GRAPH_TOOL}\` with mode "backlinks". Health including git staleness: \`${WIKI_LINT_TOOL}\`.`,
      ].filter((line) => line.length > 0)

      return {
        content: lines.join("\n"),
        metadata: {
          tool: WIKI_GRAPH_TOOL,
          mode: "overview",
          pages: graph.pageCount,
          orphans: graph.orphans.length,
          dangling: graph.dangling.length,
          uncataloged: graph.uncataloged.length,
          duplicateIndexEntries: graph.duplicateCatalogEntries.length,
        },
      }
    },
  }
}

/** Create the `wiki_lint` tool. */
function lintTool(config: WikiToolsConfig): ToolInfo {
  return {
    name: WIKI_LINT_TOOL,
    description:
      `Deterministic health report for the wiki at \`${config.displayDir}\`: stale pages (git-verified sourceRefs newer than lastReviewed), unverified refs when git cannot answer, dead sourceRefs, unresolved roots, non-portable absolute refs, page health (oversized or heading-heavy pages), hot uncovered files from git churn, orphans, dangling links, frontmatter, and index coverage. ` +
      "`sourceRefs` use portable `root:path` names (`workspace`, `canonical`, or a sibling package). One bounded `git log` walk per repository; refs outside git are compared by mtime, and AGENTS.md/README.md/LICENSE churn is reported as low-signal. Use `page` or `dir` to focus the ref checks. Run this first for lint requests, fix findings, and append them to `log.md`.",
    input: {
      type: "object",
      properties: {
        staleDays: {
          type: "integer",
          minimum: 1,
          description: "Also list pages not reviewed for more than this many days (aging, sources unchanged).",
        },
        hotDays: {
          type: "integer",
          minimum: 1,
          maximum: 365,
          description: "Window in days for the hot uncovered files report (full lints only, default 14).",
        },
        maxCommits: {
          type: "integer",
          minimum: 10,
          maximum: 5000,
          description: "Cap on commits in the single git-history walk (default 500).",
        },
        page: {
          type: "string",
          description: "Focus staleness/ref checks on one page id or unique basename.",
        },
        dir: {
          type: "string",
          description: "Focus staleness/ref checks on a directory prefix such as `entities`.",
        },
        format: {
          type: "string",
          enum: ["markdown", "json"],
          description: "Output format. Default: markdown.",
        },
      },
      additionalProperties: false,
    },
    options: { codemode: false },
    async execute(rawInput) {
      const input = inputRecord(rawInput)
      const maxCommits = integerValue(input.maxCommits)
      const page = stringValue(input.page)
      const dir = stringValue(input.dir)
      const hotDaysInput = integerValue(input.hotDays)
      const hotDays = hotDaysInput !== undefined && hotDaysInput >= 1 ? hotDaysInput : undefined
      const logger = config.logger
      const report = await lintWiki(config.wikiDir, config.workspace, {
        maxPages: config.maxPages,
        ...(logger
          ? {
              onTrace: (trace) =>
                logger.debug("graph scan", { tool: WIKI_LINT_TOOL, ...trace }),
              onWarn: (message, details) => logger.warn(message, details),
            }
          : {}),
        ...(config.canonical ? { canonical: config.canonical } : {}),
        ...(config.sourceRoots ? { sourceRoots: config.sourceRoots } : {}),
        ...(config.gitCache ? { gitCache: config.gitCache } : {}),
        ...(maxCommits !== undefined ? { maxCommits } : {}),
        ...(hotDays !== undefined ? { hotDays } : {}),
        ...(page ? { page } : {}),
        ...(dir ? { dir } : {}),
      })

      if (!report.exists) return { content: noWiki(config.displayDir) }

      const staleDaysInput = integerValue(input.staleDays)
      const staleDays =
        staleDaysInput !== undefined && staleDaysInput >= 1 ? staleDaysInput : undefined
      const aging =
        staleDays !== undefined
          ? report.staleness.pages.filter(
              (page) =>
                page.state === "fresh" &&
                page.lastReviewedMs !== undefined &&
                page.lastReviewedMs < Date.now() - staleDays * 24 * 3600_000,
            )
          : []

      let output = formatLintReport(report)
      if (staleDays !== undefined) {
        output +=
          `\n- **Aging** (unreviewed > ${staleDays} days, sources unchanged): ${aging.length}\n` +
          (aging.length === 0
            ? ""
            : `    ${aging
                .slice(0, 25)
                .map((page) => `\`${page.id}\` (${page.lastReviewedRaw ?? "no date"})`)
                .join(", ")}`)
      }

      const refs = report.staleness.pages.flatMap((page) => page.refs)
      const metadata: Record<string, unknown> = {
        tool: WIKI_LINT_TOOL,
        pages: report.pageCount,
        findings: report.findingCount,
        stale: report.staleness.pages.filter((page) => page.state === "stale").length,
        deadRefs: report.staleness.pages.filter((page) => page.state === "missing-refs").length,
        unresolved: report.staleness.pages.filter(
          (page) => page.state === "unresolved-refs",
        ).length,
        unverified: report.staleness.pages.filter(
          (page) => page.state === "unverified-refs",
        ).length,
        nonPortable: report.portability.length,
        encoding: report.encodingIssues.length,
        pageHealth: report.pageHealth.length,
        hotUncovered: report.hotUncovered?.files.length ?? 0,
        ...(report.hotUncovered ? { hotDays: report.hotUncovered.days } : {}),
        orphans: report.orphans.length,
        dangling: report.dangling.length,
        uncataloged: report.uncataloged.length,
        duplicateIndexEntries: report.duplicateCatalogEntries.length,
        refs: refs.length,
        refsByMtime: refs.filter((ref) => ref.datedBy === "mtime").length,
        missingRefs: refs.filter((ref) => ref.state === "missing").length,
        unresolvedRefs: refs.filter((ref) => ref.state === "unresolved").length,
        unverifiedRefs: refs.filter((ref) => ref.state === "unverified").length,
        gitRepos: report.staleness.git.repos.length,
        gitMs: report.staleness.git.gitMs,
        gitFailed: report.staleness.git.failed,
        gitTruncated: report.staleness.git.truncated,
        gitCached: report.staleness.git.cached,
        gitSlow: report.staleness.git.slow,
        ...(report.focus
          ? {
              ...(report.focus.page ? { focusPage: report.focus.page } : {}),
              ...(report.focus.dir ? { focusDir: report.focus.dir } : {}),
              focusMatched: report.focus.matched,
            }
          : {}),
        ...(staleDays !== undefined ? { aging: aging.length } : {}),
      }

      if (config.logFindingIds) {
        const ids = new Set<string>()
        for (const page of report.staleness.pages) {
          if (page.state !== "fresh" && page.state !== "unknown") ids.add(page.id)
        }
        for (const id of report.emptyRefs) ids.add(id)
        for (const id of report.orphans) ids.add(id)
        for (const id of report.uncataloged) ids.add(id)
        for (const id of report.duplicateCatalogEntries) ids.add(id)
        for (const id of report.pagesMissingFrontmatter) ids.add(id)
        for (const issue of report.frontmatterIssues) ids.add(issue.id)
        for (const dangling of report.dangling) ids.add(dangling.fromId)
        for (const entry of report.portability) ids.add(entry.id)
        for (const entry of report.encodingIssues) ids.add(entry.id)
        for (const entry of report.pageHealth) ids.add(entry.id)
        metadata.findingIds = [...ids].sort().slice(0, 50)
        metadata.findingIdsTruncated = ids.size > 50
      }

      const wantJson = stringValue(input.format)?.toLowerCase() === "json"
      if (wantJson) {
        const json = lintReportToJson(report)
        if (staleDays !== undefined) {
          json.aging = {
            staleDays,
            pages: aging.map((page) => ({
              id: page.id,
              lastReviewed: page.lastReviewedRaw ?? null,
            })),
          }
        }
        return {
          content: JSON.stringify(json, null, 2),
          metadata: { ...metadata, format: "json" },
        }
      }

      return {
        content: output,
        metadata: { ...metadata, format: "markdown" },
      }
    },
  }
}

/** Create all wiki tools for a configured wiki and role. */
export function createWikiTools(config: WikiToolsConfig): ToolInfo[] {
  const tools: ToolInfo[] = [
    statusTool(config),
    graphTool(config),
    lintTool(config),
    searchTool(config),
    contextTool(config),
    logTool(config),
    helpTool(config),
  ]
  if ((config.writes ?? "auto") !== "off" && (config.role ?? "isolated") !== "reader") tools.push(ingestTool(config))
  return tools.map((tool) => withDebug(config, {
    ...tool,
    options: { codemode: false, ...tool.options },
  }))
}
