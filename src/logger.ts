import { appendFile, rename, rm, stat } from "node:fs/promises"
import type { Logger, LogLevel } from "./types.js"

const RANK: Record<LogLevel, number> = {
  silent: 0,
  error: 1,
  info: 2,
  debug: 3,
}

type Level = "debug" | "info" | "warn" | "error"

/** Minimal console logger. Quiet by default: only errors are emitted. */
export function consoleLogger(level: LogLevel): Logger {
  const threshold = RANK[level]

  const emit = (minimum: LogLevel, method: Level, message: string, details?: Record<string, unknown>): void => {
    if (threshold < RANK[minimum]) return
    const label = `[wiki-manager] ${message}`
    if (details && Object.keys(details).length > 0) console[method](label, details)
    else console[method](label)
  }

  return {
    debug: (message, details) => emit("debug", "debug", message, details),
    info: (message, details) => emit("info", "info", message, details),
    warn: (message, details) => emit("error", "warn", message, details),
    error: (message, details) => emit("error", "error", message, details),
  }
}

interface FileState {
  bytes: number
  initialized: boolean
  maxBytes: number
}

/** Serialize appends per path so concurrent tool calls cannot interleave lines. */
const fileQueues = new Map<string, Promise<void>>()
const fileStates = new Map<string, FileState>()

function stateFor(path: string, maxBytes: number): FileState {
  let state = fileStates.get(path)
  if (!state || state.maxBytes !== maxBytes) {
    state = { bytes: 0, initialized: false, maxBytes }
    fileStates.set(path, state)
  }
  return state
}

async function currentSize(path: string): Promise<number> {
  try {
    return (await stat(path)).size
  } catch {
    return 0
  }
}

async function rotate(path: string): Promise<void> {
  const rotated = `${path}.1`
  try {
    await rm(rotated, { force: true })
  } catch {
    // Rotation is best effort; a locked file must not break logging.
  }
  try {
    await rename(path, rotated)
  } catch {
    // Missing file: nothing to rotate.
  }
}

async function writeLine(path: string, line: string, maxBytes: number): Promise<void> {
  const state = stateFor(path, maxBytes)
  if (!state.initialized) {
    state.bytes = await currentSize(path)
    state.initialized = true
  }
  const bytes = Buffer.byteLength(line, "utf8")
  if (maxBytes > 0 && state.bytes > 0 && state.bytes + bytes > maxBytes) {
    await rotate(path)
    state.bytes = 0
  }
  await appendFile(path, line, "utf8")
  state.bytes += bytes
}

function enqueue(path: string, task: () => Promise<void>): void {
  const previous = fileQueues.get(path) ?? Promise.resolve()
  const next = previous.then(task, task)
  const tracked = next.finally(() => {
    if (fileQueues.get(path) === tracked) fileQueues.delete(path)
  })
  fileQueues.set(path, tracked)
}

/** Wait for queued JSONL writes (tests and setup cleanup). */
export async function flushLogs(): Promise<void> {
  await Promise.all([...fileQueues.values()])
}

/**
 * JSON-lines logger. OpenCode does not surface plugin `console.*` output in its
 * server log, so an opt-in file is the only reliable way to inspect lifecycle
 * events in production. `maxBytes` rotates to `<path>.1`.
 */
export function fileLogger(level: LogLevel, path: string, maxBytes = 0): Logger {
  const threshold = RANK[level]
  const emit = (minimum: LogLevel, method: Level, message: string, details?: Record<string, unknown>): void => {
    if (threshold < RANK[minimum]) return
    const line = `${JSON.stringify({
      ts: new Date().toISOString(),
      level: method,
      pid: process.pid,
      message,
      ...details,
    })}\n`
    enqueue(path, () =>
      writeLine(path, line, maxBytes).catch(() => {
        // Logging must never break the plugin lifecycle.
      }),
    )
  }

  return {
    debug: (message, details) => emit("debug", "debug", message, details),
    info: (message, details) => emit("info", "info", message, details),
    warn: (message, details) => emit("error", "warn", message, details),
    error: (message, details) => emit("error", "error", message, details),
  }
}

/** Merge constant fields (workspace, role, setup id) into every line. */
export function withContext(logger: Logger, context: Record<string, unknown>): Logger {
  const call =
    (method: Level) =>
    (message: string, details?: Record<string, unknown>): void => {
      logger[method](message, { ...context, ...details })
    }
  return {
    debug: call("debug"),
    info: call("info"),
    warn: call("warn"),
    error: call("error"),
  }
}

/** Fan a log line out to multiple sinks. */
export function compositeLogger(...loggers: readonly Logger[]): Logger {
  const call = (method: Level) => (message: string, details?: Record<string, unknown>) => {
    for (const logger of loggers) logger[method](message, details)
  }
  return {
    debug: call("debug"),
    info: call("info"),
    warn: call("warn"),
    error: call("error"),
  }
}

export const silentLogger: Logger = {
  debug: () => {},
  info: () => {},
  warn: () => {},
  error: () => {},
}
