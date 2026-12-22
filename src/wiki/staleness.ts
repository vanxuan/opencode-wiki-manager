/**
 * Wiki staleness: `sourceRefs` against git reality.
 *
 * A page is STALE when any file sourceRef was committed after the page's
 * `lastReviewed`, or when an uncommitted source is newer than the review.
 * MISSING when the ref no longer exists, DIRTY when that uncommitted source
 * moved after the review, LOW-SIGNAL when only refs that change with every
 * release (AGENTS.md, README.md, LICENSE) moved, and UNVERIFIED when git could
 * not answer (timeout, missing history) so freshness cannot be proven.
 *
 * Cost model: one bounded `git log` per repository that a ref belongs to (the
 * oldest review date sets the window) plus a working-tree check, not one spawn
 * per sourceRef. Walks for different repositories run concurrently, and a
 * short-lived cache keyed by HEAD makes repeat lints cheap.
 */
import { existsSync, realpathSync, statSync } from "node:fs"
import * as path from "node:path"
import {
  GIT_HISTORY_TIMEOUT_MS,
  GIT_SLOW_WALK_MS,
  getFileTouchTimestamps,
  getRepoRoot,
  getWorkingTreeChanges,
  findRenamedPath,
  type FileTouchTimestamps,
  type GitWalkCache,
} from "./git.js"
import type { WikiGraph } from "./graph.js"
import { createSourceResolver, suggestSourceRef, type SourceResolver } from "./source-refs.js"

/** Refs that move with every release and carry no page-specific signal. */
export const LOW_SIGNAL_REFS: ReadonlySet<string> = new Set(["agents.md", "readme.md", "license"])

/** Permitted staleness states of a single sourceRef. */
export type SourceRefState =
  | "fresh"
  | "changed"
  | "dirty"
  | "missing"
  | "low-signal"
  | "unchecked"
  | "unresolved"
  | "unverified"

/** One page's sourceRef evaluated against git and disk. */
export interface SourceRefStatus {
  /** Ref as written in the frontmatter. */
  ref: string
  state: SourceRefState
  /** Newest commit touching the ref (unix seconds), when known. */
  touchedAt?: number
  /** Whether `touchedAt` came from git history or the file mtime fallback. */
  datedBy?: "git" | "mtime"
  /** False when the written ref is an absolute or escaping path. */
  portable: boolean
  /** Logical root that resolved the ref, when any. */
  root?: string
  /** Nearest existing ref, when a missing ref can be fixed mechanically. */
  suggestion?: string
  /** New path when git history shows the missing file was renamed. */
  renamedTo?: string
}

/** Staleness verdict for one wiki page. */
export interface PageStaleness {
  /** Normalized page id. */
  id: string
  /** Raw lastReviewed value as written, if any. */
  lastReviewedRaw?: string
  /** Parsed review date (epoch ms), if any. */
  lastReviewedMs?: number
  /** Overall state: stale > missing > unresolved > unverified > unknown > fresh. */
  state: "fresh" | "stale" | "missing-refs" | "unresolved-refs" | "unverified-refs" | "unknown"
  refs: SourceRefStatus[]
}

/** One repository's history and working-tree probes. */
export interface GitWalkRepo {
  root: string
  commits: number
  /** Commit-history walk time. */
  walkMs: number
  /** Working-tree scan time. */
  dirtyMs: number
  cached: boolean
  /**
   * True when the underlying history walk took at least {@link GIT_SLOW_WALK_MS}
   * (also set on a cache hit, where the original walk was slow).
   */
  slow: boolean
  truncated: boolean
  failed: boolean
  error?: string
}

/** Git probe diagnostics for one staleness pass. */
export interface GitWalkSummary {
  /** Total staleness pass time. */
  durationMs: number
  /** Sum of repository walk and dirty-scan time. */
  gitMs: number
  repos: GitWalkRepo[]
  failed: number
  truncated: number
  cached: number
  /** Number of history walks that took at least {@link GIT_SLOW_WALK_MS}. */
  slow: number
}

