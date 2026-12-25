/**
 * Structural subset of the OpenCode plugin context used by this plugin.
 * Kept narrow on purpose so a minor host API addition cannot break the build.
 */

export interface ToolInfo {
  readonly name: string
  readonly description: string
  readonly input: unknown
  readonly options?: {
    readonly permission?: string
    readonly codemode?: boolean
    readonly namespace?: string
  }
  execute(input: unknown, context: { readonly sessionID: string }): Promise<unknown>
}

/** Structural subset of `ToolEditor` from `@opencode/plugin`. */
export interface ToolEditor {
  add(tool: ToolInfo): void
}

/** A registration returned by a hook or transform. */
export interface ToolRegistration {
  dispose(): Promise<void> | void
}

/** A text part added to the outgoing model request. */
export interface SessionSystemPart {
  readonly type: "text"
  readonly text: string
  readonly cache?: unknown
  readonly metadata?: Record<string, unknown>
}

/** Input of the `context` session hook, called before each model request. */
export interface SessionContextInput {
  readonly sessionID: string
  readonly system: SessionSystemPart[]
}

/** Input accepted by `ctx.session.prompt`. */
export interface SessionPromptRequest {
  readonly sessionID: string
  readonly text: string
  readonly delivery?: "steer" | "queue"
  readonly files?: readonly unknown[]
  readonly agents?: readonly unknown[]
  readonly skills?: readonly unknown[]
  readonly metadata?: Record<string, unknown>
}

/** Input accepted by `ctx.session.synthetic` (host-injected user-role message). */
export interface SessionSyntheticRequest {
  readonly sessionID: string
  readonly text: string
  readonly description?: string
  readonly delivery?: "steer" | "queue"
  readonly metadata?: Record<string, unknown>
  readonly resume?: boolean
}

/** Input of the experimental `experimental.idle` session hook. */
export interface SessionIdleInput {
  readonly sessionID: string
  readonly background?: readonly unknown[]
}

/** Input of the `execute.after` tool hook. */
export interface ToolExecuteAfterInput {
  readonly tool: string
  readonly sessionID: string
  readonly input?: unknown
  readonly status: "completed" | "error"
  readonly result?: unknown
  readonly error?: unknown
}

/** Input of a registered command's `execute`. */
export interface CommandInvocation {
  readonly sessionID: string
  readonly prompt: { text: string } & Record<string, unknown>
  readonly delivery: "steer" | "queue"
}

export interface CommandDefinition {
  readonly name: string
  readonly description?: string
  execute(input: CommandInvocation): Promise<void>
}

/** Structural subset of `CommandEditor` from `@opencode/plugin`. */
export interface CommandEditor {
  add(definition: CommandDefinition): void
}

export interface PluginContext {
  options?: unknown
  /** Durable JSON storage scoped to this plugin; optional on older hosts. */
  storage?: {
    get(key: string): Promise<unknown>
    set(key: string, value: unknown): Promise<void>
    remove?(key: string): Promise<void>
  }
  location: {
    directory: string
    project: { id: string; canonical: string }
  }
  session: {
    prompt(input: SessionPromptRequest): Promise<unknown>
    /** Host-injected message; optional on hosts that do not support capture nudges. */
    synthetic?(input: SessionSyntheticRequest): Promise<unknown>
    /** Optional host lookup used to detect child/subagent sessions. */
    get?(input: { sessionID: string }): Promise<{ parentID?: string } | undefined>
    hook(
      name: "context",
      callback: (input: SessionContextInput) => Promise<void> | void,
    ): Promise<ToolRegistration>
    hook(
      name: "experimental.idle",
      callback: (input: SessionIdleInput) => Promise<void> | void,
    ): Promise<ToolRegistration>
  }
  tool: {
    transform(callback: (editor: ToolEditor) => void): Promise<ToolRegistration>
    /** Optional host hook; absent on older hosts. */
    hook?(
      name: "execute.after",
      callback: (input: ToolExecuteAfterInput) => Promise<void> | void,
    ): Promise<ToolRegistration>
  }
  command: {
    transform(callback: (editor: CommandEditor) => void): Promise<ToolRegistration>
  }
}

function normalizeDirectory(directory: string): string {
  const normalized = directory.replace(/\\/g, "/").replace(/\/+$/, "")
  return normalized || "/"
}

/**
 * The canonical checkout is where a one-writer plugin may be guarding writes.
 * A worktree or other checkout is already isolated.
 */
export function isCanonicalLocation(ctx: PluginContext): boolean {
  return normalizeDirectory(ctx.location.directory) === normalizeDirectory(ctx.location.project.canonical)
}
