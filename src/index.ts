import { randomUUID } from "node:crypto"
import { existsSync } from "node:fs"
import { Plugin } from "@opencode/plugin"
import {
  isCanonicalLocation,
  type CommandEditor,
  type CommandInvocation,
  type PluginContext,
  type SessionContextInput,
  type ToolRegistration,
} from "./context.js"
import { compositeLogger, consoleLogger, fileLogger, flushLogs, withContext } from "./logger.js"
import { logProjectSettings, mergeProjectOptions, readProjectSettings } from "./settings.js"
import type { WikiRoleOption } from "./types.js"
import { PLUGIN_VERSION } from "./version.js"
import { createWikiTools } from "./wiki-tools.js"
import { buildWikiBrief } from "./wiki/brief.js"
import { createCoverageStore } from "./wiki/coverage.js"
import { buildWikiDigest } from "./wiki/digest.js"
import { createGitWalkCache } from "./wiki/git.js"
import { getWikiGraph } from "./wiki/graph.js"
import { buildWikiHelp, type WikiHelpTopic } from "./wiki/help.js"
import { lintWiki } from "./wiki/lint.js"
import { compareWikiContent } from "./wiki/sync.js"
import {
  buildWikiCommandInstructions,
  buildWikiSystemPrompt,
  parseWikiAction,
  parseWikiPageArgument,
  parseWikiQueryArgument,
  type WikiRole,
} from "./wiki/prompt.js"
import { searchWiki } from "./wiki/search.js"
import {
  displayWikiDirectory,
  inspectWiki,
  isUnsafeWikiDirectory,
  isWikiOutsideWorkspace,
  resolveWikiDirectory,
} from "./wiki/status.js"
import { createSourceResolver } from "./wiki/source-refs.js"

export { compositeLogger, consoleLogger, fileLogger, flushLogs, silentLogger, withContext } from "./logger.js"
export { DEFAULT_OPTIONS, parseOptions } from "./options.js"
export type { LogLevel, Logger, Options, WikiProtocol, WikiRoleOption } from "./types.js"
export { PLUGIN_VERSION } from "./version.js"
export { createWikiTools, WIKI_GRAPH_TOOL, WIKI_LINT_TOOL, WIKI_STATUS_TOOL } from "./wiki-tools.js"
export { buildWikiDigest } from "./wiki/digest.js"
export { buildWikiBrief } from "./wiki/brief.js"
export {
  createLogEntryFile,
  latestLogHeading,
  readLogEntries,
  type WikiLogEntry,
} from "./wiki/log.js"
export {
  DEFAULT_RECORD_KIND,
  normalizeRecordKind,
  WIKI_RECORD_KINDS,
  type WikiRecordKind,
} from "./wiki/records.js"
export {
  deleteWikiPage,
  writeWikiPage,
  type WikiDeleteResult,
  type WikiWriteResult,
} from "./wiki/write.js"
export { analyzePageHealth, PAGE_H2_WARN_COUNT, PAGE_SIZE_WARN_BYTES } from "./wiki/page-health.js"
export {
  buildWikiGraph,
  findPage,
  getWikiGraph,
  graphNeighbors,
  type WikiGraph,
  type WikiPageNode,
} from "./wiki/graph.js"
export { formatLintReport, lintWiki, type WikiLintReport } from "./wiki/lint.js"
export {
  buildWikiSystemPrompt,
  parseWikiAction,
  type WikiAction,
  type WikiRole,
} from "./wiki/prompt.js"
export {
  computeStaleness,
  formatPageStaleness,
  stalenessCounts,
  type PageStaleness,
} from "./wiki/staleness.js"
export {
  displayWikiDirectory,
  formatWikiStatus,
  inspectWiki,
  isUnsafeWikiDirectory,
  isWikiOutsideWorkspace,
  resolveWikiDirectory,
  type WikiStatusReport,
} from "./wiki/status.js"

/**
 * Resolve the effective write policy shown to the model.
 *
 * An external wiki is shared across checkouts, so worktree isolation does not
 * apply to its files. `auto` and an explicit `isolated` therefore fall back to
 * the shared-external policy when the wiki root is outside the checkout.
 */
