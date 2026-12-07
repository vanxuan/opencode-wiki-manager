/**
 * Bounded git probes used by wiki staleness checks.
 *
 * Every invocation is asynchronous and sets `windowsHide: true`: the plugin
 * runs inside OpenCode's console-less service process, and a synchronous spawn
 * would block every session served by that process for the duration of the
 * command.
 */
import { execFile } from "node:child_process"

/** Result of one commit-history walk. */
export interface FileTouchTimestamps {
  /** False when git could not answer (timeout, missing repo, no commits). */
  ok: boolean
  /** File path (posix, relative to the repo root) -> newest commit unix seconds. */
  timestamps: Map<string, number>
  /** Commits actually walked (for truncation reporting). */
  commitCount: number
  /** True when `maxCommits` was hit, so the map may miss older touches. */
  truncated: boolean
  /** Wall-clock time spent in this lookup, including a cache hit. */
  durationMs: number
  /** True when a cached walk satisfied the request. */
  cached: boolean
  /** Failure detail when `ok` is false. */
  error?: string
}

/** Result of comparing the working tree against HEAD. */
export interface WorkingTreeChanges {
  /** False when git could not answer. */
  ok: boolean
  /** Modified or renamed tracked files (staged and unstaged). */
  changedFiles: string[]
  /** Untracked files respecting `.gitignore`, relative to the repo root. */
  untrackedFiles: string[]
  durationMs: number
  error?: string
}

interface GitRunOptions {
  cwd: string
  timeout: number
  maxBuffer?: number
}

/** Run git and resolve stdout. Rejects on a spawn error, timeout, or non-zero exit. */
function runGit(args: string[], options: GitRunOptions): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      "git",
      args,
      {
        cwd: options.cwd,
        encoding: "utf8",
        timeout: options.timeout,
        ...(options.maxBuffer ? { maxBuffer: options.maxBuffer } : {}),
        windowsHide: true,
      },
      (error, stdout) => {
        if (error) reject(error)
        else resolve(stdout)
      },
    )
  })
}

/** Resolve the root directory of the git repository containing `cwd`. */
export async function getRepoRoot(cwd: string): Promise<string | null> {
  try {
    return (await runGit(["rev-parse", "--show-toplevel"], { cwd, timeout: 5000 })).trim()
  } catch {
    return null
  }
}

/** Resolve HEAD, used only as a cache key so a new commit invalidates the walk. */
async function getHead(cwd: string): Promise<string | null> {
  try {
    const head = (await runGit(["rev-parse", "HEAD"], { cwd, timeout: 5000 })).trim()
    return head || null
  } catch {
    return null
  }
}

interface TouchCacheEntry {
  head: string
  sinceIso: string
  maxCommits: number
  at: number
  result: FileTouchTimestamps
}

/** Short-lived per-process cache: a repeat lint in one session should not re-walk history. */
const TOUCH_CACHE_TTL_MS = 60_000
const TOUCH_CACHE_LIMIT = 64
const touchCache = new Map<string, TouchCacheEntry>()

/** Drop cached history walks (tests and explicit refresh paths). */
export function clearGitCache(): void {
  touchCache.clear()
}

function pruneTouchCache(now: number): void {
  for (const [key, entry] of touchCache) {
    if (now - entry.at > TOUCH_CACHE_TTL_MS) touchCache.delete(key)
  }
  while (touchCache.size > TOUCH_CACHE_LIMIT) {
    const oldest = touchCache.keys().next().value
    if (oldest === undefined) break
    touchCache.delete(oldest)
  }
}

/**
 * Map each file touched since `sinceIso` to the timestamp of its newest commit,
 * using a single `git log --name-only` walk. A failed walk is reported as
 * `ok: false` rather than as an empty (and therefore "fresh") history.
 */
