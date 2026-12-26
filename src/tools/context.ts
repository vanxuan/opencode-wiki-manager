/** `wiki_context`: token-budgeted task brief for the files and task at hand. */
import { existsSync } from "node:fs"
import type { ToolInfo } from "../context.js"
import { buildWikiBrief } from "../wiki/brief.js"
import { getWikiGraph } from "../wiki/graph.js"
import { normalizeRecordKind, WIKI_RECORD_KINDS } from "../wiki/records.js"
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
      "It returns path-first records, useful sections, kind, sourceRefs, review age, related links, coverage gaps, and lastReviewed dates; " +
      "freshness:\"top\" (the default) adds git staleness for the top hits, and freshness:\"none\" skips it. " +
      "Use kind to focus on knowledge, skill, or instruction records.",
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
        kind: {
          type: "string",
          enum: [...WIKI_RECORD_KINDS],
          description: "Restrict the brief to one typed record kind (knowledge, skill, or instruction).",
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
          description: "Run git staleness for the top pages (default top; set none to skip the slower probe).",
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
      const rawKind = stringValue(args.kind)
      const kind = rawKind ? normalizeRecordKind(rawKind) : undefined
      if (rawKind && !kind) {
        return {
          content: `Unknown kind "${rawKind}". Use one of: ${WIKI_RECORD_KINDS.join(", ")}.`,
          metadata: { error: true },
        }
      }
      const budgetTokens = Math.max(250, Math.min(8000, integerValue(args.budgetTokens) ?? config.contextBudgetTokens ?? 1500))
      const limit = Math.max(1, Math.min(10, integerValue(args.limit) ?? 4))
      const freshness = stringValue(args.freshness) === "none" ? "none" : "top"

      if (!query && !paths?.length && !tags?.length && !kind) {
        return { content: "Provide a query, paths, tags, or kind for the brief." }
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
        ...(kind ? { kind } : {}),
        budgetTokens,
        limit,
        freshness,
        ...(config.gitCache ? { gitCache: config.gitCache } : {}),
      })

      if (config.coverageStore) {
        try {
          const requested = paths ?? []
          const covered = requested.filter((value) => !brief.missingPaths.includes(value))
          await config.coverageStore.record(brief.missingPaths, covered)
        } catch {
          // Coverage feedback is advisory; storage failures must not fail the tool.
        }
      }

      const missingPathSamples = brief.missingPaths
        .slice(0, 4)
        .map((value) => (value.length > 120 ? `${value.slice(0, 119)}…` : value))

      return {
        content: brief.text,
        metadata: {
          tokens: brief.tokens,
          budgetTokens,
          hits: brief.hits.length,
          ...(kind ? { kind } : {}),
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