export function resolveWikiRole(
  option: WikiRoleOption,
  canonical: boolean,
  external = false,
): WikiRole {
  if (option === "auto") {
    if (external) return "external"
    return canonical ? "shared" : "isolated"
  }
  if (option === "isolated" && external) return "external"
  return option
}

export default Plugin.define({
  id: "wiki-manager",

  async setup(rawCtx) {
    const startedAt = Date.now()
    const ctx = rawCtx as unknown as PluginContext
    const workspace = ctx.location.directory
    const projectID = ctx.location.project.id
    const canonicalDirectory = ctx.location.project.canonical
    const setupId = `${process.pid.toString(36)}-${randomUUID().slice(0, 8)}`

    // Read settings first, then build the logger from the merged options. The
    // settings file may be the only place that defines logFile/logLevel, so
    // reporting it before this point would lose the line it configures.
    const settings = await readProjectSettings(canonicalDirectory)
    const options = mergeProjectOptions(ctx.options, settings.value)
    const baseLogger = options.logFile
      ? compositeLogger(
          consoleLogger(options.logLevel),
          fileLogger(options.logLevel, options.logFile, options.logMaxBytes ?? 0),
        )
      : consoleLogger(options.logLevel)

    const configuredWikiDir = resolveWikiDirectory(options.directory, workspace)
    const unsafeWorkspace = isUnsafeWikiDirectory(configuredWikiDir, workspace)
    const unsafeCanonical =
      canonicalDirectory !== workspace &&
      isUnsafeWikiDirectory(configuredWikiDir, canonicalDirectory)
    const wikiDir = configuredWikiDir
    const displayDir = displayWikiDirectory(wikiDir, workspace)
    const canonical = isCanonicalLocation(ctx)
    const external = isWikiOutsideWorkspace(wikiDir, workspace)
    const role = resolveWikiRole(options.role, canonical, external)
    const logger = withContext(baseLogger, { workspace, projectID, role, setupId, version: PLUGIN_VERSION })

    logProjectSettings(logger, settings)

    if (!options.enabled) {
      logger.info("disabled by options")
      return
    }
    if (unsafeWorkspace || unsafeCanonical) {
      logger.warn("disabled: configured directory would scan a checkout or an ancestor", {
        wikiDir,
        workspace,
        canonical: canonicalDirectory,
      })
      return
    }

    const sourceRoots = options.sourceRoots
    const canonicalWikiDir =
      canonicalDirectory !== workspace
        ? resolveWikiDirectory(options.directory, canonicalDirectory)
        : undefined
    const canonicalDisplayDir = canonicalWikiDir
      ? displayWikiDirectory(canonicalWikiDir, canonicalDirectory)
      : undefined
    const resolver = createSourceResolver({
      workspace,
      canonical: canonicalDirectory,
      ...(sourceRoots ? { roots: sourceRoots } : {}),
    })
    // Durable history-walk cache: the in-process cache dies on every reload,
    // and cold git walks dominate a large wiki's first lint.
    const gitCache = createGitWalkCache(ctx.storage)
    const coverageStore = createCoverageStore(ctx.storage, workspace)
    const config = {
      wikiDir,
      workspace,
      canonical: canonicalDirectory,
      ...(canonicalWikiDir ? { canonicalWikiDir } : {}),
      ...(canonicalDisplayDir ? { canonicalDisplayDir } : {}),
      displayDir,
      maxPages: options.maxPages,
      role,
      writes: options.writes,
      contextBudgetTokens: options.contextBudgetTokens,
      logger,
      ...(gitCache ? { gitCache } : {}),
      ...(coverageStore ? { coverageStore } : {}),
      ...(sourceRoots ? { sourceRoots } : {}),
      ...(options.strictSourceRefs !== undefined ? { strictSourceRefs: options.strictSourceRefs } : {}),
      ...(options.logFindingIds ? { logFindingIds: true } : {}),
    }
    const wikiTools = options.tools ? createWikiTools(config) : []

    logger.debug("resolved", {
      version: PLUGIN_VERSION,
      settings: { path: settings.path, loaded: settings.value !== undefined },
      workspace,
      canonical: canonicalDirectory,
      wikiDir,
      displayDir,
      wikiExternal: external,
      role,
      roleOption: options.role,
      gitCache: Boolean(gitCache),
      tools: options.tools,
      maxPages: options.maxPages,
      protocol: options.protocol,
      writes: options.writes,
      contextBudgetTokens: options.contextBudgetTokens,
      injectSubagents: options.injectSubagents,
      injectDigest: options.injectDigest,
      captureNudge: options.captureNudge,
      logFindingIds: options.logFindingIds,
      ...(options.logMaxBytes ? { logMaxBytes: options.logMaxBytes } : {}),
      wikiExists: existsSync(wikiDir),
      roots: resolver.knownRoots(),
      configuredRoots: sourceRoots ? Object.keys(sourceRoots) : [],
    })

    const registrations: ToolRegistration[] = []
    let stopped = false
    const disposeAll = async (): Promise<void> => {
      for (const registration of registrations.reverse()) {
        try {
          await registration.dispose()
        } catch (error) {
          logger.error("failed to dispose registration", { error: String(error) })
        }
      }
    }
    const stop = async (reason?: string): Promise<void> => {
      if (stopped) return
      stopped = true
      logger.debug("disabled", {
        version: PLUGIN_VERSION,
        registrations: registrations.length,
        lifetimeMs: Date.now() - startedAt,
        ...(reason ? { reason } : {}),
      })
      await disposeAll()
      await flushLogs()
    }

    try {
      // Both prompts are built once; the hook selects by existence so a wiki
      // seeded mid-session starts getting the full protocol without a reload.
      const roots = resolver.knownRoots()
      const promptInput = {
        displayDir,
        tools: options.tools,
        role,
        roots,
        protocol: options.protocol,
        ...(options.systemPrompt ? { custom: options.systemPrompt } : {}),
      }
      const fullPrompt = buildWikiSystemPrompt({ ...promptInput, wikiExists: true })
      const missingPrompt = buildWikiSystemPrompt({ ...promptInput, wikiExists: false })
      // Built at most once per setup so every request in the session sees the
      // same digest text (cache-friendly). An empty digest is not cached, so a
      // wiki seeded after setup starts getting one on its next context hook.
      let digestCache: string | undefined
      const getDigest = (): string => {
        if (!options.injectDigest) return ""
        if (digestCache === undefined) {
          const built = buildWikiDigest({
            graph: getWikiGraph(wikiDir, { maxPages: options.maxPages }),
          })
          if (built.length > 0) digestCache = built
          return built
        }
        return digestCache
      }
      const loggedSessions = new Set<string>()
      const skippedSessions = new Set<string>()
      const childSessions = new Map<string, boolean>()

      async function isChildSession(sessionID: string): Promise<boolean> {
        if (options.injectSubagents) return false
        const cached = childSessions.get(sessionID)
        if (cached !== undefined) return cached
        let child = false
        if (ctx.session.get) {
          try {
            const info = await ctx.session.get({ sessionID })
            child = Boolean(info?.parentID)
          } catch {
            // A host lookup failure must not suppress the protocol.
            child = false
          }
        }
        childSessions.set(sessionID, child)
        return child
      }

      registrations.push(
        await ctx.session.hook("context", async (event: SessionContextInput) => {
          if (await isChildSession(event.sessionID)) {
            if (!skippedSessions.has(event.sessionID)) {
              skippedSessions.add(event.sessionID)
              logger.debug("context hook skipped", {
                sessionID: event.sessionID,
                reason: "subagent",
              })
            }
            return
          }

          const wikiExists = existsSync(wikiDir)
          const digest = wikiExists ? getDigest() : ""
          const basePrompt = wikiExists ? fullPrompt : missingPrompt
          const systemPrompt = digest ? `${basePrompt}\n\n${digest}` : basePrompt
          // One line per session is enough to see which session has the wiki;
          // logging every request drowns the file in identical lines.
          if (!loggedSessions.has(event.sessionID)) {
            loggedSessions.add(event.sessionID)
            logger.debug("context hook", {
              sessionID: event.sessionID,
              role,
              wiki: displayDir,
              wikiExists,
              protocol: options.protocol,
              promptChars: systemPrompt.length,
              digestChars: digest.length,
              roots: roots.length,
            })
          }
          event.system.push({ type: "text", text: systemPrompt })
        }),
      )

      const captureNudgeEnabled =
        options.captureNudge &&
        options.tools &&
        options.writes !== "off" &&
        role !== "reader"
      if (captureNudgeEnabled) {
        const pending = new Set<string>()
        const mutatingTools = new Set([
          "edit",
          "write",
          "patch",
          "apply_patch",
          "multiedit",
          "shell",
          "bash",
          "execute",
          "codemode",
        ])
        if (typeof ctx.tool.hook === "function") {
          try {
            registrations.push(
              await ctx.tool.hook("execute.after", async (event) => {
                try {
                  if (!event || typeof event.sessionID !== "string") return
                  if (event.status !== "completed") return
                  if (event.tool === "wiki_ingest" || event.tool === "wiki_delete") {
                    const result = event.result as { metadata?: { dryRun?: unknown } } | undefined
                    if (result?.metadata?.dryRun === true) return
                    pending.delete(event.sessionID)
                    return
                  }
                  if (mutatingTools.has(event.tool)) pending.add(event.sessionID)
                } catch {
                  // Bookkeeping must never affect tool execution.
                }
              }),
            )
          } catch (error) {
            logger.debug("capture nudge tool hook unavailable", { error: String(error) })
          }
        }
        try {
          registrations.push(
            await ctx.session.hook("experimental.idle", async (event) => {
              try {
                if (!event || typeof event.sessionID !== "string") return
                if ((event.background?.length ?? 0) > 0) return
                if (!pending.has(event.sessionID)) return
                pending.delete(event.sessionID)
                if (!ctx.session.synthetic) return
                if (await isChildSession(event.sessionID)) return
                await ctx.session.synthetic({
                  sessionID: event.sessionID,
                  text:
                    "You changed files in this session. If you learned something teammates should reuse, " +
                    "share it with `wiki_ingest`: choose `kind` knowledge (facts/decisions/gotchas), skill " +
                    "(runbooks/procedures), or instruction (rules/constraints), with a `summary` and portable " +
                    "`sourceRefs`; update obsolete records with `wiki_ingest` or remove them with `wiki_delete`. " +
                    "Otherwise ignore this reminder.",
                  description: "wiki capture reminder",
                })
                logger.debug("capture nudge", { sessionID: event.sessionID })
              } catch (error) {
                logger.debug("capture nudge failed", { error: String(error) })
              }
            }),
          )
        } catch (error) {
          logger.debug("capture nudge idle hook unavailable", { error: String(error) })
        }
      }

      if (options.tools) {
        for (const tool of wikiTools) {
          registrations.push(
            await ctx.tool.transform((editor) => {
              editor.add(tool)
            }),
          )
        }
      }

      registrations.push(
        await ctx.command.transform((editor: CommandEditor) => {
          editor.add({
            name: "wiki",
            description:
              "Show wiki status, lint or review typed records, sync a worktree wiki with canonical, or seed it from existing project sources",
            async execute(input: CommandInvocation) {
              const startedAt = Date.now()
              const action = parseWikiAction(input.prompt.text)
              const page = action === "review" ? parseWikiPageArgument(input.prompt.text) : undefined
              const query =
                action === "find" || action === "context" || action === "help"
                  ? parseWikiQueryArgument(input.prompt.text)
                  : undefined
              const status =
                action === "status" ? inspectWiki(wikiDir, options.maxPages) : undefined
              const lintOptions = {
                maxPages: options.maxPages,
                ...(canonicalDirectory ? { canonical: canonicalDirectory } : {}),
                ...(sourceRoots ? { sourceRoots } : {}),
                ...(gitCache ? { gitCache } : {}),
                onWarn: (message: string, details?: Record<string, unknown>) =>
                  logger.warn(message, details),
              }
              const lint =
                action === "lint" && !options.tools
                  ? await lintWiki(wikiDir, workspace, lintOptions)
                  : undefined
              const review =
                action === "review" && page
                  ? await lintWiki(wikiDir, workspace, { ...lintOptions, page })
                  : undefined

              let searchText: string | undefined
              let briefText: string | undefined
              let helpText: string | undefined
              let syncText: string | undefined
              let syncComparison: ReturnType<typeof compareWikiContent> | undefined
              if (action === "sync") {
                if (!canonicalWikiDir) {
                  syncText = "The current checkout is canonical."
                } else {
                  syncComparison = compareWikiContent(wikiDir, canonicalWikiDir, options.maxPages)
                  syncText = syncComparison.enabled
                    ? `${syncComparison.same} same | ${syncComparison.localOnly.length} local-only | ${syncComparison.canonicalOnly.length} canonical-only | ${syncComparison.diverged.length} diverged${syncComparison.truncated ? " (lists capped)" : ""}`
                    : syncComparison.reason ?? "No canonical wiki is available to compare."
                }
              }
              if ((action === "find" || action === "context") && query) {
                const graph = getWikiGraph(wikiDir, { maxPages: options.maxPages })
                if (action === "find") {
                  const found = searchWiki(
                    graph,
                    { query, limit: 6 },
                    { resolver, workspace },
                  )
                  searchText = found.hits.length > 0
                    ? found.hits.map((hit, index) =>
                        `${index + 1}. \`${hit.page}\` - ${hit.title}\n   ${hit.why.join("; ")}\n   ${hit.snippet}`,
                      ).join("\n\n")
                    : "No page matched."
                } else {
                  briefText = (await buildWikiBrief({
                    graph,
                    displayDir,
                    workspace,
                    resolver,
                    canonicalDir: canonicalWikiDir,
                    query,
                    budgetTokens: options.contextBudgetTokens,
                    limit: 4,
                    freshness: "none",
                    ...(gitCache ? { gitCache } : {}),
                  })).text
                }
              }
              if (action === "help") {
                const topic = (query && ["overview", "protocol", "search", "ingest", "health", "roles", "worktree"].includes(query)
                  ? query
                  : "overview") as WikiHelpTopic
                helpText = buildWikiHelp(topic, {
                  displayDir,
                  role,
                  tools: options.tools,
                  roots: [],
                  protocol: options.protocol,
                })
              }

              const text = buildWikiCommandInstructions({
                action,
                displayDir,
                tools: options.tools,
                role,
                ...(status ? { status } : {}),
                ...(lint ? { lint } : {}),
                ...(page ? { page } : {}),
                ...(review ? { review } : {}),
                ...(query ? { query } : {}),
                ...(searchText ? { searchText } : {}),
                ...(briefText ? { briefText } : {}),
                ...(helpText ? { helpText } : {}),
                ...(syncText ? { syncText } : {}),
              })

              logger.debug("command", {
                action,
                sessionID: input.sessionID,
                tools: options.tools,
                role,
                durationMs: Date.now() - startedAt,
                ...(page ? { page } : {}),
                ...(status
                  ? {
                      pages: status.pageCount,
                      contentPages: status.contentPages,
                      truncated: status.truncated,
                    }
                  : {}),
                ...(lint ? { findings: lint.findingCount, lintPages: lint.pageCount } : {}),
                ...(review
                  ? {
                      reviewPages: review.pageCount,
                      reviewMatched: review.focus?.matched,
                      reviewFindings: review.findingCount,
                      gitMs: review.staleness.git.gitMs,
                      gitFailed: review.staleness.git.failed,
                      gitSlow: review.staleness.git.slow,
                    }
                  : {}),
                ...(syncComparison?.enabled
                  ? {
                      syncSame: syncComparison.same,
                      syncDiverged: syncComparison.diverged.length,
                      syncLocalOnly: syncComparison.localOnly.length,
                      syncCanonicalOnly: syncComparison.canonicalOnly.length,
                    }
                  : {}),
              })

              await ctx.session.prompt({
                sessionID: input.sessionID,
                text,
                delivery: input.delivery,
              })
            },
          })
        }),
      )
    } catch (error) {
      await stop("setup failed")
      throw error
    }

    logger.info("enabled", {
      version: PLUGIN_VERSION,
      durationMs: Date.now() - startedAt,
      projectID,
      directory: workspace,
      isCanonical: canonical,
      wiki: displayDir,
      wikiExternal: external,
      wikiTools: options.tools,
      role,
      roleOption: options.role,
      protocol: options.protocol,
      writes: options.writes,
      contextBudgetTokens: options.contextBudgetTokens,
      toolCount: wikiTools.length,
      injectSubagents: options.injectSubagents,
      injectDigest: options.injectDigest,
      captureNudge: options.captureNudge,
      wikiExists: existsSync(wikiDir),
    })

    return stop
  },
})