export async function getFileTouchTimestamps(
  cwd: string,
  sinceIso: string,
  maxCommits: number,
): Promise<FileTouchTimestamps> {
  const startedAt = Date.now()
  if (!/^\d{4}-\d{2}-\d{2}(T\d{2}:\d{2}(:\d{2}(\.\d+)?)?(Z|[+-]\d{2}:?\d{2})?)?$/.test(sinceIso)) {
    return {
      ok: false,
      timestamps: new Map(),
      commitCount: 0,
      truncated: false,
      durationMs: 0,
      cached: false,
      error: `invalid since date: ${sinceIso}`,
    }
  }
  if (!Number.isInteger(maxCommits) || maxCommits < 1 || maxCommits > 20_000) {
    return {
      ok: false,
      timestamps: new Map(),
      commitCount: 0,
      truncated: false,
      durationMs: 0,
      cached: false,
      error: `invalid maxCommits: ${maxCommits}`,
    }
  }

  const head = await getHead(cwd)
  if (head) {
    const hit = touchCache.get(cwd)
    if (
      hit &&
      hit.head === head &&
      hit.sinceIso === sinceIso &&
      hit.maxCommits === maxCommits &&
      Date.now() - hit.at <= TOUCH_CACHE_TTL_MS
    ) {
      return {
        ...hit.result,
        durationMs: Date.now() - startedAt,
        cached: true,
      }
    }
  }

  try {
    const raw = await runGit(
      [
        "-c",
        "core.quotePath=false",
        "log",
        `--since=${sinceIso}`,
        `--max-count=${maxCommits}`,
        "--name-only",
        "--pretty=format:%x1f%ct",
      ],
      { cwd, timeout: 15_000, maxBuffer: 64 * 1024 * 1024 },
    )

    const timestamps = new Map<string, number>()
    let commitCount = 0
    let currentTs = 0

    for (const line of raw.split(/\r?\n/)) {
      if (line.startsWith("\x1f")) {
        currentTs = Number(line.slice(1).trim())
        commitCount++
        continue
      }
      const file = line.trim()
      if (file.length === 0 || currentTs === 0) continue
      const existing = timestamps.get(file)
      // --since walks newest-first: first touch wins; max() is belt-and-braces.
      if (existing === undefined || currentTs > existing) timestamps.set(file, currentTs)
    }

    const result: FileTouchTimestamps = {
      ok: true,
      timestamps,
      commitCount,
      truncated: commitCount >= maxCommits,
      durationMs: Date.now() - startedAt,
      cached: false,
    }
    if (head) {
      const now = Date.now()
      touchCache.set(cwd, { head, sinceIso, maxCommits, at: now, result })
      pruneTouchCache(now)
    }
    return result
  } catch (error) {
    return {
      ok: false,
      timestamps: new Map(),
      commitCount: 0,
      truncated: false,
      durationMs: Date.now() - startedAt,
      cached: false,
      error: String(error),
    }
  }
}

/**
 * Detect uncommitted working-tree changes. Deleted refs are caught by the
 * caller's existence check, so only files that still exist are reported here.
 */
export async function getWorkingTreeChanges(cwd: string): Promise<WorkingTreeChanges> {
  const startedAt = Date.now()
  try {
    const [modifiedRaw, untrackedRaw] = await Promise.all([
      runGit(["diff-index", "--name-only", "-M", "HEAD"], { cwd, timeout: 10_000 }),
      runGit(["ls-files", "--others", "--exclude-standard"], { cwd, timeout: 5000 }),
    ])
    const changed = modifiedRaw.trim()
    const untracked = untrackedRaw.trim()
    return {
      ok: true,
      changedFiles: changed.length > 0 ? changed.split("\n") : [],
      untrackedFiles: untracked.length > 0 ? untracked.split("\n") : [],
      durationMs: Date.now() - startedAt,
    }
  } catch (error) {
    return {
      ok: false,
      changedFiles: [],
      untrackedFiles: [],
      durationMs: Date.now() - startedAt,
      error: String(error),
    }
  }
}