/** Options for the staleness pass. */
export interface StalenessOptions {
  /** Max commits walked by the single `git log` (default 500). */
  maxCommits?: number
  /** Injected clock (tests). */
  nowMs?: number
  /** Canonical checkout; defaults to `cwd`. */
  canonical?: string
  /** Explicit logical root map (`root:path` refs). */
  sourceRoots?: Record<string, string>
  /** Prebuilt resolver (host wiring and tests). */
  resolver?: SourceResolver
  /** Only evaluate pages for which this returns true (focused lint). */
  pageFilter?: (id: string) => boolean
  /** Observer for git failures; called once per repository. Must not throw. */
  onWarn?: (message: string, details?: Record<string, unknown>) => void
  /** Durable history-walk cache; survives plugin reloads when the host supplies storage. */
  gitCache?: GitWalkCache
}

/** Result of a staleness pass over a wiki graph. */
export interface StalenessResult {
  /** Per-page verdicts (content pages only). */
  pages: PageStaleness[]
  /** Human-readable caveats: not a git repo, history truncated, git failed. */
  notes: string[]
  /** Git probe counts and timing. */
  git: GitWalkSummary
}

/** An empty staleness result, used when a wiki does not exist. */
export function emptyStalenessResult(): StalenessResult {
  return {
    pages: [],
    notes: [],
    git: { durationMs: 0, gitMs: 0, repos: [], failed: 0, truncated: 0, cached: 0, slow: 0 },
  }
}

/**
 * Resolve a real path so Windows short (8.3) names and casing compare equal.
 * `git rev-parse --show-toplevel` may return the long form while a temp path
 * uses the short form, which would make `path.relative` look like an escape.
 */
function canonicalPath(value: string): string {
  try {
    return realpathSync.native(value)
  } catch {
    return value
  }
}

/** Whether a repo-relative path is the prefix itself or lives under it. */
function underDirectory(file: string, prefix: string): boolean {
  if (prefix.length === 0) return true
  return file === prefix || file.startsWith(`${prefix}/`)
}

/**
 * Newest touch for a file ref (exact match) or a directory ref (any file under
 * it). `git log --name-only` lists files, never directory entries, so a
 * directory must be expanded over the walked path map.
 */
function newestTouch(
  timestamps: Map<string, number> | null,
  repoRel: string,
  directory: boolean,
): number | undefined {
  if (!timestamps) return undefined
  if (!directory) return timestamps.get(repoRel)
  let newest: number | undefined
  for (const [file, timestamp] of timestamps) {
    if (underDirectory(file, repoRel) && (newest === undefined || timestamp > newest)) {
      newest = timestamp
    }
  }
  return newest
}

/**
 * Whether a working-tree change touches a file ref or anything under a
 * directory ref. A directory ref always runs the dirty scan, so its changes are
 * filtered by mtime: an untracked file older than the review cutoff does not
 * make the page dirty.
 */
function isDirty(
  changed: Set<string>,
  repoRel: string,
  directory: boolean,
  cutoff: number | undefined,
  repoRoot: string,
): boolean {
  if (!directory) return changed.has(repoRel)
  for (const file of changed) {
    if (!underDirectory(file, repoRel)) continue
    if (cutoff === undefined) return true
    try {
      const mtimeSec = Math.floor(statSync(path.join(repoRoot, ...file.split("/"))).mtimeMs / 1000)
      if (mtimeSec > cutoff) return true
    } catch {
      // A deleted file has no mtime; treat the deletion as a change.
      return true
    }
  }
  return false
}

interface RepoContext {
  touches: Map<string, number> | null
  dirty: Set<string>
  /** Started once per repository; concurrent callers await the same scan. */
  dirtyPromise?: Promise<void>
  dirtyFailed: boolean
  truncated: boolean
  failed: boolean
  cached: boolean
  slow: boolean
  commits: number
  walkMs: number
  dirtyMs: number
  error?: string
}

