/**
 * Portable `sourceRefs`: logical roots resolved against the checkouts on this
 * machine.
 *
 * The wiki is committed and shared, so pages must not contain absolute paths.
 * A ref names a logical root instead:
 *
 * - `workspace` - the checkout this session runs in (worktree or canonical)
 * - `canonical` - the canonical checkout of the project
 * - a package directory beside the canonical checkout, with an optional
 *   `opencode-` prefix (`auto-worktrees` -> `../opencode-auto-worktrees`)
 *
 * Explicit `sourceRoots` entries override discovery. Absolute refs still work
 * for old pages, but are reported as non-portable. When an absolute ref no
 * longer exists, its tail is retried under a known root so a wiki written on
 * another machine keeps working before it is migrated.
 */
import { existsSync, readdirSync, statSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"

/** How a written ref is interpreted. */
export type SourceRefKind = "url" | "home" | "logical" | "absolute" | "relative"

/** A ref split into its logical parts, before any filesystem access. */
export interface ParsedSourceRef {
  /** Ref exactly as written in the frontmatter. */
  raw: string
  kind: SourceRefKind
  /** Logical root name, for `logical` refs. */
  root?: string
  /** Path relative to the root, or the written path for non-logical refs. */
  rel: string
}

/** A ref resolved against this machine, or the reason it could not be. */
export interface ResolvedSourceRef {
  raw: string
  kind: SourceRefKind
  /** Absolute path on this machine, when the ref resolved to one. */
  absPath?: string
  /** Logical root that resolved the ref. */
  root?: string
  /** Path relative to the root (or the written relative path). */
  rel?: string
  /** False when the written ref is an absolute or escaping path. */
  portable: boolean
  /** Set when a logical root has no mapping on this machine. */
  unresolved?: string
  /** True when a missing absolute ref was mapped through a known root. */
  legacy?: boolean
}

/** Inputs for a resolver. All directories are absolute or resolved against `canonical`. */
export interface SourceResolverOptions {
  /** Current checkout (`ctx.location.directory`). */
  workspace: string
  /** Canonical checkout (`ctx.location.project.canonical`). */
  canonical: string
  /** Explicit root name -> directory. Relative values resolve against `canonical`. */
  roots?: Record<string, string>
}

/** One logical root known to a resolver, for diagnostics and suggestions. */
export interface SourceRootInfo {
  name: string
  /** Absolute directory, when the root maps to one on this machine. */
  dir?: string
  source: "workspace" | "canonical" | "configured" | "discovered"
}

/** A nearby root that could satisfy an unresolved logical root. */
export interface SuggestedRoot {
  name: string
  dir: string
  /** Directory relative to the canonical checkout, using `/` separators. */
  relative: string
}

/** Resolve written refs without touching the wiki files. */
export interface SourceResolver {
  resolve(ref: string): ResolvedSourceRef
  /** Root names known without scanning sibling directories. */
  knownRoots(): string[]
  /** All usable roots, including discovered sibling checkouts. */
  listRoots(): SourceRootInfo[]
  /** Existing sibling roots whose name looks like a missing logical root. */
  suggestRoot(name?: string): SuggestedRoot[]
}

/**
 * Root names are identifiers, not paths: no dots, so `file.ts:12-40` stays a
 * line-suffixed file ref instead of being read as root `file.ts`.
 */
const ROOT_NAME = /^[A-Za-z][A-Za-z0-9_-]*$/
const DRIVE = /^[A-Za-z]:/

/** Strip a trailing `:LINE` or `:FROM-TO` suffix for filesystem and git lookup. */
function stripLineSuffix(ref: string): string {
  return ref.replace(/:\d+(?:-\d+)?$/, "")
}

function expandHome(value: string): string {
  if (value === "~") return os.homedir()
  if (value.startsWith("~/") || value.startsWith("~\\")) {
    return path.join(os.homedir(), value.slice(2))
  }
  return value
}

/**
 * Split a ref into kind, root, and relative path. URLs and home-relative paths
 * are external to every checkout; drive letters and leading separators are
 * absolute; a `name:path` prefix is logical.
 */
export function parseSourceRef(ref: string): ParsedSourceRef {
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(ref)) return { raw: ref, kind: "url", rel: ref }
  if (ref === "~" || ref.startsWith("~/") || ref.startsWith("~\\")) {
    return { raw: ref, kind: "home", rel: ref }
  }

  const colon = ref.indexOf(":")
  if (colon > 0) {
    const prefix = ref.slice(0, colon)
    const rest = ref.slice(colon + 1)
    // A single-letter prefix before a path is a Windows drive, not a root.
    const drive = prefix.length === 1 && DRIVE.test(ref)
    if (!drive && ROOT_NAME.test(prefix) && !rest.startsWith("//")) {
      return { raw: ref, kind: "logical", root: prefix, rel: stripLineSuffix(rest) }
    }
  }

  if (DRIVE.test(ref) || ref.startsWith("/") || ref.startsWith("\\\\")) {
    return { raw: ref, kind: "absolute", rel: stripLineSuffix(ref) }
  }

  return { raw: ref, kind: "relative", rel: stripLineSuffix(ref) }
}

