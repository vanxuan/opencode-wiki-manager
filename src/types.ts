/** How wiki writes are allowed in a checkout. `auto` resolves from the location. */
export type WikiRoleOption = "auto" | "writer" | "reader" | "isolated"

/** Size of the injected protocol. `minimal` is the agent-first card. */
export type WikiProtocol = "full" | "compact" | "minimal"

/** Whether `wiki_ingest` and log appends are registered. */
export type WikiWriteMode = "auto" | "on" | "off"

export type LogLevel = "silent" | "error" | "info" | "debug"

/** Options accepted under this plugin's entry in `opencode.jsonc`. */
export interface Options {
  /** Register the wiki protocol, tools, and `/wiki` command. */
  readonly enabled: boolean
  /** Wiki root, relative to the current checkout (or absolute, `~/...` allowed). */
  readonly directory: string
  /** Register `wiki_status`, `wiki_graph`, and `wiki_lint`. */
  readonly tools: boolean
  /** Safety cap on pages scanned by graph and lint passes. */
  readonly maxPages: number
  /** Replace the built-in protocol. The access rules are still appended. */
  readonly systemPrompt?: string
  /**
   * Explicit logical roots for portable `sourceRefs` (`root:path`). Relative
   * values resolve against the canonical checkout. Sibling package directories
   * are discovered automatically when a root is omitted.
   */
  readonly sourceRoots?: Record<string, string>
  /**
   * Write policy shown to the model. `auto` uses `isolated` outside the
   * canonical checkout and a neutral shared-checkout policy inside it.
   */
  readonly role: WikiRoleOption
  /** `minimal` is the agent loop; `compact`/`full` keep more maintenance detail. */
  readonly protocol: WikiProtocol
  /**
   * Write-tool policy. `auto` registers writes outside the canonical checkout
   * and for explicit writer roles; readers never receive them. `on` is the same
   * for non-readers; `off` keeps every tool read-only.
   */
  readonly writes: WikiWriteMode
  /** Default token budget for `wiki_context`; 250-8000. */
  readonly contextBudgetTokens: number
  /** Inject the protocol into child/subagent sessions. Default true. */
  readonly injectSubagents: boolean
  /** Append a compact always-on wiki digest to the context hook. Default true. */
  readonly injectDigest: boolean
  /** After edits without `wiki_ingest`, admit one synthetic capture reminder on idle. Default false. */
  readonly captureNudge: boolean
  readonly logLevel: LogLevel
  /** Optional JSON-lines log file (console output is not captured by the host). */
  readonly logFile?: string
  /** Rotate `logFile` to `<file>.1` after this many bytes. Off when omitted. */
  readonly logMaxBytes?: number
  /** Reject `wiki_ingest` when a sourceRef is missing or its root is unresolved. */
  readonly strictSourceRefs?: boolean
  /** Include finding page ids (not page text) in tool log lines. */
  readonly logFindingIds: boolean
}

export interface Logger {
  debug(message: string, details?: Record<string, unknown>): void
  info(message: string, details?: Record<string, unknown>): void
  warn(message: string, details?: Record<string, unknown>): void
  error(message: string, details?: Record<string, unknown>): void
}
