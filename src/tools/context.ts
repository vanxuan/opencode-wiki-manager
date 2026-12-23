/** `wiki_context`: token-budgeted task brief for the files and task at hand. */
import { existsSync } from "node:fs"
import type { ToolInfo } from "../context.js"
import { buildWikiBrief } from "../wiki/brief.js"
import { getWikiGraph } from "../wiki/graph.js"
import {
  integerValue,
  noWiki,
  sourceResolver,
  stringArray,
  stringValue,
  inputRecord,
  type WikiToolsConfig,
} from "./common.js"

export const WIKI_CONTEXT_TOOL = "wiki_context"

export function contextTool(config: WikiToolsConfig): ToolInfo {
  const tool: ToolInfo = {
    name: WIKI_CONTEXT_TOOL,
    description:
      `Build a small, task-oriented brief from \`${config.displayDir}\`. ` +
      "Call this before a non-trivial edit with the files you are about to touch and the task. " +
      "It returns relevant pages, useful sections, related links, coverage gaps, and lastReviewed dates; " +
      "set freshness:\"top\" to add git staleness for the top hits.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "The task or question." },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Source files or directories you are about to change.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Require all of these tags.",
        },
        budgetTokens: {
          type: "integer",
          minimum: 250,
          maximum: 8000,
          description: `Approximate token budget (default ${config.contextBudgetTokens ?? 1500}).`,
        },
        limit: { type: "integer", minimum: 1, maximum: 10, description: "Maximum pages in the brief (default 4)." },
        freshness: {
          type: "string",
          enum: ["none", "top"],
          description: "Run git staleness for the top pages (default none; slower).",
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      if (!existsSync(config.wikiDir)) return { content: noWiki(config.displayDir) }
      const args = inputRecord(input)
      const query = stringValue(args.query)
      const paths = stringArray(args.paths)
      const tags = stringArray(args.tags)
      const budgetTokens = Math.max(250, Math.min(8000, integerValue(args.budgetTokens) ?? config.contextBudgetTokens ?? 1500))
      const limit = Math.max(1, Math.min(10, integerValue(args.limit) ?? 4))
      const freshness = stringValue(args.freshness) === "top" ? "top" : "none"

      if (!query && !paths?.length && !tags?.length) {
        return { content: "Provide a query, paths, or tags for the brief." }
      }

      let graphTrace: { cached: boolean; durationMs: number } | undefined
      const graph = getWikiGraph(config.wikiDir, {
        maxPages: config.maxPages,
        onTrace: (trace) => {
          graphTrace = trace
        },
      })
      const brief = await buildWikiBrief({
        graph,
        displayDir: config.displayDir,
        workspace: config.workspace,
        resolver: sourceResolver(config),
        canonicalDir: config.canonicalWikiDir,
        query,
        paths,
        tags,
        budgetTokens,
        limit,
        freshness,
        ...(config.gitCache ? { gitCache: config.gitCache } : {}),
      })

      const missingPathSamples = brief.missingPaths
        .slice(0, 4)
        .map((value) => (value.length > 120 ? `${value.slice(0, 119)}…` : value))

      return {
        content: brief.text,
        metadata: {
          tokens: brief.tokens,
          hits: brief.hits.length,
          missingPaths: brief.missingPaths.length,
          ...(config.logFindingIds && missingPathSamples.length > 0
            ? { missingPathSamples }
            : {}),
          ...(brief.fallbackHits > 0 ? { fallbackHits: brief.fallbackHits } : {}),
          ...(graphTrace
            ? { graphCached: graphTrace.cached, graphMs: graphTrace.durationMs }
            : {}),
          freshness: brief.freshness,
          ...(brief.freshMs !== undefined ? { freshMs: brief.freshMs } : {}),
          ...(brief.freshGitMs !== undefined ? { freshGitMs: brief.freshGitMs } : {}),
          ...(brief.freshCached !== undefined ? { freshCached: brief.freshCached } : {}),
          ...(config.logFindingIds ? { pageIds: brief.hits.map((hit) => hit.page) } : {}),
        },
      }
    },
  }
  return tool
}
