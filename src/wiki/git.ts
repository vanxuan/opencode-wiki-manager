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
  /** File path (posix, relative to the repo root) -> commits touching it. */
  commitCounts: Map<string, number>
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

/**
 * Follow a file's rename chain through recent history. Given a repo-relative
 * path that no longer exists, return the newest path it was renamed to (for
 * example `R100 src/old.ts src/new.ts`), bounded to a small `git log` walk.
 */
export async function findRenamedPath(cwd: string, relativePath: string): Promise<string | undefined> {
  try {
    // Path-limited `git log -M -- <old>` emits D/A rather than R because git's
    // history simplification narrows to that path; a full `-M` log over recent
    // commits shows `R100 old new`, and is bounded to keep the spawn cheap.
    const raw = await runGit(
      [
        "-c",
        "core.quotePath=false",
        "log",
        "-M",
        "--diff-filter=R",
        "--name-status",
        "--format=",
        "-n",
        "100",
      ],
      { cwd, timeout: 8000, maxBuffer: 4 * 1024 * 1024 },
    )
    const redirects = new Map<string, string>()
    for (const line of raw.replace(/\r/g, "").split("\n")) {
      const match = /^R\d+\t(.+)\t(.+)$/.exec(line.trim())
      if (!match) continue
      const from = (match[1] ?? "").replace(/^"|"$/g, "")
      const to = (match[2] ?? "").replace(/^"|"$/g, "")
      if (from && to) redirects.set(from, to)
    }
    let current = relativePath
    const seen = new Set<string>()
    while (redirects.has(current) && !seen.has(current)) {
      seen.add(current)
      current = redirects.get(current)!
    }
    return current !== relativePath ? current : undefined
  } catch {
    return undefined
  }
}

