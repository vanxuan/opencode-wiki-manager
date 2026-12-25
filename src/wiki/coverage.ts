/**
 * Coverage feedback for the wiki.
 *
 * - A durable per-workspace backlog remembers paths requested by `wiki_context`
 *   that no page references yet, so the next capture has concrete targets.
 * - Hot uncovered files are computed from the bounded git churn walk: files
 *   changed most in the last N days that no page's `sourceRefs` covers.
 *
 * Both are advisory. Storage failures are swallowed; nothing here blocks a tool.
 */
import { createHash } from "node:crypto"
import { realpathSync, statSync } from "node:fs"
import * as path from "node:path"
import {
  getFileTouchTimestamps,
  getRepoRoot,
  type GitWalkCache,
  type JsonCacheStorage,
} from "./git.js"
import type { WikiGraph } from "./graph.js"
import { createSourceResolver, type SourceResolver } from "./source-refs.js"

/** One path requested by `wiki_context` that no wiki page covers. */
export interface CoverageEntry {
  path: string
  /** Times the gap was reported. */
  count: number
  firstSeen: number
  lastSeen: number
}

/** Durable coverage-gap backlog for one workspace. */
export interface CoverageStore {
  /** Record missing paths (increment counts) and prune paths that are now covered. */
  record(paths: readonly string[], covered?: readonly string[], at?: number): Promise<void>
  list(): Promise<CoverageEntry[]>
}

const COVERAGE_VERSION = 1
const COVERAGE_KEY_PREFIX = "coverage.v1."
const MAX_COVERAGE_ENTRIES = 200
const MAX_COVERAGE_COUNT = 999
const MAX_PATH_CHARS = 200

