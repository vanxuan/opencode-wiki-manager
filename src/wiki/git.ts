/**
 * Bounded git probes used by wiki staleness checks.
 *
 * Every invocation is asynchronous and sets `windowsHide: true`: the plugin
 * runs inside OpenCode's console-less service process, and a synchronous spawn
 * would block every session served by that process for the duration of the
 * command.
 */
import { execFile } from "node:child_process"
import { createHash } from "node:crypto"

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
  /** True when the walk took long enough to approach the timeout. */
  slow: boolean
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

/** Serializable form of one history walk, safe to keep in plugin storage. */
export interface GitWalkCacheEntry {
  readonly version: number
  readonly head: string
  readonly sinceIso: string
  readonly maxCommits: number
  /** Unix ms when the walk completed, used for the TTL. */
  readonly at: number
  readonly commitCount: number
  readonly truncated: boolean
  readonly slow: boolean
  readonly timestamps: ReadonlyArray<readonly [string, number]>
}

/** Durable cache adapter used to survive plugin reloads. */
export interface GitWalkCache {
  get(key: string): Promise<GitWalkCacheEntry | undefined>
  set(key: string, entry: GitWalkCacheEntry): Promise<void>
}

/** Structural subset of the host's durable JSON storage. */
export interface JsonCacheStorage {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
  remove?(key: string): Promise<void>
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

/**
 * History walk timeout. Observed cold Windows walks reached 13.5 s, so the old
 * 15 s ceiling had little margin; a slow disk or antivirus scan would turn a
 * complete history into "unverified" refs.
 */
export const GIT_HISTORY_TIMEOUT_MS = 30_000

/** Walks longer than this are reported (the timeout is no longer far away). */
export const GIT_SLOW_WALK_MS = 10_000

/**
 * Per-process cache: a repeat lint should not re-walk history. HEAD is the
 * correctness key, so an unchanged HEAD makes the walk immutable; the TTL only
 * bounds memory and covers shallow-fetch/graft changes that leave HEAD alone.
 */
const TOUCH_CACHE_TTL_MS = 10 * 60_000
const TOUCH_CACHE_LIMIT = 64
const touchCache = new Map<string, TouchCacheEntry>()

/** Bump when {@link GitWalkCacheEntry} changes shape. */
export const GIT_WALK_CACHE_VERSION = 1
const GIT_WALK_KEY_PREFIX = "git-walk.v1."
const GIT_WALK_INDEX_KEY = `${GIT_WALK_KEY_PREFIX}index`
const GIT_WALK_INDEX_LIMIT = 32

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value)
}

/**
 * Stable storage key for a repository path. The path itself is hashed so a
 * project's storage does not contain filesystem locations; casing is folded on
 * Windows because the same checkout can be reported in either case.
 */
export function gitWalkCacheKey(cwd: string): string {
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "")
  const stable = process.platform === "win32" ? normalized.toLowerCase() : normalized
  const hash = createHash("sha256").update(stable).digest("hex").slice(0, 32)
  return `${GIT_WALK_KEY_PREFIX}${hash}`
}

function parseGitWalkCacheEntry(value: unknown): GitWalkCacheEntry | undefined {
  if (!isRecord(value)) return undefined
  if (value.version !== GIT_WALK_CACHE_VERSION) return undefined
  if (typeof value.head !== "string" || value.head.length === 0) return undefined
  if (typeof value.sinceIso !== "string") return undefined
  if (typeof value.maxCommits !== "number" || !Number.isInteger(value.maxCommits)) return undefined
  if (typeof value.at !== "number" || !Number.isFinite(value.at)) return undefined
  if (typeof value.commitCount !== "number" || !Number.isInteger(value.commitCount)) return undefined
  if (typeof value.truncated !== "boolean" || typeof value.slow !== "boolean") return undefined
  if (!Array.isArray(value.timestamps)) return undefined

  const timestamps: Array<[string, number]> = []
  for (const item of value.timestamps) {
    if (!Array.isArray(item) || item.length !== 2) return undefined
    const [file, touchedAt] = item
    if (typeof file !== "string" || typeof touchedAt !== "number" || !Number.isFinite(touchedAt)) {
      return undefined
    }
    timestamps.push([file, touchedAt])
  }

  return {
    version: GIT_WALK_CACHE_VERSION,
    head: value.head,
    sinceIso: value.sinceIso,
    maxCommits: value.maxCommits,
    at: value.at,
    commitCount: value.commitCount,
    truncated: value.truncated,
    slow: value.slow,
    timestamps,
  }
}

interface GitWalkIndexEntry {
  key: string
  at: number
}

function removeQuietly(storage: JsonCacheStorage, key: string): void {
  try {
    void storage.remove?.(key)?.catch(() => {})
  } catch {
    // Cache cleanup is best effort.
  }
}