function isDirectory(candidate: string): boolean {
  try {
    return statSync(candidate).isDirectory()
  } catch {
    return false
  }
}

/** Create a resolver for one checkout. No directory scan happens until a ref needs it. */
export function createSourceResolver(options: SourceResolverOptions): SourceResolver {
  const workspace = path.resolve(options.workspace)
  const canonical = path.resolve(options.canonical)
  const parent = path.dirname(canonical)

  const explicit = new Map<string, string>()
  for (const [name, raw] of Object.entries(options.roots ?? {})) {
    if (!ROOT_NAME.test(name)) continue
    const value = raw.trim()
    if (!value) continue
    explicit.set(name, path.resolve(canonical, expandHome(value)))
  }

  const rootCache = new Map<string, string | null>()

  function rootDir(name: string): string | null {
    if (name === "workspace") return workspace
    if (name === "canonical") return canonical

    const cached = rootCache.get(name)
    if (cached !== undefined) return cached

    let resolved = explicit.get(name) ?? null
    if (!resolved) {
      const candidates = [path.join(parent, name)]
      if (!name.startsWith("opencode-")) candidates.push(path.join(parent, `opencode-${name}`))
      resolved = candidates.find(isDirectory) ?? null
    }
    rootCache.set(name, resolved)
    return resolved
  }

  /**
   * Map a missing absolute path onto a known root by finding `/<root>/` in it.
   * This is the compatibility bridge for pages written on another machine.
   */
  function legacyMap(absolute: string): ResolvedSourceRef | undefined {
    const normalized = absolute.replace(/\\/g, "/")
    for (const segment of normalized.split("/")) {
      if (!segment || segment === "." || segment === "..") continue
      const dir = rootDir(segment)
      if (!dir) continue
      const marker = `/${segment}/`
      const index = normalized.lastIndexOf(marker)
      if (index < 0) continue
      const tail = normalized.slice(index + marker.length)
      if (!tail) continue
      const candidate = path.join(dir, ...tail.split("/"))
      if (!existsSync(candidate)) continue
      return { raw: absolute, kind: "absolute", absPath: candidate, root: segment, rel: tail, portable: false, legacy: true }
    }
    return undefined
  }

  function resolve(ref: string): ResolvedSourceRef {
    const parsed = parseSourceRef(ref)

    if (parsed.kind === "url" || parsed.kind === "home") {
      return { raw: ref, kind: parsed.kind, rel: parsed.rel, portable: true }
    }

    if (parsed.kind === "logical") {
      const name = parsed.root ?? ""
      const dir = rootDir(name)
      if (!dir) {
        return {
          raw: ref,
          kind: "logical",
          root: name,
          rel: parsed.rel,
          portable: true,
          unresolved: `no source root named "${name}"`,
        }
      }
      const absPath = path.resolve(dir, parsed.rel)
      const rel = path.relative(dir, absPath)
      if (rel.startsWith("..") || path.isAbsolute(rel)) {
        // The syntax is portable, but the resolved path is not: a ref that
        // escapes its logical root must be rejected by the write validator.
        return {
          raw: ref,
          kind: "logical",
          root: name,
          rel: parsed.rel,
          portable: false,
          unresolved: `path escapes the "${name}" root`,
        }
      }
      return {
        raw: ref,
        kind: "logical",
        root: name,
        rel: rel.replace(/\\/g, "/"),
        absPath,
        portable: true,
      }
    }

    if (parsed.kind === "absolute") {
      const absPath =
        DRIVE.test(parsed.rel) || parsed.rel.startsWith("\\\\")
          ? parsed.rel
          : path.resolve(parsed.rel)
      if (existsSync(absPath)) {
        return { raw: ref, kind: "absolute", absPath, rel: parsed.rel, portable: false }
      }
      const legacy = legacyMap(parsed.rel)
      if (legacy) return { ...legacy, raw: ref }
      return { raw: ref, kind: "absolute", absPath, rel: parsed.rel, portable: false }
    }

    const absPath = path.resolve(workspace, parsed.rel)
    const relative = path.relative(workspace, absPath)
    const escapes = relative.startsWith("..") || path.isAbsolute(relative)
    return {
      raw: ref,
      kind: "relative",
      root: "workspace",
      rel: parsed.rel,
      absPath,
      portable: !escapes,
    }
  }

  function rootSource(name: string): "workspace" | "canonical" | "configured" | "discovered" {
    if (name === "workspace") return "workspace"
    if (name === "canonical") return "canonical"
    if (explicit.has(name)) return "configured"
    return "discovered"
  }

  function discoveredRoots(): { name: string; dir: string }[] {
    const found: { name: string; dir: string }[] = []
    let entries: string[]
    try {
      entries = readdirSync(parent)
    } catch {
      return found
    }
    for (const entry of entries.sort((a, b) => a.localeCompare(b))) {
      if (!ROOT_NAME.test(entry)) continue
      const dir = path.join(parent, entry)
      if (!isDirectory(dir)) continue
      if (path.resolve(dir) === workspace || path.resolve(dir) === canonical) continue
      const name = entry.startsWith("opencode-") ? entry.slice("opencode-".length) : entry
      if (!ROOT_NAME.test(name)) continue
      if (found.some((item) => item.name === name)) continue
      found.push({ name, dir })
    }
    return found
  }

  function listRoots(): SourceRootInfo[] {
    const roots: SourceRootInfo[] = []
    const seen = new Set<string>()
    const add = (name: string, dir?: string) => {
      if (seen.has(name)) return
      seen.add(name)
      roots.push({ name, ...(dir ? { dir } : {}), source: rootSource(name) })
    }
    for (const name of explicit.keys()) add(name, rootDir(name) ?? undefined)
    add("workspace", workspace)
    add("canonical", canonical)
    for (const entry of discoveredRoots()) {
      if (seen.has(entry.name)) continue
      add(entry.name, rootDir(entry.name) ?? entry.dir)
    }
    return roots.sort((left, right) => left.name.localeCompare(right.name))
  }

  function suggestRoot(name?: string): SuggestedRoot[] {
    const needle = name?.toLowerCase() ?? ""
    const suggestions: SuggestedRoot[] = []
    for (const entry of discoveredRoots()) {
      if (entry.name === "workspace" || entry.name === "canonical") continue
      if (needle && !entry.name.toLowerCase().includes(needle)) continue
      const relative = path.relative(canonical, entry.dir).replace(/\\/g, "/")
      suggestions.push({ name: entry.name, dir: entry.dir, relative })
    }
    return suggestions.sort((left, right) => {
      const leftStarts = needle && left.name.toLowerCase().startsWith(needle) ? 0 : 1
      const rightStarts = needle && right.name.toLowerCase().startsWith(needle) ? 0 : 1
      return leftStarts - rightStarts || left.name.localeCompare(right.name)
    })
  }

  return {
    resolve,
    knownRoots() {
      const names = new Set<string>(["workspace", "canonical", ...explicit.keys()])
      return [...names].sort()
    },
    listRoots,
    suggestRoot,
  }
}