/** Compute staleness for every content page in the graph. */
export async function computeStaleness(
  graph: WikiGraph,
  cwd: string,
  options: StalenessOptions = {},
): Promise<StalenessResult> {
  const startedAt = Date.now()
  const notes: string[] = []
  const nowMs = options.nowMs ?? Date.now()
  const maxCommits = options.maxCommits ?? 500
  const allContentPages = [...graph.pages.values()].filter((page) => page.isContent)
  const contentPages = options.pageFilter
    ? allContentPages.filter((page) => options.pageFilter?.(page.id))
    : allContentPages
  const resolver =
    options.resolver ??
    createSourceResolver({
      workspace: cwd,
      canonical: options.canonical ?? cwd,
      ...(options.sourceRoots ? { roots: options.sourceRoots } : {}),
    })

  // Window: one day before the oldest review date (all we need to compare).
  const reviewDates = contentPages
    .map((page) => page.parsed.frontmatter.lastReviewedMs)
    .filter((date): date is number => typeof date === "number")
  const windowStartMs =
    reviewDates.length > 0
      ? Math.min(...reviewDates) - 24 * 3600_000
      : nowMs - 90 * 24 * 3600_000
  const sinceIso = new Date(windowStartMs).toISOString().slice(0, 10)

  const cwdRepoRoot = await getRepoRoot(cwd)
  if (!cwdRepoRoot) {
    notes.push("workspace is not a git repository; refs are compared by file mtime")
  }

  // One bounded history walk per repository that a sourceRef belongs to. Most
  // wikis reference only the workspace repo; external absolute refs (a sibling
  // package, for example) get their own walk instead of being reported fresh.
  const repoContexts = new Map<string, RepoContext>()
  const repoPromises = new Map<string, Promise<RepoContext>>()
  const rootCache = new Map<string, string | null>()
  rootCache.set(cwd, cwdRepoRoot)
  if (cwdRepoRoot) rootCache.set(cwdRepoRoot, cwdRepoRoot)
  if (options.canonical && options.canonical !== cwd) {
    const canonicalRepo = await getRepoRoot(options.canonical)
    rootCache.set(options.canonical, canonicalRepo)
    if (canonicalRepo) rootCache.set(canonicalRepo, canonicalRepo)
  }

  const repoCanonicalCache = new Map<string, string>()
  function canonicalRepoRoot(root: string): string {
    const cached = repoCanonicalCache.get(root)
    if (cached !== undefined) return cached
    const canonical = canonicalPath(root)
    repoCanonicalCache.set(root, canonical)
    return canonical
  }

  /** `.git` is a directory in normal repos and a file in linked worktrees. */
  function hasGitMarker(dir: string): boolean {
    return existsSync(path.join(dir, ".git"))
  }

  async function resolveRepoRoot(dir: string): Promise<string | null> {
    const visited: string[] = []
    let current = dir
    while (true) {
      visited.push(current)
      if (hasGitMarker(current)) {
        const root = await getRepoRoot(current)
        for (const entry of visited) rootCache.set(entry, root)
        return root
      }
      const parent = path.dirname(current)
      if (parent === current) break
      const parentCached = rootCache.get(parent)
      if (parentCached !== undefined) {
        for (const entry of visited) rootCache.set(entry, parentCached)
        return parentCached
      }
      current = parent
    }

    const root = await getRepoRoot(dir)
    for (const entry of visited) rootCache.set(entry, root)
    return root
  }

  /**
   * Repo root for a directory, reusing the nearest cached ancestor. A ref deep
   * inside a checkout must not spawn `git rev-parse` for every source directory;
   * a `.git` marker stops the walk so a nested repository is still discovered.
   */
  const rootPromises = new Map<string, Promise<string | null>>()

  async function repoRootFor(dir: string): Promise<string | null> {
    const cached = rootCache.get(dir)
    if (cached !== undefined) return cached
    const pending = rootPromises.get(dir)
    if (pending) return pending
    const promise = resolveRepoRoot(dir)
    rootPromises.set(dir, promise)
    try {
      return await promise
    } finally {
      rootPromises.delete(dir)
    }
  }

  async function loadRepoContext(root: string): Promise<RepoContext> {
    const log: FileTouchTimestamps = await getFileTouchTimestamps(root, sinceIso, maxCommits, {
      ...(options.gitCache ? { cache: options.gitCache } : {}),
    })
    if (!log.ok) {
      options.onWarn?.("git history walk failed", {
        repo: root,
        durationMs: log.durationMs,
        error: log.error,
      })
    }
    const touches = log.ok
      ? new Map(
          [...log.timestamps].map(([file, timestamp]) => [
            file.replace(/\\/g, "/").toLowerCase(),
            timestamp,
          ]),
        )
      : null
    return {
      touches,
      dirty: new Set(),
      dirtyFailed: false,
      truncated: log.truncated,
      failed: !log.ok,
      cached: log.cached,
      slow: log.slow,
      commits: log.commitCount,
      walkMs: log.durationMs,
      dirtyMs: 0,
      ...(log.error ? { error: log.error } : {}),
    }
  }

  async function scanWorkingTree(context: RepoContext, root: string): Promise<void> {
    // The working-tree scan walks the whole repository and can be expensive on
    // a large checkout (`ls-files --others`). It can only change a verdict when
    // a ref is newer than its review cutoff, so callers skip it otherwise.
    const changes = await getWorkingTreeChanges(root)
    context.dirtyMs += changes.durationMs
    if (!changes.ok) {
      context.dirtyFailed = true
      options.onWarn?.("working-tree scan failed", {
        repo: root,
        durationMs: changes.durationMs,
        error: changes.error,
      })
      return
    }
    for (const list of [changes.changedFiles, changes.untrackedFiles]) {
      for (const repoRel of list) {
        context.dirty.add(repoRel.replace(/\\/g, "/").toLowerCase())
      }
    }
  }

  async function contextFor(root: string, needDirty: boolean): Promise<RepoContext> {
    let existing = repoContexts.get(root)
    if (!existing) {
      const pending = repoPromises.get(root)
      if (pending) {
        existing = await pending
      } else {
        const promise = loadRepoContext(root)
        repoPromises.set(root, promise)
        existing = await promise
      }
      repoContexts.set(root, existing)
    }

    if (needDirty && !existing.dirtyPromise) {
      existing.dirtyPromise = scanWorkingTree(existing, root)
    }
    if (existing.dirtyPromise) await existing.dirtyPromise
    return existing
  }

  let legacyCount = 0
  let mtimeChecked = 0

  const pages = await Promise.all(
    contentPages.map(async (page) => {
      const fm = page.parsed.frontmatter
      const cutoff =
        fm.lastReviewedMs !== undefined
          ? Math.floor((fm.lastReviewedMs + 24 * 3600_000 - 1) / 1000) // Review day counts as reviewed.
          : undefined

      const refs: SourceRefStatus[] = []
      let staleCount = 0
      let missingCount = 0
      let unresolvedCount = 0
      let unverifiedCount = 0

      for (const raw of fm.sourceRefs) {
        const resolved = resolver.resolve(raw)

        if (resolved.kind === "url" || resolved.kind === "home") {
          refs.push({ ref: raw, state: "unchecked", portable: true })
          continue
        }

        if (!resolved.absPath) {
          const root = resolved.root
          const suggestions = root ? resolver.suggestRoot(root) : []
          const match = root
            ? suggestions.find((item) => item.name.toLowerCase() === root.toLowerCase()) ?? suggestions[0]
            : undefined
          const hint = match
            ? ` Sibling checkout "${match.relative}" exists; configure sourceRoots.${root} = "../${match.relative.split("/").pop()}" in wiki-manager.json.`
            : ""
          refs.push({
            ref: raw,
            state: "unresolved",
            portable: resolved.portable,
            ...(root ? { root } : {}),
            ...(hint.trim() ? { suggestion: hint.trim() } : {}),
          })
          unresolvedCount++
          continue
        }

        if (resolved.legacy) legacyCount++

        const absRef = resolved.absPath
        let mtimeMs: number | undefined
        let isDirectory = false
        try {
          const stats = statSync(absRef)
          mtimeMs = stats.mtimeMs
          isDirectory = stats.isDirectory()
        } catch {
          mtimeMs = undefined
        }
        if (mtimeMs === undefined) {
          const suggestion = resolved.portable ? suggestSourceRef(raw, resolver) : undefined
          let renamedTo: string | undefined
          if (resolved.portable) {
            // A file starts at its parent directory; a directory is valid as-is.
            const candidates = [path.dirname(absRef)]
            for (const candidate of candidates) {
              const repo = await repoRootFor(candidate)
              if (!repo) continue
              let relative = path.relative(repo, absRef).replace(/\\/g, "/")
              if (relative.startsWith("..") || path.isAbsolute(relative)) {
                try {
                  const realRepo = realpathSync.native(repo)
                  const realParent = realpathSync.native(candidate)
                  const realRef = path.join(realParent, path.basename(absRef))
                  relative = path.relative(realRepo, realRef).replace(/\\/g, "/")
                } catch {
                  // Fall through to the relative check below.
                }
              }
              if (relative.startsWith("..") || path.isAbsolute(relative)) continue
              const renamed = await findRenamedPath(repo, relative)
              if (renamed) {
                const newAbs = path.join(repo, renamed)
                if (!existsSync(newAbs)) continue
                const suffix = resolved.kind === "logical" && resolved.root
                  ? `${resolved.root}:${renamed}`
                  : resolved.kind === "relative"
                    ? renamed
                    : undefined
                if (suffix) {
                  renamedTo = suffix
                  break
                }
              }
            }
          }
          refs.push({
            ref: raw,
            state: "missing",
            portable: resolved.portable,
            ...(resolved.root ? { root: resolved.root } : {}),
            ...(suggestion ? { suggestion } : {}),
            ...(renamedTo ? { renamedTo } : {}),
          })
          missingCount++
          continue
        }
        const mtimeSec = Math.floor(mtimeMs / 1000)

        // A file can only change its own verdict when it is newer than the
        // review cutoff. A directory's own mtime does not change on a content
        // edit inside it, so directory refs always run the dirty scan when a
        // review cutoff exists.
        const needsDirtyCheck = cutoff !== undefined && (mtimeSec > cutoff || isDirectory)

        // Resolve the ref against its own repository. A directory is a valid
        // ref, so start the lookup at the ref itself; a file starts at its
        // parent. Refs outside every repo fall back to mtime.
        const repoRoot = await repoRootFor(isDirectory ? absRef : path.dirname(absRef))
        let repoRel: string | undefined
        let touched: number | undefined
        let dirty = false
        let context: RepoContext | undefined
        if (repoRoot) {
          const relative = path
            .relative(canonicalRepoRoot(repoRoot), canonicalPath(absRef))
            .replace(/\\/g, "/")
          if (!relative.startsWith("..") && !path.isAbsolute(relative)) {
            repoRel = relative
            const key = relative.toLowerCase()
            context = await contextFor(repoRoot, needsDirtyCheck)
            touched = newestTouch(context.touches, key, isDirectory)
            dirty =
              needsDirtyCheck &&
              isDirty(context.dirty, key, isDirectory, cutoff, repoRoot)
          }
        }

        // A non-git root (a sibling package checkout, for example) cannot be
        // judged by history. Compare mtime to the review date instead of
        // silently reporting fresh.
        let mtimeTouched: number | undefined
        if (!repoRoot) {
          mtimeTouched = mtimeSec
          mtimeChecked++
        }

        // Low-signal suppression is for root-level release churn only. A
        // package-level README is page-specific evidence and must flag.
        const rootRel =
          resolved.kind === "logical" || resolved.kind === "relative" ? resolved.rel : undefined
        const lowSignalKey = (repoRel ?? rootRel ?? absRef).replace(/^\/+/, "").toLowerCase()
        const isLowSignal = !lowSignalKey.includes("/") && LOW_SIGNAL_REFS.has(lowSignalKey)
        // `dirty` is only populated when the ref's mtime is past the cutoff, so
        // it already means "modified in the working tree after the review".
        const dirtyAfterReview = dirty
        const touchedAfterReview =
          touched !== undefined && cutoff !== undefined && touched > cutoff
        const mtimeAfterReview =
          mtimeTouched !== undefined && cutoff !== undefined && mtimeTouched > cutoff
        const moved = touchedAfterReview || dirtyAfterReview || mtimeAfterReview
        const touchedAt = touched ?? mtimeTouched
        const datedBy: "git" | "mtime" | undefined =
          touched !== undefined ? "git" : mtimeTouched !== undefined ? "mtime" : undefined
        const dated = touchedAt !== undefined ? { touchedAt, datedBy } : {}
        const unverified =
          repoRoot !== undefined &&
          context !== undefined &&
          !moved &&
          (context.touches === null || (needsDirtyCheck && context.dirtyFailed))

        if (unverified) {
          refs.push({
            ref: raw,
            state: "unverified",
            portable: resolved.portable,
            ...(resolved.root ? { root: resolved.root } : {}),
          })
          unverifiedCount++
        } else if (moved && isLowSignal) {
          refs.push({
            ref: raw,
            state: "low-signal",
            ...dated,
            portable: resolved.portable,
            ...(resolved.root ? { root: resolved.root } : {}),
          })
        } else if (moved) {
          refs.push({
            ref: raw,
            state: dirtyAfterReview && !touchedAfterReview ? "dirty" : "changed",
            ...dated,
            portable: resolved.portable,
            ...(resolved.root ? { root: resolved.root } : {}),
          })
          staleCount++
        } else {
          refs.push({
            ref: raw,
            state: "fresh",
            ...dated,
            portable: resolved.portable,
            ...(resolved.root ? { root: resolved.root } : {}),
          })
        }
      }

      const state: PageStaleness["state"] =
        staleCount > 0
          ? "stale"
          : missingCount > 0
            ? "missing-refs"
            : unresolvedCount > 0
              ? "unresolved-refs"
              : unverifiedCount > 0
                ? "unverified-refs"
                : fm.lastReviewedMs === undefined
                  ? "unknown"
                  : "fresh"

      return {
        id: page.id,
        lastReviewedRaw: fm.lastReviewedRaw,
        lastReviewedMs: fm.lastReviewedMs,
        state,
        refs,
      } satisfies PageStaleness
    }),
  )

  const flagged = pages.filter(
    (page) =>
      page.state === "stale" ||
      page.state === "missing-refs" ||
      page.state === "unresolved-refs" ||
      page.state === "unverified-refs",
  ).length
  const contexts = [...repoContexts.entries()].sort(([a], [b]) => a.localeCompare(b))
  const gitRepos: GitWalkRepo[] = contexts.map(([root, context]) => ({
    root,
    commits: context.commits,
    walkMs: context.walkMs,
    dirtyMs: context.dirtyMs,
    cached: context.cached,
    slow: context.slow,
    truncated: context.truncated,
    failed: context.failed,
    ...(context.error ? { error: context.error } : {}),
  }))
  const truncatedRepos = gitRepos.filter((repo) => repo.truncated).length
  if (truncatedRepos > 0) {
    notes.push(
      `git history walk hit the ${maxCommits}-commit cap in ${truncatedRepos} repo(s); older changes may be unreported`,
    )
  }
  const failedRepos = gitRepos.filter((repo) => repo.failed).length
  if (failedRepos > 0) {
    notes.push(
      `git history walk failed in ${failedRepos} repo(s); their refs are marked unverified, not fresh`,
    )
  }
  const dirtyFailed = contexts.filter(([, context]) => context.dirtyFailed).length
  if (dirtyFailed > 0) {
    notes.push(
      `working-tree scan failed in ${dirtyFailed} repo(s); refs that needed it are marked unverified`,
    )
  }
  const slowRepos = gitRepos.filter((repo) => repo.slow).length
  if (slowRepos > 0) {
    notes.push(
      `${slowRepos} git history walk(s) took >=${Math.round(GIT_SLOW_WALK_MS / 1000)}s ` +
        `(timeout ${Math.round(GIT_HISTORY_TIMEOUT_MS / 1000)}s); ` +
        "check disk/antivirus pressure and keep the history cache warm",
    )
  }
  const lowSignalOnly = pages.filter(
    (page) => page.state === "fresh" && page.refs.some((ref) => ref.state === "low-signal"),
  ).length
  if (lowSignalOnly > 0) {
    notes.push(
      `${lowSignalOnly} page(s) moved only through low-signal refs (root AGENTS.md/README.md/LICENSE); intentionally not flagged`,
    )
  }
  const unchecked = pages.reduce(
    (sum, page) => sum + page.refs.filter((ref) => ref.state === "unchecked").length,
    0,
  )
  if (unchecked > 0) {
    notes.push(`${unchecked} external or home-relative sourceRef(s) were not checked against git`)
  }
  if (mtimeChecked > 0) {
    notes.push(
      `${mtimeChecked} ref(s) outside git were compared by file mtime; a fresh copy can look newer than its review`,
    )
  }
  if (legacyCount > 0) {
    notes.push(
      `${legacyCount} missing absolute ref(s) were mapped through a source root; rewrite them as root:path`,
    )
  }
  if (contentPages.length === 0 && options.pageFilter) {
    notes.push("no content pages matched the requested focus")
  }
  notes.unshift(`${flagged} of ${pages.length} content page(s) flagged`)

  pages.sort((a, b) => a.id.localeCompare(b.id))
  return {
    pages,
    notes,
    git: {
      durationMs: Date.now() - startedAt,
      gitMs: gitRepos.reduce((sum, repo) => sum + repo.walkMs + repo.dirtyMs, 0),
      repos: gitRepos,
      failed: failedRepos,
      truncated: truncatedRepos,
      cached: gitRepos.filter((repo) => repo.cached).length,
      slow: slowRepos,
    },
  }
}

