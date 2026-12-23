/** `wiki_ingest` and `wiki_log`: the capture side of the wiki workflow. */
import { existsSync } from "node:fs"
import { readFileSync } from "node:fs"
import * as path from "node:path"
import type { ToolInfo } from "../context.js"
import { getWikiGraph } from "../wiki/graph.js"
import {
  appendLogContent,
  writeWikiChanges,
  writeWikiPage,
  WikiWriteError,
} from "../wiki/write.js"
import {
  booleanValue,
  inputRecord,
  integerValue,
  noWiki,
  sourceResolver,
  stringArray,
  stringValue,
  toolError,
  writeAppendEnabled,
  type WikiToolsConfig,
} from "./common.js"

export const WIKI_INGEST_TOOL = "wiki_ingest"
export const WIKI_LOG_TOOL = "wiki_log"

function writeRefusal(config: WikiToolsConfig): ReturnType<typeof toolError> | undefined {
  if ((config.role ?? "isolated") === "reader") return toolError("This session is read-only; use wiki_search/wiki_context instead.")
  if ((config.writes ?? "auto") === "off") return toolError("Write tools are disabled by the plugin's `writes` option.")
  return undefined
}

function warningsLine(warnings: string[]): string {
  return warnings.length > 0 ? `\nWarnings:\n${warnings.map((warning) => `- ${warning}`).join("\n")}` : ""
}

function parseWriteMode(value: unknown): "upsert" | "create" | "replace" | "append" {
  return value === "create" || value === "replace" || value === "append" ? value : "upsert"
}

function parseLog(value: unknown): false | { op?: string; details?: string[] } | undefined {
  if (value === false) return false
  if (value === undefined) return undefined
  const record = inputRecord(value)
  return {
    op: stringValue(record.op),
    details: stringArray(record.details),
  }
}