/**
 * Suggest a nearby ref when a sourceRef is missing: promote a leading segment
 * to a logical root (`magento/app/...` -> `magento:app/...`) or drop a
 * redundant leading directory inside the same root (`workspace:web/src/...` ->
 * `workspace:src/...`). Only propose a candidate whose file exists.
 */
export function suggestSourceRef(raw: string, resolver: SourceResolver): string | undefined {
  const parsed = parseSourceRef(raw)
  const lineSuffix = /:\d+(?:-\d+)?$/.exec(raw)?.[0] ?? ""
  const segments = parsed.rel.split("/").filter(Boolean)
  if (segments.length < 2) return undefined
  const [first, ...rest] = segments
  const suffix = `${rest.join("/")}${lineSuffix}`
  const candidates: string[] = []
  if (parsed.kind === "relative") {
    candidates.push(`${first}:${suffix}`, `workspace:${suffix}`)
  } else if (parsed.kind === "logical" && parsed.root) {
    candidates.push(`${parsed.root}:${suffix}`, `${first}:${suffix}`)
  }
  for (const candidate of candidates) {
    if (candidate === raw) continue
    const resolved = resolver.resolve(candidate)
    if (resolved.portable && resolved.absPath && existsSync(resolved.absPath)) return candidate
  }
  return undefined
}