/** Count helper for summary lines. */
export function stalenessCounts(
  result: StalenessResult,
): Record<PageStaleness["state"], number> {
  const counts: Record<PageStaleness["state"], number> = {
    fresh: 0,
    stale: 0,
    "missing-refs": 0,
    "unresolved-refs": 0,
    "unverified-refs": 0,
    unknown: 0,
  }
  for (const page of result.pages) counts[page.state]++
  return counts
}

/** Format one page's staleness for markdown output. */
export function formatPageStaleness(page: PageStaleness): string[] {
  const lines: string[] = []
  const date = page.lastReviewedRaw ?? "(none)"
  lines.push(`- \`${page.id}\` - ${page.state.toUpperCase()} (lastReviewed ${date})`)

  for (const ref of page.refs) {
    if (ref.state === "fresh" || ref.state === "low-signal" || ref.state === "unchecked") continue
    const when = ref.touchedAt
      ? new Date(ref.touchedAt * 1000).toISOString().slice(0, 10)
      : undefined
    const suffix =
      ref.state === "unresolved"
        ? " (no root mapping on this machine)"
        : ref.state === "unverified"
          ? " (git history unavailable; freshness not verified)"
          : ref.state === "dirty"
            ? " (uncommitted change)"
            : when
              ? ` (${ref.datedBy === "mtime" ? "mtime" : "commit"} ${when})`
              : ""
    const hint =
      ref.renamedTo
        ? ` (renamed to ${ref.renamedTo})`
        : ref.suggestion
          ? ` (${ref.suggestion})`
          : ""
    lines.push(`    ${ref.state}: ${ref.ref}${suffix}${hint}`)
  }

  const low = page.refs.filter((ref) => ref.state === "low-signal")
  if (low.length > 0) {
    lines.push(`    (low-signal churn: ${low.map((ref) => ref.ref).join(", ")})`)
  }

  return lines
}