export function ingestTool(config: WikiToolsConfig): ToolInfo {
  const tool: ToolInfo = {
    name: WIKI_INGEST_TOOL,
    description:
      `Create or update a page in \`${config.displayDir}\` and keep index.md and log.md consistent in one call. ` +
      "Use after a durable finding: decisions, gotchas, architecture, or a changed workflow. " +
      "Provide portable sourceRefs; the tool validates links and rejects encoding damage unless explicitly allowed. " +
      "Use `mode: append` with `appendTo` to add text to a named section; duplicate append blocks leave the page unchanged. " +
      "Use `linkFrom` to add a backlink from existing related pages in the same atomic write (fixes orphans). " +
      "Use dryRun to preview and expectedRev to avoid overwriting a concurrent edit.",
    input: {
      type: "object",
      properties: {
        page: { type: "string", description: "Page id such as concepts/cache-invalidation or entities/api." },
        mode: { type: "string", enum: ["upsert", "create", "replace", "append"], description: "Default upsert." },
        title: { type: "string", description: "Required on create; preserved on update when omitted." },
        summary: { type: "string", description: "One-line catalog summary; derived from the body when omitted." },
        tags: { type: "array", items: { type: "string" }, description: "Search tags." },
        sourceRefs: {
          type: "array",
          items: { type: "string" },
          description: "Portable refs such as workspace:src/foo.ts or wiki-manager:src/wiki/lint.ts.",
        },
        body: { type: "string", description: "Markdown body. Do not include frontmatter." },
        reviewed: {
          anyOf: [{ type: "boolean" }, { type: "string" }],
          description: "true sets today; a YYYY-MM-DD string is used as written; false preserves the old date.",
        },
        expectedRev: { type: "string", description: "Revision from wiki_search/wiki_context to detect conflicts." },
        log: {
          anyOf: [
            { type: "boolean" },
            {
              type: "object",
              properties: {
                op: { type: "string" },
                details: { type: "array", items: { type: "string" } },
              },
              additionalProperties: false,
            },
          ],
          description: "false skips the log; an object customizes op/details.",
        },
        dryRun: { type: "boolean", description: "Validate and report without writing." },
        allowDangling: { type: "boolean", description: "Allow links to pages that do not exist yet." },
        allowEncodingDamage: { type: "boolean", description: "Allow U+FFFD in the body (not recommended)." },
        appendTo: { type: "string", description: "Append mode: existing ##/### heading to insert the block at the end of." },
        linkFrom: {
          type: "array",
          items: { type: "string" },
          description: "Existing page ids (up to 5) to add a backlink to this page under ## Related in the same write.",
        },
        strictSourceRefs: { type: "boolean", description: "Error instead of warning when a sourceRef is missing or its root is unresolved." },
      },
      required: ["page"],
      additionalProperties: false,
    },
    async execute(input) {
      const refusal = writeRefusal(config)
      if (refusal) return refusal
      if (!existsSync(config.wikiDir)) return { content: noWiki(config.displayDir) }

      const args = inputRecord(input)
      const graph = getWikiGraph(config.wikiDir, { maxPages: config.maxPages })
      const knownPages = new Set(
        [...graph.pages.values()].filter((page) => page.isContent).map((page) => page.id),
      )
      const reviewed = typeof args.reviewed === "string"
        ? args.reviewed
        : booleanValue(args.reviewed)

      try {
        const result = writeWikiPage({
          wikiDir: config.wikiDir,
          page: stringValue(args.page) ?? "",
          mode: parseWriteMode(args.mode),
          title: stringValue(args.title),
          summary: stringValue(args.summary),
          tags: stringArray(args.tags),
          sourceRefs: stringArray(args.sourceRefs),
          body: typeof args.body === "string" ? args.body : undefined,
          reviewed,
          expectedRev: stringValue(args.expectedRev),
          log: parseLog(args.log),
          dryRun: booleanValue(args.dryRun) === true,
          allowDangling: booleanValue(args.allowDangling) === true,
          allowEncodingDamage: booleanValue(args.allowEncodingDamage) === true,
          appendTo: stringValue(args.appendTo),
          linkFrom: stringArray(args.linkFrom),
          strictSourceRefs:
            booleanValue(args.strictSourceRefs) ?? config.strictSourceRefs === true,
          knownPages,
          resolver: sourceResolver(config),
        })

        const after = getWikiGraph(config.wikiDir, { maxPages: config.maxPages })
        const contentPages = [...after.pages.values()].filter((page) => page.isContent).length
        const written = after.pages.get(result.page)
        if (!result.dryRun && written?.isContent && written.inbound.length === 0) {
          result.warnings.push(
            `"${result.page}" has no inbound wiki links; link it from a related page or it will be reported as an orphan.`,
          )
          result.warningKinds.orphan = (result.warningKinds.orphan ?? 0) + 1
        }
        const health = {
          pages: after.pageCount,
          contentPages,
          orphans: after.orphans.length,
          dangling: after.dangling.length,
          uncataloged: after.uncataloged.length,
        }
        const content = [
          `## Wiki ${result.dryRun ? "dry run" : "write"}`,
          `- page: \`${result.page}\``,
          `- action: ${result.action}`,
          `- rev: ${result.rev}${result.previousRev ? ` (previous ${result.previousRev})` : ""}`,
          `- bytes: ${result.bytes}`,
          `- index: ${result.index}`,
          `- log: ${result.log}`,
          result.dryRun ? "- no files changed" : undefined,
          result.backlinks.length > 0
            ? `- backlinks: ${result.backlinks.map((link) => `\`${link.page}\` (${link.action})`).join(", ")}`
            : undefined,
          warningsLine(result.warnings),
          result.suggestedLinks.length > 0
            ? `Related pages (link if useful): ${result.suggestedLinks.map((link) => `\`${link.page}\``).join(", ")}`
            : undefined,
          `- graph: ${health.pages} pages (${health.contentPages} content), ${health.orphans} orphan(s), ${health.dangling} dangling link(s), ${health.uncataloged} uncataloged`,
        ].filter((line): line is string => Boolean(line)).join("\n")

        return {
          content,
          metadata: {
            page: result.page,
            action: result.action,
            rev: result.rev,
            bytes: result.bytes,
            index: result.index,
            log: result.log,
            dryRun: result.dryRun,
            warnings: result.warnings.length,
            ...(Object.keys(result.warningKinds).length > 0
              ? { warningKinds: result.warningKinds }
              : {}),
            suggestions: result.suggestedLinks.length,
            ...(result.backlinks.length > 0
              ? {
                  backlinks: result.backlinks.length,
                  backlinksAdded: result.backlinks.filter((link) => link.action === "linked").length,
                }
              : {}),
            ...health,
          },
        }
      } catch (error) {
        if (error instanceof WikiWriteError) return toolError(error.message, { code: error.code })
        return toolError(`Wiki write failed: ${String(error)}`)
      }
    },
  }
  return tool
}

interface LogEntry {
  heading: string
  lines: string[]
}

function parseLogEntries(content: string): LogEntry[] {
  const entries: LogEntry[] = []
  let current: LogEntry | undefined
  for (const line of content.replace(/\r\n/g, "\n").replace(/\r/g, "\n").split("\n")) {
    if (/^##\s+\[/.test(line)) {
      if (current) entries.push(current)
      current = { heading: line.replace(/^##\s+/, ""), lines: [] }
    } else if (current && line.trim().length > 0) {
      current.lines.push(line.trim())
    }
  }
  if (current) entries.push(current)
  return entries
}

export function logTool(config: WikiToolsConfig): ToolInfo {
  const tool: ToolInfo = {
    name: WIKI_LOG_TOOL,
    description:
      `Read recent entries from \`${config.displayDir}/log.md\` or append a standalone typed entry. ` +
      "Use recent mode to avoid loading the whole timeline; append mode updates the log atomically.",
    input: {
      type: "object",
      properties: {
        action: { type: "string", enum: ["recent", "append"], description: "Default recent." },
        limit: { type: "integer", minimum: 1, maximum: 50, description: "Entries to return (default 10)." },
        query: { type: "string", description: "Filter headings and bullets by text." },
        op: { type: "string", description: "Filter by op, or the op for append." },
        title: { type: "string", description: "Entry title for append." },
        details: { type: "array", items: { type: "string" }, description: "Append bullets." },
      },
      additionalProperties: false,
    },
    async execute(input) {
      if (!existsSync(config.wikiDir)) return { content: noWiki(config.displayDir) }
      const args = inputRecord(input)
      const action = stringValue(args.action) === "append" ? "append" : "recent"
      const logPath = path.join(config.wikiDir, "log.md")

      if (action === "append") {
        const refusal = writeRefusal(config)
        if (refusal) return refusal
        if (!writeAppendEnabled(config)) return toolError("Log append is disabled for this session.")
        const title = stringValue(args.title)
        if (!title) return toolError("title is required for log append.")
        const op = stringValue(args.op) ?? "note"
        const details = stringArray(args.details) ?? []
        const content = existsSync(logPath) ? readFileSync(logPath, "utf-8") : ""
        const updated = appendLogContent(content, {
          date: new Date().toISOString().slice(0, 10),
          op,
          title,
          details,
        })
        writeWikiChanges(config.wikiDir, [{ path: logPath, content: updated }])
        return {
          content: `## Wiki log appended\n- [${new Date().toISOString().slice(0, 10)}] ${op} | ${title}`,
          metadata: { action: "append", details: details.length },
        }
      }

      const limit = Math.max(1, Math.min(50, integerValue(args.limit) ?? 10))
      const query = stringValue(args.query)?.toLowerCase()
      const op = stringValue(args.op)?.toLowerCase()
      if (!existsSync(logPath)) {
        return { content: "No log.md yet.", metadata: { action: "recent", entries: 0 } }
      }
      const entries = parseLogEntries(readFileSync(logPath, "utf-8"))
        .filter((entry) => !query || `${entry.heading}\n${entry.lines.join("\n")}`.toLowerCase().includes(query))
        .filter((entry) => !op || entry.heading.toLowerCase().includes(` ${op} |`))
        .slice(-limit)
      const text = entries.length > 0
        ? entries.map((entry) => `## ${entry.heading}\n${entry.lines.join("\n")}`).join("\n\n")
        : "No matching log entries."
      return {
        content: text,
        metadata: { action: "recent", entries: entries.length },
      }
    },
  }
  return tool
}

/** Exported for tests and for the `/wiki` command. */
export function logRecent(config: WikiToolsConfig, limit = 10): string[] {
  const logPath = path.join(config.wikiDir, "log.md")
  if (!existsSync(logPath)) return []
  return parseLogEntries(readFileSync(logPath, "utf-8")).slice(-limit).map((entry) => entry.heading)
}
