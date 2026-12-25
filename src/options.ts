import type { LogLevel, Options, WikiProtocol, WikiRoleOption, WikiWriteMode } from "./types.js"

export const DEFAULT_OPTIONS: Options = Object.freeze({
  enabled: true,
  directory: ".opencode/wiki",
  tools: true,
  maxPages: 500,
  role: "auto",
  protocol: "minimal",
  writes: "auto",
  contextBudgetTokens: 1500,
  injectSubagents: true,
  injectDigest: true,
  captureNudge: false,
  logLevel: "error",
  logFindingIds: false,
})

const LOG_LEVELS: readonly LogLevel[] = ["silent", "error", "info", "debug"]
const ROLES: readonly WikiRoleOption[] = ["auto", "writer", "reader", "isolated"]
const PROTOCOLS: readonly WikiProtocol[] = ["minimal", "compact", "full"]
const WRITE_MODES: readonly WikiWriteMode[] = ["auto", "on", "off"]

function boolean(value: unknown, fallback: boolean): boolean {
  return typeof value === "boolean" ? value : fallback
}

function trimmed(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined
  const result = value.trim()
  return result || undefined
}

function enumeration<T extends string>(value: unknown, choices: readonly T[], fallback: T): T {
  return choices.find((choice) => choice === value) ?? fallback
}

function record(value: unknown): Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : {}
}

/**
 * Explicit logical roots for `root:path` sourceRefs. Names are identifiers
 * (letters, digits, `_`, `-`); a dot would collide with `file.ts:12` suffixes.
 */
function parseSourceRoots(value: unknown): Record<string, string> | undefined {
  const input = record(value)
  const result: Record<string, string> = {}
  for (const [rawName, rawDir] of Object.entries(input)) {
    const name = rawName.trim()
    const dir = trimmed(rawDir)
    if (!name || !dir || !/^[a-z][a-z0-9_-]*$/i.test(name)) continue
    result[name] = dir
  }
  return Object.keys(result).length > 0 ? result : undefined
}

/** Positive integer within a sane bound, or the fallback. */
function positiveInteger(value: unknown, fallback: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max
    ? value
    : fallback
}

/** Integer inside an inclusive range, or the fallback. */
function boundedInteger(value: unknown, fallback: number, min: number, max: number): number {
  return typeof value === "number" && Number.isInteger(value) && value >= min && value <= max
    ? value
    : fallback
}

/** Optional positive integer; absent or invalid values are omitted. */
function optionalPositiveInteger(value: unknown, max: number): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 1 && value <= max
    ? value
    : undefined
}

/** Narrow untrusted `ctx.options` into a complete, validated Options object. */
export function parseOptions(raw: unknown): Options {
  const input = record(raw)
  const directory = trimmed(input.directory) ?? DEFAULT_OPTIONS.directory
  const systemPrompt = typeof input.systemPrompt === "string" ? input.systemPrompt.trim() : undefined
  const logFile = trimmed(input.logFile)
  const logMaxBytes = optionalPositiveInteger(input.logMaxBytes, 1_000_000_000)
  const sourceRoots = parseSourceRoots(input.sourceRoots)

  return {
    enabled: boolean(input.enabled, DEFAULT_OPTIONS.enabled),
    directory,
    tools: boolean(input.tools, DEFAULT_OPTIONS.tools),
    maxPages: positiveInteger(input.maxPages, DEFAULT_OPTIONS.maxPages, 10_000),
    role: enumeration(input.role, ROLES, DEFAULT_OPTIONS.role),
    protocol: enumeration(input.protocol, PROTOCOLS, DEFAULT_OPTIONS.protocol),
    writes: enumeration(input.writes, WRITE_MODES, DEFAULT_OPTIONS.writes),
    contextBudgetTokens: boundedInteger(input.contextBudgetTokens, DEFAULT_OPTIONS.contextBudgetTokens, 250, 8000),
    injectSubagents: boolean(input.injectSubagents, DEFAULT_OPTIONS.injectSubagents),
    injectDigest: boolean(input.injectDigest, DEFAULT_OPTIONS.injectDigest),
    captureNudge: boolean(input.captureNudge, DEFAULT_OPTIONS.captureNudge),
    ...(typeof input.strictSourceRefs === "boolean" ? { strictSourceRefs: input.strictSourceRefs } : {}),
    logLevel: enumeration(input.logLevel, LOG_LEVELS, DEFAULT_OPTIONS.logLevel),
    logFindingIds: boolean(input.logFindingIds, DEFAULT_OPTIONS.logFindingIds),
    ...(systemPrompt ? { systemPrompt } : {}),
    ...(sourceRoots ? { sourceRoots } : {}),
    ...(logFile ? { logFile } : {}),
    ...(logMaxBytes !== undefined ? { logMaxBytes } : {}),
  }
}
