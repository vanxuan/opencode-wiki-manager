/** `wiki_search`: ranked page/section lookup by query, source path, and tags. */
import { existsSync } from "node:fs"
import type { ToolInfo } from "../context.js"
import { getWikiGraph } from "../wiki/graph.js"
import { normalizeRecordKind, WIKI_RECORD_KINDS } from "../wiki/records.js"
import { searchWiki, type WikiSearchHit } from "../wiki/search.js"
import {
  integerValue,
  noWiki,
  sourceResolver,
  stringArray,
  stringValue,
  inputRecord,
  type WikiToolsConfig,
} from "./common.js"

export const WIKI_SEARCH_TOOL = "wiki_search"

function formatHit(hit: WikiSearchHit, index: number): string {
  const lines = [
    `${index + 1}. \`${hit.page}\` - ${hit.title}`,
    `   why: ${hit.why.join("; ")}`,
  ]
  if (hit.section.length > 0) lines.push(`   section: ${hit.section}`)
  lines.push(`   kind: ${hit.kind} | score: ${hit.score} | reviewed: ${hit.lastReviewed ?? "unknown"}`)
  if (hit.sourceRefs.length > 0) lines.push(`   refs: ${hit.sourceRefs.join(", ")}`)
  if (hit.snippet.length > 0) lines.push(`   ${hit.snippet}`)
  return lines.join("\n")
}

export function searchTool(config: WikiToolsConfig): ToolInfo {
  const tool: ToolInfo = {
    name: WIKI_SEARCH_TOOL,
    description:
      `Find wiki records and sections at \`${config.displayDir}\` by query, source path, tag, or record kind. ` +
      "Kinds are knowledge (facts/decisions), skill (runbooks/procedures), and instruction (rules/constraints). " +
      "Path matches come from portable sourceRefs and rank above prose; results include kind, why, a short snippet, lastReviewed, and rev. " +
      "Use `wiki_context` when you need a task brief rather than a list.",
    input: {
      type: "object",
      properties: {
        query: { type: "string", description: "Words from the task, page title, or concept." },
        paths: {
          type: "array",
          items: { type: "string" },
          description: "Source files or directories about to be edited; matched against sourceRefs.",
        },
        tags: {
          type: "array",
          items: { type: "string" },
          description: "Require all of these tags (case-insensitive).",
        },
        kind: {
          type: "string",
          enum: [...WIKI_RECORD_KINDS],
          description: "Restrict results to one typed record kind.",
        },
        limit: { type: "integer", minimum: 1, maximum: 20, description: "Maximum page hits (default 6)." },
        format: { type: "string", enum: ["markdown", "json"], description: "Result format (default markdown)." },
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
      const limit = Math.max(1, Math.min(20, integerValue(args.limit) ?? 6))
      const format = stringValue(args.format) === "json" ? "json" : "markdown"

      if (!query && !paths?.length && !tags?.length && !kind) {
        return { content: "Provide at least one of: query, paths, tags, kind." }
      }

      let graphTrace: { cached: boolean; durationMs: number } | undefined
      const graph = getWikiGraph(config.wikiDir, {
        maxPages: config.maxPages,
        onTrace: (trace) => {
          graphTrace = trace
        },
      })
      const result = searchWiki(
        graph,
        { query, paths, tags, ...(kind ? { kind } : {}), limit },
        { resolver: sourceResolver(config), workspace: config.workspace },
      )
      const graphMeta = graphTrace
        ? { graphCached: graphTrace.cached, graphMs: graphTrace.durationMs }
        : {}

      if (format === "json") {
        return {
          content: JSON.stringify(result.hits, null, 2),
          metadata: {
            hits: result.hits.length,
            terms: result.terms.length,
            ...(kind ? { kind } : {}),
            ...graphMeta,
            ...(config.logFindingIds ? { pageIds: result.hits.map((hit) => hit.page) } : {}),
          },
        }
      }

      const body = result.hits.length > 0
        ? result.hits.map(formatHit).join("\n\n")
        : result.catalog
          ? kind
            ? `No ${kind} records found.`
            : "No content pages found."
          : "No page matched. Try a broader query, a source path, or `wiki_context`."
      return {
        content: `## Wiki search\n\n${body}`,
        metadata: {
          hits: result.hits.length,
          terms: result.terms.length,
          ...(kind ? { kind } : {}),
          ...graphMeta,
          ...(config.logFindingIds ? { pageIds: result.hits.map((hit) => hit.page) } : {}),
        },
      }
    },
  }
  return tool
}
