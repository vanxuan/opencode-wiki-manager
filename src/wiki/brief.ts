/**
 * Build a small, task-oriented wiki brief for `wiki_context`.
 *
 * The brief is deliberately not a page dump: it carries the reasons a page
 * matched, one or two useful sections, related links, coverage gaps, and cheap
 * graph health. Git staleness is opt-in.
 */
import type { WikiGraph } from "./graph.js"
import { searchWiki, type WikiSearchHit } from "./search.js"
import type { GitWalkCache } from "./git.js"
import { computeStaleness } from "./staleness.js"
import type { WikiRecordKind } from "./records.js"
import type { SourceResolver } from "./source-refs.js"
import { compareWikiContent, type WikiContentComparison } from "./sync.js"

export interface WikiBriefInput {
  graph: WikiGraph
  displayDir: string
  workspace: string
  resolver?: SourceResolver
  canonicalDir?: string
  query?: string
  paths?: string[]
  tags?: string[]
  /** Restrict hits to one typed record kind. */
  kind?: WikiRecordKind
  budgetTokens?: number
  limit?: number
  freshness?: "none" | "top"
  /** Durable history-walk cache for freshness probes. */
  gitCache?: GitWalkCache
  /** Injected clock for review age and staleness (tests). */
  nowMs?: number
}

export interface WikiBriefResult {
  text: string
  hits: WikiSearchHit[]
  missingPaths: string[]
  tokens: number
  /** Requested freshness mode, logged so slow briefs are attributable. */
  freshness: "none" | "top"
  /** Wall-clock and git time spent on the optional freshness probe. */
  freshMs?: number
  freshGitMs?: number
  freshCached?: number
  /** Hits added by missingPath term fallback (not matched on sourceRefs). */
  fallbackHits: number
}

const GOTCHA = /gotcha|decision|constraint|pitfall|tradeoff|lesson|limitation/i
const MAX_EXCERPT = 520

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}...` : flat
}

function tokens(text: string): number {
  return Math.ceil(text.length / 4)
}

function relatedPages(graph: WikiGraph, top: WikiSearchHit[], limit: number): string[] {
  const seen = new Set(top.map((hit) => hit.page))
  const related: string[] = []
  for (const hit of top) {
    const node = graph.pages.get(hit.page)
    if (!node) continue
    for (const id of [...node.outbound, ...node.inbound]) {
      if (seen.has(id) || related.includes(id)) continue
      if (!graph.pages.get(id)?.isContent) continue
      related.push(id)
      if (related.length >= limit) return related
    }
  }
  return related
}

const PATH_STOPWORDS = new Set([
  "src", "app", "lib", "components", "component", "pages", "page", "index", "route", "routes",
  "api", "internal", "pkg", "cmd", "dist", "build", "test", "tests", "public", "assets", "types",
  "utils", "util", "hooks", "styles", "shared", "core", "common", "server", "client",
])

function pathQueryTerms(rawPath: string): string[] {
  const segments = rawPath.replace(/\\/g, "/").split("/")
  const terms: string[] = []
  for (const segment of segments) {
    const withoutExt = segment.replace(/\.[A-Za-z0-9]+$/, "")
    for (const word of withoutExt.split(/[^A-Za-z0-9]+/)) {
      const lower = word.toLowerCase()
      if (lower.length < 3 || PATH_STOPWORDS.has(lower) || /^\d+$/.test(lower)) continue
      if (!terms.includes(lower)) terms.push(lower)
    }
  }
  return terms
}

/**
 * When a requested source path is not referenced by any page, fall back to
 * search on the path's own words so the brief still points at plausible pages
 * whose sourceRefs may be absent or phrased differently.
 */
function fallbackHitsForPaths(
  graph: WikiGraph,
  missingPaths: readonly string[],
  existingHits: readonly WikiSearchHit[],
  workspace: string,
  resolver: SourceResolver | undefined,
  limit: number,
): WikiSearchHit[] {
  if (limit <= 0) return []
  const seen = new Set(existingHits.map((hit) => hit.page))
  const fallback: WikiSearchHit[] = []
  for (const rawPath of missingPaths) {
    const terms = pathQueryTerms(rawPath)
    if (terms.length === 0) continue
    const search = searchWiki(
      graph,
      { query: terms.slice(0, 8).join(" "), limit: Math.max(2, Math.min(4, limit)) },
      { resolver, workspace },
    )
    for (const hit of search.hits) {
      if (seen.has(hit.page)) continue
      seen.add(hit.page)
      fallback.push({
        ...hit,
        why: [`missing path fallback: ${rawPath}`, ...hit.why].slice(0, 4),
      })
      if (fallback.length >= limit) return fallback
    }
  }
  return fallback
}

function sharedRefPages(graph: WikiGraph, hits: readonly WikiSearchHit[], limit: number): { page: string; ref: string }[] {
  const seen = new Set(hits.map((hit) => hit.page))
  const refOwners = new Map<string, Set<string>>()
  for (const page of graph.pages.values()) {
    if (!page.isContent) continue
    for (const ref of page.parsed.frontmatter.sourceRefs) {
      const key = ref.toLowerCase()
      const owners = refOwners.get(key) ?? new Set<string>()
      owners.add(page.id)
      refOwners.set(key, owners)
    }
  }
  const result: { page: string; ref: string }[] = []
  for (const hit of hits) {
    for (const ref of hit.sourceRefs) {
      const owners = refOwners.get(ref.toLowerCase())
      if (!owners || owners.size < 2) continue
      for (const owner of [...owners].sort()) {
        if (seen.has(owner)) continue
        seen.add(owner)
        result.push({ page: owner, ref })
        if (result.length >= limit) return result
      }
    }
  }
  return result
}

function bestExtraSection(graph: WikiGraph, hit: WikiSearchHit): { heading: string; text: string } | undefined {
  const node = graph.pages.get(hit.page)
  if (!node) return undefined
  return node.parsed.sections.find((section) => section.heading.length > 0 && GOTCHA.test(section.heading))
}

function daysSinceReview(raw: string | undefined, nowMs: number): number | undefined {
  if (!raw) return undefined
  const iso = /^(\d{4})-(\d{2})-(\d{2})/.exec(raw.trim())
  if (iso) {
    const reviewedMs = Date.UTC(Number(iso[1]), Number(iso[2]) - 1, Number(iso[3]))
    return Math.max(0, Math.floor((nowMs - reviewedMs) / 86_400_000))
  }
  const parsed = Date.parse(raw)
  return Number.isFinite(parsed) ? Math.max(0, Math.floor((nowMs - parsed) / 86_400_000)) : undefined
}

function sectionOutline(graph: WikiGraph, hit: WikiSearchHit): string | undefined {
  const node = graph.pages.get(hit.page)
  if (!node) return undefined
  const headings = node.parsed.sections
    .filter((section) => section.level === 2 && section.heading.trim().length > 0)
    .map((section) => section.heading.trim())
  const unique = [...new Set(headings)]
  return unique.length > 0 ? unique.slice(0, 8).join(", ") : undefined
}

function driftSummary(drift: WikiContentComparison): string | undefined {
  if (!drift.enabled) return undefined
  const parts: string[] = []
  if (drift.diverged.length > 0) parts.push(`${drift.diverged.length} diverged`)
  if (drift.localOnly.length > 0) parts.push(`${drift.localOnly.length} local-only`)
  if (drift.canonicalOnly.length > 0) parts.push(`${drift.canonicalOnly.length} canonical-only`)
  if (parts.length === 0) return undefined
  return `Worktree wiki differs from canonical (${parts.join(", ")}${drift.truncated ? ", lists capped" : ""}). Run \`/wiki sync\` for merge and commit steps.`
}