/** Result of comparing the working tree against HEAD. */
export interface WorkingTreeChanges {
  /** False when git could not answer. */
  ok: boolean
  /** Modified or renamed tracked files (staged and unstaged). */
  changedFiles: string[]
  /** New paths of detected renames (relative to the repo root). */
  renamedFiles?: string[]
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
  readonly commitCounts?: ReadonlyArray<readonly [string, number]>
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

/**
 * Root lookups are stable for a checkout but each one spawns git, which costs
 * 100-300 ms on Windows. Focused lints hit the same workspace, canonical, and
 * sibling roots repeatedly, so cache the answers briefly (including negatives,
 * bounded by the same reload-scale TTL as the walk cache).
 */
const REPO_ROOT_CACHE_TTL_MS = 10 * 60_000
const repoRootCache = new Map<string, { root: string | null; at: number }>()

function repoRootCacheKey(cwd: string): string {
  const normalized = cwd.replace(/\\/g, "/").replace(/\/+$/, "")
  return process.platform === "win32" ? normalized.toLowerCase() : normalized
}

/** Resolve the root directory of the git repository containing `cwd`. */
export async function getRepoRoot(cwd: string): Promise<string | null> {
  const key = repoRootCacheKey(cwd)
  const now = Date.now()
  const hit = repoRootCache.get(key)
  if (hit && now - hit.at <= REPO_ROOT_CACHE_TTL_MS) return hit.root
  let root: string | null
  try {
    root = (await runGit(["rev-parse", "--show-toplevel"], { cwd, timeout: 5000 })).trim() || null
  } catch {
    root = null
  }
  repoRootCache.set(key, { root, at: now })
  return root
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
 * Whether a walk starting at `cachedSinceIso` covers a request starting at
 * `requestedSinceIso`. A walk from an earlier date is a superset: every commit
 * newer than the requested window is present, and `git log` walks newest-first
 * so truncation still keeps the newest commits. Focused lints use the oldest
 * reviewed page's window, so two focuses on the same repo rarely share an exact
 * date; without this a later window would re-walk and shrink the cache.
 */
function windowCovers(cachedSinceIso: string, requestedSinceIso: string): boolean {
  if (cachedSinceIso === requestedSinceIso) return true
  const cached = Date.parse(cachedSinceIso)
  const requested = Date.parse(requestedSinceIso)
  if (!Number.isFinite(cached) || !Number.isFinite(requested)) return false
  return cached <= requested
}

interface PendingWalk {
  cwd: string
  head: string
  sinceIso: string
  maxCommits: number
  promise: Promise<FileTouchTimestamps>
}

/**
 * Walks currently in flight. Parallel tool calls (a batch of focused lints
 * started within milliseconds) otherwise each miss the cold cache and run the
 * same git walk. A newer-window request can await an already running older
 * walk; a wider request still starts its own walk and later supersedes it.
 */
const pendingWalks: PendingWalk[] = []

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
 *
 * The 0.4.1 host window showed `wiki_context` calls 21-35 minutes apart all
 * missing the old 10-minute TTL (`freshCached: 0`, 465-962 ms git walks) even
 * though the repository HEAD had not moved in days. Working-tree changes are
 * scanned separately when needed, so a HEAD-matched history walk stays valid
 * for a full working day.
 */
const TOUCH_CACHE_TTL_MS = 12 * 60 * 60_000
const TOUCH_CACHE_LIMIT = 64
const touchCache = new Map<string, TouchCacheEntry>()
// Exact-window walks (for commit counts) must not reuse a wider staleness
// walk, so they get their own small cache keyed by cwd + window + maxCommits.
const exactTouchCache = new Map<string, TouchCacheEntry>()

function exactTouchKey(cwd: string, sinceIso: string, maxCommits: number): string {
  return `${cwd}\u0000${sinceIso}\u0000${maxCommits}`
}

/** Bump when {@link GitWalkCacheEntry} changes shape. */
export const GIT_WALK_CACHE_VERSION = 2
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

  let commitCounts: Array<[string, number]> | undefined
  if (value.commitCounts !== undefined) {
    if (!Array.isArray(value.commitCounts)) return undefined
    commitCounts = []
    for (const item of value.commitCounts) {
      if (!Array.isArray(item) || item.length !== 2) return undefined
      const [file, count] = item
      if (typeof file !== "string" || typeof count !== "number" || !Number.isFinite(count)) {
        return undefined
      }
      commitCounts.push([file, count])
    }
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
    ...(commitCounts ? { commitCounts } : {}),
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
        const existing = parseGitWalkCacheEntry(await storage.get(key).catch(() => undefined))
        const nowMs = Date.now()
        // Keep an existing wider walk for the same HEAD: overwriting it with a
        // narrower focus window would turn the next earlier focus into a miss.
        if (
          existing &&
          existing.head === entry.head &&
          existing.maxCommits === entry.maxCommits &&
          nowMs - existing.at <= TOUCH_CACHE_TTL_MS &&
          windowCovers(existing.sinceIso, entry.sinceIso)
        ) {
          return
        }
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
  exactTouchCache.clear()
  pendingWalks.length = 0
  repoRootCache.clear()
}

function pruneCache(cache: Map<string, TouchCacheEntry>, now: number, limit: number): void {
  for (const [key, entry] of cache) {
    if (now - entry.at > TOUCH_CACHE_TTL_MS) cache.delete(key)
  }
  while (cache.size > limit) {
    const oldest = cache.keys().next().value
    if (oldest === undefined) break
    cache.delete(oldest)
  }
}

function pruneTouchCache(now: number): void {
  pruneCache(touchCache, now, TOUCH_CACHE_LIMIT)
  pruneCache(exactTouchCache, now, TOUCH_CACHE_LIMIT)
}

/** Options for a history walk. */
export interface GitWalkOptions {
  /** Durable cache adapter that survives plugin reloads. */
  cache?: GitWalkCache
  /**
   * Require a walk whose start date matches exactly instead of accepting an
   * earlier (wider) cached walk. Commit counts are window-specific, so hot
   * churn probes set this; staleness checks can still reuse wider walks.
   */
  exactWindow?: boolean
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
      commitCounts: new Map(),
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
      commitCounts: new Map(),
      commitCount: 0,
      truncated: false,
      durationMs: 0,
      cached: false,
      slow: false,
      error: `invalid maxCommits: ${maxCommits}`,
    }
  }

