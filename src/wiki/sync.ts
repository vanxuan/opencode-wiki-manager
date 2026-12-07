/** Worktree-versus-canonical wiki comparison. Read-only and capped. */
import { createHash } from "node:crypto"
import { existsSync } from "node:fs"
import { buildWikiGraph, getWikiGraph } from "./graph.js"

export interface WikiContentComparison {
  enabled: boolean
  canonicalDir?: string
  reason?: string
  same: number
  localOnly: string[]
  canonicalOnly: string[]
  diverged: string[]
  truncated: boolean
}

function hash(content: string): string {
  return createHash("sha1").update(content).digest("hex")
}

/**
 * Compare content pages by id and SHA-1. Used by `wiki_status` and by the
 * brief's worktree warning; never writes or merges anything.
 */
export function compareWikiContent(
  localDir: string,
  canonicalDir: string | undefined,
  maxPages = 500,
): WikiContentComparison {
  if (!canonicalDir || !existsSync(canonicalDir)) {
    return { enabled: false, same: 0, localOnly: [], canonicalOnly: [], diverged: [], truncated: false }
  }

  const local = getWikiGraph(localDir, { maxPages })
  let canonical
  try {
    canonical = buildWikiGraph(canonicalDir, { maxPages })
  } catch {
    return { enabled: false, canonicalDir, reason: "The canonical wiki could not be read.", same: 0, localOnly: [], canonicalOnly: [], diverged: [], truncated: false }
  }
  if (canonical.wikiDir === local.wikiDir) {
    return { enabled: false, canonicalDir, reason: "The current checkout is canonical.", same: 0, localOnly: [], canonicalOnly: [], diverged: [], truncated: false }
  }

  const localIds = new Set<string>()
  const canonicalIds = new Set<string>()
  const same: string[] = []
  const diverged: string[] = []

  for (const [id, node] of local.pages) {
    if (!node.isContent) continue
    localIds.add(id)
    const other = canonical.pages.get(id)
    if (!other?.isContent) continue
    canonicalIds.add(id)
    if (hash(node.content) === hash(other.content)) same.push(id)
    else diverged.push(id)
  }

  const canonicalOnly: string[] = []
  for (const [id, node] of canonical.pages) {
    if (!node.isContent) continue
    canonicalIds.add(id)
    if (!localIds.has(id)) canonicalOnly.push(id)
  }

  const localOnly = [...localIds].filter((id) => !canonicalIds.has(id))
  const limit = Math.max(1, Math.min(maxPages, 200))
  const cap = (values: string[]) => values.slice(0, limit)

  return {
    enabled: true,
    canonicalDir,
    same: same.length,
    localOnly: cap(localOnly.sort()),
    canonicalOnly: cap(canonicalOnly.sort()),
    diverged: cap(diverged.sort()),
    truncated: localOnly.length > limit || canonicalOnly.length > limit || diverged.length > limit,
  }
}

/** Count-only page-set drift, cheap enough for a brief on a small wiki. */
export function pageSetDrift(localDir: string, canonicalDir: string | undefined): { localOnly: number; canonicalOnly: number } | undefined {
  if (!canonicalDir || !existsSync(canonicalDir)) return undefined
  const local = getWikiGraph(localDir)
  let canonical
  try {
    canonical = buildWikiGraph(canonicalDir)
  } catch {
    return undefined
  }
  if (canonical.wikiDir === local.wikiDir) return undefined
  let localOnly = 0
  let canonicalOnly = 0
  for (const [id, node] of local.pages) if (node.isContent && !canonical.pages.get(id)?.isContent) localOnly += 1
  for (const [id, node] of canonical.pages) if (node.isContent && !local.pages.get(id)?.isContent) canonicalOnly += 1
  return { localOnly, canonicalOnly }
}