/**
 * Adapt the host's durable JSON storage into the tiny cache interface used by
 * the git probe. Keeps at most {@link GIT_WALK_INDEX_LIMIT} repository walks and
 * drops entries older than the memory-cache TTL. All failures are swallowed:
 * the cache must never break a lint.
 */
export function createGitWalkCache(storage: JsonCacheStorage | undefined): GitWalkCache | undefined {
  if (!storage) return undefined

  return {
    async get(key) {
      let raw: unknown
      try {
        raw = await storage.get(key)
      } catch {
        return undefined
      }
      const entry = parseGitWalkCacheEntry(raw)
      if (!entry) {
        if (raw !== undefined) removeQuietly(storage, key)
        return undefined
      }
      if (Date.now() - entry.at > TOUCH_CACHE_TTL_MS) {
        removeQuietly(storage, key)
        return undefined
      }
      return entry
    },

    async set(key, entry) {
      try {
        await storage.set(key, entry)
        const raw = await storage.get(GIT_WALK_INDEX_KEY)
        const now = Date.now()
        const index: GitWalkIndexEntry[] = []
        if (Array.isArray(raw)) {
          for (const item of raw) {
            if (!isRecord(item)) continue
            if (typeof item.key !== "string" || typeof item.at !== "number") continue
            if (item.key === key || now - item.at > TOUCH_CACHE_TTL_MS) continue
            index.push({ key: item.key, at: item.at })
          }
        }
        index.unshift({ key, at: entry.at })
        const evicted = index.splice(GIT_WALK_INDEX_LIMIT)
        await storage.set(GIT_WALK_INDEX_KEY, index)
        for (const item of evicted) removeQuietly(storage, item.key)
      } catch {
        // Cache writes are optional; the memory cache still works.
      }
    },
  }
}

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

/** Options for a history walk. */
export interface GitWalkOptions {
  /** Durable cache adapter that survives plugin reloads. */
  cache?: GitWalkCache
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
  options: GitWalkOptions = {},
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
      slow: false,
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
      slow: false,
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

    if (options.cache) {
      let durable: GitWalkCacheEntry | undefined
      try {
        durable = await options.cache.get(gitWalkCacheKey(cwd))
      } catch {
        durable = undefined
      }
      if (
        durable &&
        durable.head === head &&
        durable.sinceIso === sinceIso &&
        durable.maxCommits === maxCommits &&
        Date.now() - durable.at <= TOUCH_CACHE_TTL_MS
      ) {
        const result: FileTouchTimestamps = {
          ok: true,
          timestamps: new Map(durable.timestamps),
          commitCount: durable.commitCount,
          truncated: durable.truncated,
          durationMs: Date.now() - startedAt,
          cached: true,
          slow: durable.slow,
        }
        const now = Date.now()
        touchCache.set(cwd, { head, sinceIso, maxCommits, at: now, result })
        pruneTouchCache(now)
        return result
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
      { cwd, timeout: GIT_HISTORY_TIMEOUT_MS, maxBuffer: 64 * 1024 * 1024 },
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

    const durationMs = Date.now() - startedAt
    const result: FileTouchTimestamps = {
      ok: true,
      timestamps,
      commitCount,
      truncated: commitCount >= maxCommits,
      durationMs,
      cached: false,
      slow: durationMs >= GIT_SLOW_WALK_MS,
    }
    if (head) {
      const now = Date.now()
      touchCache.set(cwd, { head, sinceIso, maxCommits, at: now, result })
      pruneTouchCache(now)
      if (options.cache) {
        try {
          await options.cache.set(gitWalkCacheKey(cwd), {
            version: GIT_WALK_CACHE_VERSION,
            head,
            sinceIso,
            maxCommits,
            at: now,
            commitCount,
            truncated: result.truncated,
            slow: result.slow,
            timestamps: [...timestamps],
          })
        } catch {
          // The durable cache is an optimization; never fail the probe for it.
        }
      }
    }
    return result
  } catch (error) {
    const durationMs = Date.now() - startedAt
    return {
      ok: false,
      timestamps: new Map(),
      commitCount: 0,
      truncated: false,
      durationMs,
      cached: false,
      slow: durationMs >= GIT_SLOW_WALK_MS,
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
    // quotePath=false keeps non-ASCII paths as UTF-8 instead of C-style
    // escaped strings that cannot match the ref path.
    const [modifiedRaw, untrackedRaw] = await Promise.all([
      runGit(["-c", "core.quotePath=false", "diff-index", "--name-only", "-M", "HEAD"], {
        cwd,
        timeout: 10_000,
        maxBuffer: 16 * 1024 * 1024,
      }),
      runGit(["-c", "core.quotePath=false", "ls-files", "--others", "--exclude-standard"], {
        cwd,
        timeout: 5000,
        maxBuffer: 8 * 1024 * 1024,
      }),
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