  const exactWindow = options.exactWindow === true
  const windowMatches = (cachedSinceIso: string, requestedSinceIso: string): boolean =>
    exactWindow ? cachedSinceIso === requestedSinceIso : windowCovers(cachedSinceIso, requestedSinceIso)
  const head = await getHead(cwd)
  if (head) {
    const hit = exactWindow
      ? exactTouchCache.get(exactTouchKey(cwd, sinceIso, maxCommits))
      : touchCache.get(cwd)
    if (
      hit &&
      hit.head === head &&
      windowMatches(hit.sinceIso, sinceIso) &&
      hit.maxCommits === maxCommits &&
      Date.now() - hit.at <= TOUCH_CACHE_TTL_MS
    ) {
      // A memory hit served with a durable cache warms it too, so the next
      // reload does not have to repeat the git walk.
      if (options.cache && !exactWindow) {
        try {
          await options.cache.set(gitWalkCacheKey(cwd), {
            version: GIT_WALK_CACHE_VERSION,
            head,
            sinceIso: hit.sinceIso,
            maxCommits: hit.maxCommits,
            at: hit.at,
            commitCount: hit.result.commitCount,
            truncated: hit.result.truncated,
            slow: hit.result.slow,
            timestamps: [...hit.result.timestamps],
            commitCounts: [...hit.result.commitCounts],
          })
        } catch {
          // The durable cache is an optimization; never fail the probe for it.
        }
      }
      return {
        ...hit.result,
        timestamps: new Map(hit.result.timestamps),
        commitCounts: new Map(hit.result.commitCounts),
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
        windowMatches(durable.sinceIso, sinceIso) &&
        durable.maxCommits === maxCommits &&
        Date.now() - durable.at <= TOUCH_CACHE_TTL_MS
      ) {
        const result: FileTouchTimestamps = {
          ok: true,
          timestamps: new Map(durable.timestamps),
          commitCounts: new Map(durable.commitCounts ?? []),
          commitCount: durable.commitCount,
          truncated: durable.truncated,
          durationMs: Date.now() - startedAt,
          cached: true,
          slow: durable.slow,
        }
        const now = Date.now()
        if (exactWindow) {
          exactTouchCache.set(exactTouchKey(cwd, sinceIso, maxCommits), {
            head,
            sinceIso: durable.sinceIso,
            maxCommits,
            at: now,
            result,
          })
        } else {
          touchCache.set(cwd, {
            head,
            sinceIso: durable.sinceIso,
            maxCommits,
            at: now,
            result,
          })
        }
        pruneTouchCache(now)
        return result
      }
    }

    const pending = pendingWalks.find(
      (walk) =>
        walk.cwd === cwd &&
        walk.head === head &&
        walk.maxCommits === maxCommits &&
        windowMatches(walk.sinceIso, sinceIso),
    )
    if (pending) {
      const shared = await pending.promise
      return {
        ...shared,
        timestamps: new Map(shared.timestamps),
        commitCounts: new Map(shared.commitCounts),
        durationMs: Date.now() - startedAt,
        cached: shared.ok,
      }
    }
  }

  const walk = (async (): Promise<FileTouchTimestamps> => {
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
      const commitCounts = new Map<string, number>()
      let commitFiles = new Set<string>()
      let commitCount = 0
      let currentTs = 0

      const flushCommit = () => {
        for (const file of commitFiles) {
          commitCounts.set(file, (commitCounts.get(file) ?? 0) + 1)
        }
        commitFiles = new Set()
      }

      for (const line of raw.split(/\r?\n/)) {
        if (line.startsWith("\x1f")) {
          flushCommit()
          currentTs = Number(line.slice(1).trim())
          commitCount++
          continue
        }
        const file = line.trim()
        if (file.length === 0 || currentTs === 0) continue
        if (!commitFiles.has(file)) commitFiles.add(file)
        const existing = timestamps.get(file)
        // --since walks newest-first: first touch wins; max() is belt-and-braces.
        if (existing === undefined || currentTs > existing) timestamps.set(file, currentTs)
      }
      flushCommit()

      const durationMs = Date.now() - startedAt
      const result: FileTouchTimestamps = {
        ok: true,
        timestamps,
        commitCounts,
        commitCount,
        truncated: commitCount >= maxCommits,
        durationMs,
        cached: false,
        slow: durationMs >= GIT_SLOW_WALK_MS,
      }
      if (head) {
        const now = Date.now()
        if (exactWindow) {
          exactTouchCache.set(exactTouchKey(cwd, sinceIso, maxCommits), {
            head,
            sinceIso,
            maxCommits,
            at: now,
            result,
          })
          pruneTouchCache(now)
        } else {
          const previous = touchCache.get(cwd)
          const keepWider =
            previous !== undefined &&
            previous.head === head &&
            previous.maxCommits === maxCommits &&
            now - previous.at <= TOUCH_CACHE_TTL_MS &&
            windowCovers(previous.sinceIso, sinceIso)
          if (!keepWider) {
            touchCache.set(cwd, { head, sinceIso, maxCommits, at: now, result })
            pruneTouchCache(now)
          }
        }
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
              commitCounts: [...commitCounts],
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
        commitCounts: new Map(),
        commitCount: 0,
        truncated: false,
        durationMs,
        cached: false,
        slow: durationMs >= GIT_SLOW_WALK_MS,
        error: String(error),
      }
    }
  })()

  if (!head) return await walk

  const pending: PendingWalk = { cwd, head, sinceIso, maxCommits, promise: walk }
  pendingWalks.push(pending)
  try {
    return await walk
  } finally {
    const index = pendingWalks.indexOf(pending)
    if (index >= 0) pendingWalks.splice(index, 1)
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
    const changed = modifiedRaw
      .split("\n")
      .map((line) => line.trim())
      .filter((line) => line.includes("=>"))
      .map((line) => {
        const relative = line.split("=>").pop()!.trim().replace(/^"|"$/g, "")
        return relative
      })
    const allChanged = modifiedRaw.trim()
    const untracked = untrackedRaw.trim()
    return {
      ok: true,
      changedFiles: allChanged.length > 0 ? allChanged.split("\n") : [],
      renamedFiles: changed,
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
