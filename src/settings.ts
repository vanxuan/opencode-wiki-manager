import { readFile } from "node:fs/promises"
import { resolve } from "node:path"
import { parseOptions } from "./options.js"
import type { Logger, Options } from "./types.js"

const SETTINGS_FILE = ".opencode/wiki-manager.json"

/** Result of reading the optional per-member settings file. */
export interface ProjectSettingsRead {
  /** Absolute path of the conventional settings file. */
  path: string
  /** Parsed object when the file exists and is valid. */
  value?: Record<string, unknown>
  /** Read or parse error, when the file could not be used. */
  error?: string
}

/**
 * Read and parse the optional per-member settings file without logging.
 *
 * Logging options may live in this file, so the caller must first build the
 * effective logger and only then report the result. This is what keeps a
 * malformed settings file from silently disabling its own diagnostics.
 */
export async function readProjectSettings(
  canonicalDirectory: string,
): Promise<ProjectSettingsRead> {
  const settingsPath = resolve(canonicalDirectory, SETTINGS_FILE)
  let text: string
  try {
    text = await readFile(settingsPath, "utf8")
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === "ENOENT") {
      return { path: settingsPath }
    }
    return { path: settingsPath, error: `failed to read settings: ${String(error)}` }
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(text)
  } catch (error) {
    return { path: settingsPath, error: `invalid JSON: ${String(error)}` }
  }
  if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) {
    return { path: settingsPath, error: "settings must be a JSON object" }
  }

  return { path: settingsPath, value: parsed as Record<string, unknown> }
}

/** Merge one parsed settings document over the already-parsed plugin options. */
export function mergeProjectOptions(
  rawOptions: unknown,
  settings?: Record<string, unknown>,
): Options {
  const base = parseOptions(rawOptions)
  return settings ? parseOptions({ ...base, ...settings }) : base
}

/** Report the settings source after the effective logger exists. */
export function logProjectSettings(logger: Logger, read: ProjectSettingsRead): void {
  if (read.error) {
    logger.error("project settings ignored", { path: read.path, error: read.error })
    return
  }
  if (read.value) {
    logger.debug("project settings loaded", { path: read.path, keys: Object.keys(read.value) })
    return
  }
  logger.debug("no project settings file; using inline options", { path: read.path })
}

/**
 * Resolve the effective options for a project.
 *
 * The plugin always reads `.opencode/wiki-manager.json` from the canonical
 * checkout, not from the current worktree. The file is intentionally ignored by
 * Git: it belongs to one member of the team. Every worktree on that machine
 * sees the same settings.
 *
 * This wrapper is convenient for callers that already have a logger. The plugin
 * setup uses {@link readProjectSettings} and {@link mergeProjectOptions}
 * directly so the logger can be configured by the same file it reports on.
 */
export async function resolveProjectOptions(
  rawOptions: unknown,
  canonicalDirectory: string,
  logger: Logger,
): Promise<Options> {
  const read = await readProjectSettings(canonicalDirectory)
  logProjectSettings(logger, read)
  return mergeProjectOptions(rawOptions, read.value)
}
