/** Shared configuration and small helpers for wiki tool wrappers. */
import type { ToolInfo } from "../context.js"
import type { CoverageStore } from "../wiki/coverage.js"
import type { GitWalkCache } from "../wiki/git.js"
import type { WikiRole } from "../wiki/prompt.js"
import type { Logger, WikiWriteMode } from "../types.js"
import { createSourceResolver } from "../wiki/source-refs.js"

export interface WikiToolsConfig {
  /** Absolute wiki root. */
  wikiDir: string
  /** Current checkout (worktree or canonical), used for relative refs and display. */
  workspace: string
  /** Canonical checkout, used for `canonical:` and sibling source roots. */
  canonical?: string
  /** Absolute wiki root of the canonical checkout, for worktree comparison. */
  canonicalWikiDir?: string
  /** Relative path shown for the canonical wiki. */
  canonicalDisplayDir?: string
  /** Relative path shown to the agent. */
  displayDir: string
  /** Page cap for graph and lint scans. */
  maxPages: number
  /** Resolved role for write policy and prompt text (default isolated). */
  role?: WikiRole
  /** Write-tool registration and append policy (default auto). */
  writes?: WikiWriteMode
  /** Default token budget for `wiki_context` (default 1500). */
  contextBudgetTokens?: number
  /** Explicit logical root map for portable `sourceRefs`. */
  sourceRoots?: Record<string, string>
  /** Error on missing/unresolved sourceRefs instead of warning. */
  strictSourceRefs?: boolean
  /** Include finding page ids (not page text) in tool log lines. */
  logFindingIds?: boolean
  /** Durable history-walk cache shared by lint and freshness probes. */
  gitCache?: GitWalkCache
  /** Durable coverage-gap backlog written by `wiki_context` and shown by `wiki_status`. */
  coverageStore?: CoverageStore
  /** Optional debug sink for tool timing and result summaries. */
  logger?: Logger
}

export function inputRecord(input: unknown): Record<string, unknown> {
  return input !== null && typeof input === "object" && !Array.isArray(input)
    ? (input as Record<string, unknown>)
    : {}
}

export function stringValue(value: unknown): string | undefined {
  return typeof value === "string" && value.trim().length > 0 ? value.trim() : undefined
}

export function integerValue(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) ? value : undefined
}

export function booleanValue(value: unknown): boolean | undefined {
  return typeof value === "boolean" ? value : undefined
}

export function stringArray(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined
  return value.filter((item): item is string => typeof item === "string" && item.trim().length > 0).map((item) => item.trim())
}

export function noWiki(displayDir: string): string {
  return `No wiki at \`${displayDir}\`. Run \`/wiki seed\` to generate the initial pages.`
}

/** Resolver shared by search, brief, and write validation. */
export function sourceResolver(config: WikiToolsConfig) {
  return createSourceResolver({
    workspace: config.workspace,
    canonical: config.canonical ?? config.workspace,
    roots: config.sourceRoots,
  })
}

/** Whether `wiki_ingest` may be registered in this session. */
export function writeToolsEnabled(config: WikiToolsConfig): boolean {
  return (config.writes ?? "auto") !== "off" && (config.role ?? "isolated") !== "reader"
}

/** Whether `wiki_log` append may run; recent reads stay available. */
export function writeAppendEnabled(config: WikiToolsConfig): boolean {
  return writeToolsEnabled(config)
}

/** Tool error result with a machine-readable reason; no page text. */
export function toolError(message: string, metadata: Record<string, unknown> = {}) {
  return {
    content: message,
    metadata: { ...metadata, error: true },
  }
}

/** Wrap a tool with one debug summary per call; no-op when logging is disabled. */
export function withDebug(config: WikiToolsConfig, tool: ToolInfo): ToolInfo {
  const logger = config.logger
  if (!logger) return tool

  return {
    ...tool,
    async execute(input, context) {
      const startedAt = Date.now()
      try {
        const result = await tool.execute(input, context)
        const metadata =
          result !== null && typeof result === "object" && "metadata" in result
            ? ((result as { metadata?: Record<string, unknown> }).metadata ?? {})
            : {}
        const content =
          result !== null && typeof result === "object" && "content" in result
            ? (result as { content?: unknown }).content
            : undefined
        const errorMessage =
          metadata.error === true && typeof content === "string" && content.length > 0
            ? content.length > 160
              ? `${content.slice(0, 159)}...`
              : content
            : undefined
        logger.debug("tool", {
          tool: tool.name,
          sessionID: context.sessionID,
          durationMs: Date.now() - startedAt,
          ...(errorMessage !== undefined ? { errorMessage } : {}),
          ...metadata,
        })
        return result
      } catch (error) {
        // A thrown tool failure is not ordinary debug noise: warn keeps it in
        // the log at the default error/info levels used in production.
        logger.warn("tool failed", {
          tool: tool.name,
          sessionID: context.sessionID,
          durationMs: Date.now() - startedAt,
          error: String(error),
        })
        throw error
      }
    },
  }
}
