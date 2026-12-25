/** `wiki_ingest`, `wiki_delete`, and `wiki_log`: the capture side of the wiki workflow. */
import { existsSync } from "node:fs"
import type { ToolInfo } from "../context.js"
import { getWikiGraph } from "../wiki/graph.js"
import {
  createLogEntryFile,
  readLogEntries,
} from "../wiki/log.js"
import { WIKI_RECORD_KINDS } from "../wiki/records.js"
import {
  deleteWikiPage,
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
export const WIKI_DELETE_TOOL = "wiki_delete"
export const WIKI_LOG_TOOL = "wiki_log"

type WriteMode = "upsert" | "create" | "replace" | "append" | "update"

function writeRefusal(config: WikiToolsConfig): ReturnType<typeof toolError> | undefined {
  if ((config.role ?? "isolated") === "reader") return toolError("This session is read-only; use wiki_search/wiki_context instead.")
  if ((config.writes ?? "auto") === "off") return toolError("Write tools are disabled by the plugin's `writes` option.")
  return undefined
}

function warningsLine(warnings: string[]): string {
  return warnings.length > 0 ? `\nWarnings:\n${warnings.map((warning) => `- ${warning}`).join("\n")}` : ""
}

function parseWriteMode(value: unknown): WriteMode {
  return value === "create" || value === "replace" || value === "append" || value === "update"
    ? value
    : "upsert"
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

const KIND_DESCRIPTION =
  "Typed team record kind: knowledge (facts, decisions, invariants), skill (runbooks/procedures), or instruction (rules/constraints). Default knowledge; existing kind is preserved on update."

export function ingestTool(config: WikiToolsConfig): ToolInfo {
  const tool: ToolInfo = {
    name: WIKI_INGEST_TOOL,
    description:
      `Create or update a typed team record in \`${config.displayDir}\` as one self-contained markdown file. ` +
      "Use after a job to share what you learned: `kind: knowledge` for facts/decisions/gotchas, `kind: skill` for repeatable procedures/runbooks, `kind: instruction` for rules teammates must follow. " +
      "Provide a one-line `summary` (persisted in frontmatter and used by the derived catalog), portable `sourceRefs`, and a concise body. " +
      "Modes: `upsert` (default), `create`, `update` (metadata-only or body), `replace`, `append` with `appendTo`; duplicate append blocks leave the record unchanged. " +
      "It never rewrites shared `index.md` or `log.md`: each log entry is a separate immutable file under `log/`, so branches merge cleanly. " +
      "Use `linkFrom` to add backlinks from existing related records, `dryRun` to preview, `expectedRev` to avoid overwriting a concurrent edit, and `wiki_delete` to remove obsolete records.",
    input: {
      type: "object",
      properties: {
        page: { type: "string", description: "Record id such as concepts/cache-invalidation, skills/deploy, or instructions/review-rules." },
        mode: {
          type: "string",
          enum: ["upsert", "create", "update", "replace", "append"],
          description: "Default upsert. `update` requires an existing record and preserves omitted fields.",
        },
        kind: { type: "string", enum: [...WIKI_RECORD_KINDS], description: KIND_DESCRIPTION },
        title: { type: "string", description: "Required on create; preserved on update when omitted." },
        summary: { type: "string", description: "One-line catalog summary persisted in frontmatter; derived from the body when omitted." },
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
          description: "false skips the log; an object customizes op/details. Entries are immutable files under log/.",
        },
        dryRun: { type: "boolean", description: "Validate and report without writing." },
        allowDangling: { type: "boolean", description: "Allow links to records that do not exist yet." },
        allowEncodingDamage: { type: "boolean", description: "Allow U+FFFD in the body (not recommended)." },
        appendTo: { type: "string", description: "Append mode: existing ##/### heading to insert the block at the end of." },
        linkFrom: {
          type: "array",
          items: { type: "string" },
          description: "Existing record ids (up to 5) to add a backlink to this record under ## Related in the same write.",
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
          kind: stringValue(args.kind),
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
            `"${result.page}" has no inbound wiki links; link it from a related record or it will be reported as an orphan.`,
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
          `- kind: ${result.kind}`,
          `- summary: ${result.summary}`,
          `- rev: ${result.rev}${result.previousRev ? ` (previous ${result.previousRev})` : ""}`,
          `- bytes: ${result.bytes}`,
          `- log: ${result.log}${result.logEntry ? ` (\`${result.logEntry}\`)` : ""}`,
          result.dryRun ? "- no files changed" : undefined,
          result.backlinks.length > 0
            ? `- backlinks: ${result.backlinks.map((link) => `\`${link.page}\` (${link.action})`).join(", ")}`
            : undefined,
          warningsLine(result.warnings),
          result.suggestedLinks.length > 0
            ? `Related records (link if useful): ${result.suggestedLinks.map((link) => `\`${link.page}\``).join(", ")}`
            : undefined,
          `- graph: ${health.pages} pages (${health.contentPages} content), ${health.orphans} orphan(s), ${health.dangling} dangling link(s), ${health.uncataloged} uncataloged`,
        ].filter((line): line is string => Boolean(line)).join("\n")

        return {
          content,
          metadata: {
            page: result.page,
            action: result.action,
            kind: result.kind,
            rev: result.rev,
            bytes: result.bytes,
            log: result.log,
            ...(result.logEntry ? { logEntry: result.logEntry } : {}),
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

export function deleteTool(config: WikiToolsConfig): ToolInfo {
  const tool: ToolInfo = {
    name: WIKI_DELETE_TOOL,
    description:
      `Delete one record from \`${config.displayDir}\`. ` +
      "Revision-aware via `expectedRev`; `dryRun` previews and reports inbound links that would become dangling. " +
      "Never rewrites shared `index.md` or `log.md`; the deletion is recorded as a separate immutable file under `log/` (skip with `log: false`).",
    input: {
      type: "object",
      properties: {
        page: { type: "string", description: "Record id to delete (for example concepts/obsolete or skills/old-runbook)." },
        expectedRev: { type: "string", description: "Revision from wiki_search/wiki_context to detect conflicts." },
        dryRun: { type: "boolean", description: "Validate and report without deleting." },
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
      },
      required: ["page"],
      additionalProperties: false,
    },
    async execute(input) {
      const refusal = writeRefusal(config)
      if (refusal) return refusal
      if (!existsSync(config.wikiDir)) return { content: noWiki(config.displayDir) }
      const args = inputRecord(input)
      try {
        const result = deleteWikiPage({
          wikiDir: config.wikiDir,
          page: stringValue(args.page) ?? "",
          expectedRev: stringValue(args.expectedRev),
          dryRun: booleanValue(args.dryRun) === true,
          log: parseLog(args.log),
        })
        const content = [
          `## Wiki ${result.dryRun ? "delete dry run" : "delete"}`,
          `- page: \`${result.page}\``,
          `- action: ${result.action}`,
          `- kind: ${result.kind}`,
          `- rev: ${result.rev}`,
          `- bytes: ${result.bytes}`,
          `- log: ${result.log}${result.logEntry ? ` (\`${result.logEntry}\`)` : ""}`,
          result.inboundLinks.length > 0
            ? `- inbound links: ${result.inboundLinks.slice(0, 8).map((id) => `\`${id}\``).join(", ")}${result.inboundLinks.length > 8 ? ` (+${result.inboundLinks.length - 8} more)` : ""}`
            : undefined,
          result.dryRun ? "- no files changed" : undefined,
          warningsLine(result.warnings),
        ].filter((line): line is string => Boolean(line)).join("\n")
        return {
          content,
          metadata: {
            page: result.page,
            action: result.action,
            kind: result.kind,
            rev: result.rev,
            bytes: result.bytes,
            log: result.log,
            ...(result.logEntry ? { logEntry: result.logEntry } : {}),
            dryRun: result.dryRun,
            inboundLinks: result.inboundLinks.length,
            warnings: result.warnings.length,
            ...(Object.keys(result.warningKinds).length > 0
              ? { warningKinds: result.warningKinds }
              : {}),
          },
        }
      } catch (error) {
        if (error instanceof WikiWriteError) return toolError(error.message, { code: error.code })
        return toolError(`Wiki delete failed: ${String(error)}`)
      }
    },
  }
  return tool
}

export function logTool(config: WikiToolsConfig): ToolInfo {
  const tool: ToolInfo = {
    name: WIKI_LOG_TOOL,
    description:
      `Read recent history or append a standalone typed entry for \`${config.displayDir}\`. ` +
      "Reads legacy `log.md` plus immutable single-entry files under `log/`. `append` creates a new entry file and never edits shared `log.md`, so parallel branches merge cleanly. " +
      "Use recent mode to avoid loading the whole timeline.",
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

      if (action === "append") {
        const refusal = writeRefusal(config)
        if (refusal) return refusal
        if (!writeAppendEnabled(config)) return toolError("Log append is disabled for this session.")
        const title = stringValue(args.title)
        if (!title) return toolError("title is required for log append.")
        const today = new Date().toISOString().slice(0, 10)
        const op = stringValue(args.op) ?? "note"
        const details = stringArray(args.details) ?? []
        const file = createLogEntryFile(config.wikiDir, { date: today, op, title, details })
        writeWikiChanges(config.wikiDir, [{ path: file.path, content: file.content }])
        return {
          content: `## Wiki log appended\n- ${file.heading}\n- entry: \`${file.relativePath}\``,
          metadata: { action: "append", details: details.length, entry: file.relativePath },
        }
      }

      const limit = Math.max(1, Math.min(50, integerValue(args.limit) ?? 10))
      const query = stringValue(args.query)?.toLowerCase()
      const op = stringValue(args.op)?.toLowerCase()
      const allEntries = readLogEntries(config.wikiDir)
      const entries = allEntries
        .filter((entry) => !query || `${entry.heading}\n${entry.details.join("\n")}`.toLowerCase().includes(query))
        .filter(
          (entry) =>
            !op ||
            entry.op.toLowerCase() === op ||
            entry.heading.toLowerCase().includes(` ${op} |`),
        )
        .slice(-limit)
      const text = entries.length > 0
        ? entries
            .map((entry) => `## ${entry.heading}${entry.details.length > 0 ? `\n${entry.details.join("\n")}` : ""}`)
            .join("\n\n")
        : allEntries.length === 0
          ? "No log entries yet."
          : "No matching log entries."
      return {
        content: text,
        metadata: { action: "recent", entries: entries.length, total: allEntries.length },
      }
    },
  }
  return tool
}

/** Exported for tests and for the `/wiki` command. */
export function logRecent(config: WikiToolsConfig, limit = 10): string[] {
  return readLogEntries(config.wikiDir)
    .slice(-limit)
    .map((entry) => `## ${entry.heading}`)
}