/**
 * Build a compact brief. The returned text is already capped to roughly
 * `budgetTokens` using a 4 characters/token estimate.
 */
export async function buildWikiBrief(input: WikiBriefInput): Promise<WikiBriefResult> {
  const limit = Math.max(1, Math.min(10, Math.floor(input.limit ?? 4)))
  const budget = Math.max(250, Math.min(8_000, Math.floor(input.budgetTokens ?? 1_500)))
  const paths = [...new Set((input.paths ?? []).map((value) => value.trim()).filter(Boolean))]
  const tags = [...new Set((input.tags ?? []).map((value) => value.trim()).filter(Boolean))]
  const query = input.query?.trim() ?? ""
  const nowMs = input.nowMs ?? Date.now()

  const search = searchWiki(
    input.graph,
    { query, paths, tags, ...(input.kind ? { kind: input.kind } : {}), limit: Math.max(limit * 2, 8) },
    { resolver: input.resolver, workspace: input.workspace },
  )
  const initialHits = search.hits.slice(0, limit)
  const missingPaths = paths.filter((candidate) => {
    const one = searchWiki(
      input.graph,
      { paths: [candidate], limit: 1 },
      { resolver: input.resolver, workspace: input.workspace },
    )
    return one.hits.length === 0
  })
  const remaining = limit - initialHits.length
  const fallbackHits = missingPaths.length > 0 && remaining > 0
    ? fallbackHitsForPaths(
        input.graph,
        missingPaths,
        initialHits,
        input.workspace,
        input.resolver,
        remaining,
      )
    : []
  const hits = [...initialHits, ...fallbackHits]
  const topIds = new Set(hits.map((hit) => hit.page))

  const freshness: "none" | "top" = input.freshness === "top" ? "top" : "none"
  let freshMs: number | undefined
  let freshGitMs: number | undefined
  let freshCached: number | undefined
  const freshnessStates = new Map<string, string>()
  let freshnessBlock: string | undefined
  if (freshness === "top" && topIds.size > 0) {
    const freshStartedAt = Date.now()
    try {
      const stale = await computeStaleness(input.graph, input.workspace, {
        resolver: input.resolver,
        pageFilter: (id) => topIds.has(id),
        maxCommits: 100,
        nowMs,
        ...(input.gitCache ? { gitCache: input.gitCache } : {}),
      })
      freshMs = Date.now() - freshStartedAt
      freshGitMs = stale.git.gitMs
      freshCached = stale.git.cached
      for (const page of stale.pages) freshnessStates.set(page.id, page.state)
      const states = stale.pages.map((page) => `${page.id}: ${page.state}`)
      if (states.length > 0) freshnessBlock = `Freshness: ${states.join(" | ")}`
    } catch {
      freshMs = Date.now() - freshStartedAt
      freshnessBlock = "Freshness: unavailable (git probe failed)."
    }
  }

  const blocks: string[] = []
  const stats = [
    `${input.displayDir}`,
    `${[...input.graph.pages.values()].filter((page) => page.isContent).length} content page(s)`,
  ]
  if (search.terms.length > 0) stats.push(`${search.terms.length} query term(s)`)
  const drift = compareWikiContent(input.graph.wikiDir, input.canonicalDir)
  if (drift.enabled) {
    const localOnly = drift.localOnly.length
    const canonicalOnly = drift.canonicalOnly.length
    const differs = localOnly + canonicalOnly + drift.diverged.length
    if (localOnly > 0 || canonicalOnly > 0) {
      stats.push(`worktree page set: +${localOnly}/-${canonicalOnly} vs canonical`)
    }
    if (differs > 0) stats.push(`${differs} page(s) differ from canonical`)
  }
  blocks.push(`## Wiki brief\n${stats.join(" | ")}`)

  if (hits.length === 0) {
    blocks.push(
      search.catalog
        ? "No pages matched. Use `wiki_search` with a topic or `wiki_ingest` to capture a durable finding."
        : "No page matched this task. Capture a durable finding with `wiki_ingest` after the work.",
    )
  }

  for (const hit of hits) {
    const node = input.graph.pages.get(hit.page)
    const age = daysSinceReview(hit.lastReviewed, nowMs)
    const state = freshnessStates.get(hit.page)
    const reviewed = `${hit.lastReviewed ?? "unknown"}${age !== undefined ? ` (${age}d ago)` : ""}${state ? ` | ${state}` : ""}`
    const lines = [
      `### [[${hit.page}]] - ${hit.title}`,
      `kind: ${hit.kind}`,
      `why: ${hit.why.join("; ")}`,
      `reviewed: ${reviewed}`,
    ]
    if (hit.sourceRefs.length > 0) lines.push(`refs: ${hit.sourceRefs.join(", ")}`)
    const outline = sectionOutline(input.graph, hit)
    if (outline) lines.push(`sections: ${outline}`)
    if (hit.section.length > 0) lines.push(`#### ${hit.section}`)
    lines.push(clip(hit.snippet, MAX_EXCERPT))

    const extra = node ? bestExtraSection(input.graph, hit) : undefined
    if (extra && extra.heading !== hit.section) {
      lines.push(`#### ${extra.heading}\n${clip(extra.text, 280)}`)
    }
    blocks.push(lines.join("\n"))
  }

  const driftNote = driftSummary(drift)
  if (driftNote) blocks.push(driftNote)

  const related = relatedPages(input.graph, hits, 6)
  const sharedRefs = sharedRefPages(input.graph, hits, 4)
  if (related.length > 0) blocks.push(`Related: ${related.map((id) => `[[${id}]]`).join(", ")}`)
  if (sharedRefs.length > 0) {
    blocks.push(
      `Related by shared sourceRef: ${sharedRefs
        .map((item) => `[[${item.page}]] (${item.ref})`)
        .join(", ")}`,
    )
  }

  if (missingPaths.length > 0) {
    const fallbackNote = fallbackHits.length > 0
      ? ` Closest pages by path terms: ${fallbackHits.map((hit) => `[[${hit.page}]]`).join(", ")}.`
      : ""
    blocks.push(
      `Coverage gap: no page references ${missingPaths.map((value) => `\`${value}\``).join(", ")}; consider \`wiki_ingest\`.${fallbackNote}`,
    )
  }

  const health = [
    `${input.graph.orphans.length} orphan(s)`,
    `${input.graph.dangling.length} dangling link(s)`,
    `${input.graph.uncataloged.length} uncataloged page(s)`,
  ]
  blocks.push(`Health: ${health.join(" | ")}`)
  if (freshnessBlock) blocks.push(freshnessBlock)

  // Keep the header and as many blocks as fit, then a short truncation note.
  const kept: string[] = []
  let used = 0
  for (const block of blocks) {
    const cost = tokens(block) + 1
    if (kept.length > 0 && used + cost > budget) continue
    kept.push(block)
    used += cost
  }
  let text = kept.join("\n\n")
  if (kept.length < blocks.length) text += "\n\n_(brief truncated to budget)_"

  return {
    text,
    hits,
    missingPaths,
    tokens: tokens(text),
    freshness,
    fallbackHits: fallbackHits.length,
    ...(freshMs !== undefined ? { freshMs } : {}),
    ...(freshGitMs !== undefined ? { freshGitMs } : {}),
    ...(freshCached !== undefined ? { freshCached } : {}),
  }
}