function normalizeKey(raw: string): string {
  const slashes = process.platform === "win32" ? raw.replace(/\\/g, "/") : raw
  const cleaned = slashes.trim().replace(/^\.\//, "").replace(/\/+$/, "")
  return process.platform === "win32" ? cleaned.toLowerCase() : cleaned
}

function cleanPath(raw: string): string {
  return raw.trim().replace(/^\.\//, "").slice(0, MAX_PATH_CHARS)
}

function workspaceKey(workspace: string): string {
  const resolved = path.resolve(workspace)
  const normalized = (process.platform === "win32" ? resolved.replace(/\\/g, "/") : resolved).replace(/\/+$/, "")
  const stable = process.platform === "win32" ? normalized.toLowerCase() : normalized
  return createHash("sha256").update(stable).digest("hex").slice(0, 32)
}

function sortEntries(entries: CoverageEntry[]): CoverageEntry[] {
  return entries.sort(
    (left, right) =>
      right.count - left.count ||
      right.lastSeen - left.lastSeen ||
      left.path.localeCompare(right.path),
  )
}

function parseCoverage(value: unknown): CoverageEntry[] | undefined {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return undefined
  const record = value as Record<string, unknown>
  if (record.version !== COVERAGE_VERSION || !Array.isArray(record.entries)) return undefined
  const entries: CoverageEntry[] = []
  for (const item of record.entries) {
    if (entries.length >= MAX_COVERAGE_ENTRIES) break
    if (item === null || typeof item !== "object" || Array.isArray(item)) continue
    const entry = item as Record<string, unknown>
    if (typeof entry.path !== "string" || entry.path.trim().length === 0) continue
    if (typeof entry.count !== "number" || !Number.isFinite(entry.count)) continue
    if (typeof entry.firstSeen !== "number" || !Number.isFinite(entry.firstSeen)) continue
    if (typeof entry.lastSeen !== "number" || !Number.isFinite(entry.lastSeen)) continue
    entries.push({
      path: entry.path,
      count: Math.max(1, Math.min(MAX_COVERAGE_COUNT, Math.floor(entry.count))),
      firstSeen: entry.firstSeen,
      lastSeen: entry.lastSeen,
    })
  }
  return entries
}

/**
 * Create the durable backlog store for a workspace, or undefined when the host
 * has no plugin storage.
 */
export function createCoverageStore(
  storage: JsonCacheStorage | undefined,
  workspace: string,
): CoverageStore | undefined {
  if (!storage) return undefined
  const key = `${COVERAGE_KEY_PREFIX}${workspaceKey(workspace)}`
  let queue: Promise<void> = Promise.resolve()

  const load = async (): Promise<CoverageEntry[]> => {
    try {
      return parseCoverage(await storage.get(key)) ?? []
    } catch {
      return []
    }
  }

  return {
    record(paths, covered, at = Date.now()) {
      const missing = [...new Set((paths ?? []).map(cleanPath).filter(Boolean))]
      const coveredKeys = new Set(
        (covered ?? []).map((value) => normalizeKey(cleanPath(value))).filter(Boolean),
      )
      if (missing.length === 0 && coveredKeys.size === 0) return Promise.resolve()

      const task = queue.then(async () => {
        const map = new Map<string, CoverageEntry>()
        for (const entry of await load()) {
          const normalized = normalizeKey(entry.path)
          if (!normalized || coveredKeys.has(normalized)) continue
          map.set(normalized, entry)
        }
        for (const raw of missing) {
          const normalized = normalizeKey(raw)
          if (!normalized || coveredKeys.has(normalized)) continue
          const current = map.get(normalized)
          if (current) {
            map.set(normalized, {
              path: raw,
              count: Math.min(MAX_COVERAGE_COUNT, current.count + 1),
              firstSeen: Math.min(current.firstSeen, at),
              lastSeen: Math.max(current.lastSeen, at),
            })
          } else {
            map.set(normalized, { path: raw, count: 1, firstSeen: at, lastSeen: at })
          }
        }
        const entries = sortEntries([...map.values()]).slice(0, MAX_COVERAGE_ENTRIES)
        try {
          await storage.set(key, { version: COVERAGE_VERSION, entries })
        } catch {
          // The backlog is advisory; storage failures must not affect tools.
        }
      })
      queue = task.catch(() => undefined)
      return queue
    },

    async list() {
      await queue
      return sortEntries(await load())
    },
  }
}

/** One hot file: changed often in the window and not referenced by any page. */
export interface HotUncoveredFile {
  /** Repo-relative path, posix separators. */
  path: string
  /** Commits touching the file inside the walk window. */
  commits: number
}

/** Result of the hot-uncovered-files probe. */
export interface HotUncoveredResult {
  ok: boolean
  /** Window length in days that was requested. */
  days: number
  files: HotUncoveredFile[]
  truncated?: boolean
  error?: string
}

export interface HotUncoveredInput {
  graph: WikiGraph
  workspace: string
  resolver?: SourceResolver
  /** Window in days (default 14, 1-365). */
  days?: number
  /** Max commits in the history walk (default 500). */
  maxCommits?: number
  /** Max files returned (default 10, 1-50). */
  limit?: number
  /** Injected clock (tests). */
  nowMs?: number
  /** Durable history-walk cache shared with lint. */
  gitCache?: GitWalkCache
}

const HOT_EXCLUDED_SEGMENTS = new Set([
  "node_modules",
  "dist",
  "build",
  "coverage",
  ".next",
  "vendor",
  "target",
  ".git",
])
const HOT_EXCLUDED_FILES = new Set([
  "package-lock.json",
  "yarn.lock",
  "pnpm-lock.yaml",
  "composer.lock",
  "go.sum",
])
const HOT_LOW_SIGNAL_FILES = new Set(["readme.md", "agents.md", "license"])
const HOT_BINARY = /\.(png|jpe?g|gif|webp|svg|ico|pdf|zip|gz|woff2?|ttf|eot|mp4|mov)$/i

/**
 * Resolve symlinks and Windows 8.3 short names in the existing prefix of a
 * path. git reports canonical long paths while temp/workspace paths may use
 * short names, so relative-path checks must compare resolved forms.
 */
function realLoose(target: string): string {
  try {
    return realpathSync.native(target)
  } catch {
    const parent = path.dirname(target)
    if (parent === target) return path.resolve(target)
    return path.join(realLoose(parent), path.basename(target))
  }
}

function repoRelative(root: string, target: string): string | undefined {
  const relative = path.relative(realLoose(root), realLoose(target))
  // Only Windows treats both separators alike; POSIX backslashes are filename chars.
  const posix = process.platform === "win32" ? relative.replace(/\\/g, "/") : relative
  if (!posix || posix === ".." || posix.startsWith("../") || path.isAbsolute(posix)) return undefined
  return posix.replace(/^\.\//, "")
}

function wikiRelative(wikiDir: string, repoRoot: string): string | undefined {
  return repoRelative(repoRoot, wikiDir)?.toLowerCase()
}

function isExcludedHotFile(file: string, wikiRel: string | undefined): boolean {
  const lower = file.toLowerCase()
  if (wikiRel && (lower === wikiRel || lower.startsWith(`${wikiRel}/`))) return true
  const segments = lower.split("/")
  if (segments.some((segment) => HOT_EXCLUDED_SEGMENTS.has(segment))) return true
  const base = segments.at(-1) ?? ""
  if (HOT_EXCLUDED_FILES.has(base)) return true
  if (segments.length === 1 && HOT_LOW_SIGNAL_FILES.has(base)) return true
  return HOT_BINARY.test(lower)
}

function coveredMatcher(
  graph: WikiGraph,
  resolver: SourceResolver | undefined,
  repoRoot: string,
): (repoRelativeKey: string) => boolean {
  const exact = new Set<string>()
  const directories: string[] = []
  for (const page of graph.pages.values()) {
    if (!page.isContent) continue
    for (const raw of page.parsed.frontmatter.sourceRefs) {
      const absPath = resolver?.resolve(raw).absPath
      if (!absPath) continue
      const key = repoRelative(repoRoot, absPath)
      if (!key) continue
      let isDirectory = raw.replace(/^[^:]+:/, "").trim().endsWith("/")
      try {
        isDirectory = isDirectory || statSync(absPath).isDirectory()
      } catch {
        // A missing ref still counts as a file unless it was written as a directory.
      }
      if (key.length === 0) continue
      const normalized = process.platform === "win32" ? key.toLowerCase() : key
      if (isDirectory) directories.push(normalized)
      else exact.add(normalized)
    }
  }
  return (repoRelativeKey: string): boolean => {
    if (exact.has(repoRelativeKey)) return true
    return directories.some(
      (directory) => directory === "" || repoRelativeKey === directory || repoRelativeKey.startsWith(`${directory}/`),
    )
  }
}

/**
 * Find files changed most in the last `days` that no content page's
 * `sourceRefs` covers. Uses the same bounded git walk cache as staleness.
 */
export async function computeHotUncovered(input: HotUncoveredInput): Promise<HotUncoveredResult> {
  const days = Math.max(1, Math.min(365, Math.floor(input.days ?? 14)))
  const maxCommits = Math.max(1, Math.min(20_000, Math.floor(input.maxCommits ?? 500)))
  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 10)))
  const repoRoot = await getRepoRoot(input.workspace)
  if (!repoRoot) {
    return { ok: false, days, files: [], error: "workspace is not a git repository" }
  }
  const sinceIso = new Date((input.nowMs ?? Date.now()) - days * 86_400_000).toISOString().slice(0, 10)
  const walk = await getFileTouchTimestamps(
    repoRoot,
    sinceIso,
    maxCommits,
    {
      // Commit counts depend on the exact window; do not reuse a wider
      // staleness walk that would count commits before the hot window.
      exactWindow: true,
      ...(input.gitCache ? { cache: input.gitCache } : {}),
    },
  )
  if (!walk.ok) {
    return { ok: false, days, files: [], ...(walk.error ? { error: walk.error } : {}) }
  }

  const resolver =
    input.resolver ??
    createSourceResolver({ workspace: input.workspace, canonical: input.workspace })
  const caseFold = process.platform === "win32"
  const isCovered = coveredMatcher(input.graph, resolver, repoRoot)
  const wikiRel = wikiRelative(input.graph.wikiDir, repoRoot)
  const files: HotUncoveredFile[] = []
  for (const [rawPath, commits] of walk.commitCounts) {
    if (commits <= 0) continue
    const file = process.platform === "win32" ? rawPath.replace(/\\/g, "/") : rawPath
    if (isExcludedHotFile(file, wikiRel)) continue
    if (isCovered(caseFold ? file.toLowerCase() : file)) continue
    files.push({ path: file, commits })
  }
  files.sort((left, right) => right.commits - left.commits || left.path.localeCompare(right.path))
  return {
    ok: true,
    days,
    files: files.slice(0, limit),
    ...(walk.truncated ? { truncated: true } : {}),
  }
}
