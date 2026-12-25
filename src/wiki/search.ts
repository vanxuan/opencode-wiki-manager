/**
 * Deterministic lexical search over the cached wiki graph.
 *
 * The wiki is a coding aid, so source-path and tag matches outrank generic
 * prose. No git or filesystem walk happens here: callers pass the graph that
 * `getWikiGraph` already cached. The index is memoized by graph object so
 * repeated search/brief calls reuse token counts.
 */
import { createHash } from "node:crypto"
import * as path from "node:path"
import type { WikiGraph, WikiPageNode } from "./graph.js"
import { pageBasename } from "./page-parse.js"
import type { WikiRecordKind } from "./records.js"
import type { SourceResolver } from "./source-refs.js"

/** One ranked page/section result. */
export interface WikiSearchHit {
  page: string
  title: string
  /** Typed team record kind (knowledge, skill, or instruction). */
  kind: WikiRecordKind
  section: string
  score: number
  why: string[]
  snippet: string
  sourceRefs: string[]
  lastReviewed?: string
  rev: string
  /** True when a requested path matched this page's sourceRefs. */
  pathMatched: boolean
}

/** Search input shared by `wiki_search` and the brief builder. */
export interface WikiSearchInput {
  query?: string
  paths?: string[]
  tags?: string[]
  /** Restrict results to one typed record kind. */
  kind?: WikiRecordKind
  limit?: number
}

/** Resolver context needed to compare `sourceRefs` with real paths. */
export interface WikiSearchContext {
  resolver?: SourceResolver
  workspace?: string
}

export interface WikiSearchResult {
  hits: WikiSearchHit[]
  terms: string[]
  /** True when no query/path/tag was supplied and the catalog was returned. */
  catalog: boolean
}

interface IndexedSection {
  heading: string
  text: string
}

interface IndexedPage {
  node: WikiPageNode
  terms: Map<string, number>
  length: number
  sections: IndexedSection[]
  sectionTerms: Map<string, number>[]
  pathRefs: string[]
  refSignature: string
  lastReviewedMs: number
}

interface SearchIndex {
  pages: IndexedPage[]
  df: Map<string, number>
  /** Number of pages referencing each basename, for common-name detection. */
  basenameDf: Map<string, number>
  avgLength: number
}

const STOPWORDS = new Set([
  "a", "an", "and", "are", "as", "at", "be", "but", "by", "can", "do", "for",
  "from", "has", "have", "how", "if", "in", "into", "is", "it", "its", "may",
  "not", "of", "on", "or", "our", "should", "so", "that", "the", "their",
  "then", "there", "these", "they", "this", "to", "use", "was", "we", "were",
  "what", "when", "where", "which", "who", "will", "with", "you", "your",
  "continue", "please", "carry", "next", "phase",
])

const MAX_QUERY_TERMS = 24
const MAX_BODY_CHARS = 50_000
const K1 = 1.2
const B = 0.75

/**
 * Fold Latin diacritics (including Vietnamese) so accented words stay whole
 * instead of splitting into short fragments (`trạng` -> `tr` + `ng`).
 * `đ`/`Đ` does not decompose under NFD.
 */
function foldDiacritics(text: string): string {
  return text
    .replace(/đ/g, "d")
    .replace(/Đ/g, "D")
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
}

/** Lowercase word tokens, splitting camelCase and dropping stopwords. */
export function tokenizeWikiText(text: string): string[] {
  return foldDiacritics(text.normalize("NFKC"))
    .replace(/([a-z0-9])([A-Z])/g, "$1 $2")
    .toLowerCase()
    .split(/[^a-z0-9]+/)
    .filter((term) => term.length >= 2 && !STOPWORDS.has(term))
}

function addTerms(target: Map<string, number>, text: string, weight: number): void {
  for (const term of tokenizeWikiText(text)) {
    target.set(term, (target.get(term) ?? 0) + weight)
  }
}

function indexOf(graph: WikiGraph): SearchIndex {
  const previous = cache.get(graph)
  if (previous) return previous

  const pages: IndexedPage[] = []
  const df = new Map<string, number>()
  const basenameDf = new Map<string, number>()

  for (const node of graph.pages.values()) {
    if (!node.isContent) continue

    const terms = new Map<string, number>()
    addTerms(terms, node.title, 4)
    addTerms(terms, node.parsed.frontmatter.tags.join(" "), 3)
    addTerms(terms, node.kind, 1)
    if (node.summary) addTerms(terms, node.summary, 2)
    for (const section of node.parsed.sections) {
      addTerms(terms, section.heading, 2)
      addTerms(terms, section.text.slice(0, MAX_BODY_CHARS), 1)
    }
    if (terms.size === 0) continue

    const sectionTerms = node.parsed.sections.map((section) => {
      const counts = new Map<string, number>()
      addTerms(counts, section.heading, 2)
      addTerms(counts, section.text.slice(0, MAX_BODY_CHARS), 1)
      return counts
    })

    for (const term of terms.keys()) df.set(term, (df.get(term) ?? 0) + 1)

    const pathRefs = node.parsed.frontmatter.sourceRefs
    const seenBasenames = new Set<string>()
    for (const ref of pathRefs) {
      const base = pageBasename(ref.replace(/^[^:]+:/, "").replace(/\\/g, "/")).toLowerCase()
      if (base) seenBasenames.add(base)
    }
    for (const base of seenBasenames) basenameDf.set(base, (basenameDf.get(base) ?? 0) + 1)

    const refSignature =
      pathRefs.length > 0
        ? [...new Set(pathRefs.map((ref) => ref.toLowerCase()))].sort().join("|")
        : ""
    const length = [...terms.values()].reduce((sum, count) => sum + count, 0)
    pages.push({
      node,
      terms,
      length,
      sections: node.parsed.sections.map((section) => ({ heading: section.heading, text: section.text })),
      sectionTerms,
      pathRefs,
      refSignature,
      lastReviewedMs: node.parsed.frontmatter.lastReviewedMs ?? 0,
    })
  }

  const totalLength = pages.reduce((sum, page) => sum + page.length, 0)
  const index: SearchIndex = {
    pages,
    df,
    basenameDf,
    avgLength: pages.length > 0 ? totalLength / pages.length : 0,
  }
  cache.set(graph, index)
  return index
}

// The index is resolver-independent: sourceRefs are resolved at query time so
// the same graph object can serve the workspace and canonical roots.
const cache = new WeakMap<WikiGraph, SearchIndex>()

function normalizeMatchPath(value: string): string {
  return value.replace(/\\/g, "/").replace(/^\.\//, "").toLowerCase()
}

function absoluteQueryPath(value: string, workspace?: string): string {
  const normalized = value.replace(/\\/g, "/")
  if (path.isAbsolute(normalized)) return normalizeMatchPath(normalized)
  const base = workspace ? normalizeMatchPath(workspace) : ""
  return normalizeMatchPath(base ? `${base.replace(/\/$/, "")}/${normalized}` : normalized)
}

function pathMatch(
  refs: string[],
  queryPaths: { raw: string; rawNorm: string; abs: string; base: string; multiSegment: boolean }[],
  basenameDf: Map<string, number>,
  resolver?: SourceResolver,
): { score: number; why: string } | undefined {
  let best: { score: number; why: string } | undefined

  const consider = (score: number, label: string) => {
    if (!best || score > best.score) best = { score, why: label }
  }

  for (const raw of refs) {
    const resolved = resolver?.resolve(raw)
    const candidates = [
      resolved?.absPath ? normalizeMatchPath(resolved.absPath) : "",
      resolved?.rel ? normalizeMatchPath(resolved.rel) : "",
      normalizeMatchPath(raw.replace(/^[^:]+:/, "")),
    ].filter(Boolean)

    for (const query of queryPaths) {
      for (const candidate of candidates) {
        if (candidate === query.abs || candidate === query.rawNorm) {
          consider(8, `source path ${query.raw}`)
          continue
        }
        if (candidate.startsWith(`${query.abs}/`) || candidate.startsWith(`${query.rawNorm}/`)) {
          consider(4, `source directory ${query.raw}`)
          continue
        }
        // A multi-segment path is often relative to a sub-root (`bff/`, `web/`).
        // Match the suffix instead of dropping to a basename that generic files
        // such as `service.go` share across dozens of unrelated pages.
        if (query.multiSegment && candidate.endsWith(`/${query.rawNorm}`)) {
          consider(6, `source path suffix ${query.raw}`)
        }
      }
      if (
        query.base.length > 0 &&
        (!query.multiSegment || (basenameDf.get(query.base) ?? 0) <= 2) &&
        candidates.some((candidate) => pageBasename(candidate) === query.base)
      ) {
        consider(3, `source basename ${query.base}`)
      }
    }
  }

  return best
}

function termIdf(index: SearchIndex, term: string): number {
  const count = index.pages.length || 1
  const df = index.df.get(term) ?? 0
  return Math.log(1 + (count - df + 0.5) / (df + 0.5))
}

function bm25(
  index: SearchIndex,
  page: IndexedPage,
  queryTerms: string[],
  idfByTerm: Map<string, number>,
): { score: number; matched: string[] } {
  let score = 0
  const matched: string[] = []

  for (const term of queryTerms) {
    const tf = page.terms.get(term)
    if (!tf) continue
    const idf = idfByTerm.get(term) ?? termIdf(index, term)
    const denominator = tf + K1 * (1 - B + (B * page.length) / (index.avgLength || 1))
    score += idf * ((tf * (K1 + 1)) / denominator)
    matched.push(term)
  }

  return { score, matched }
}

function bestSection(
  page: IndexedPage,
  queryTerms: string[],
  idfByTerm: Map<string, number>,
  fallback: string,
): { heading: string; text: string } {
  let bestIndex = -1
  let bestScore = 0
  for (let index = 0; index < page.sections.length; index += 1) {
    const terms = page.sectionTerms[index]
    let score = 0
    let covered = 0
    for (const term of queryTerms) {
      const tf = terms?.get(term) ?? 0
      if (tf <= 0) continue
      covered += 1
      // Rare terms should select the section, not just repeated common ones.
      score += (idfByTerm.get(term) ?? 1) * (1 + Math.log(1 + tf))
    }
    score += covered * 0.1
    if (score > bestScore) {
      bestScore = score
      bestIndex = index
    }
  }
  const section = bestIndex >= 0 ? page.sections[bestIndex] : page.sections.find((item) => item.text.length > 0)
  return {
    heading: section?.heading || fallback,
    text: section?.text || page.node.parsed.summary || "",
  }
}

function snippet(
  text: string,
  terms: string[],
  idfByTerm: Map<string, number>,
  maxChars = 280,
): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= maxChars) return flat

  const lower = foldDiacritics(flat).toLowerCase()
  const starts: number[] = []
  for (const term of terms) {
    let from = 0
    let found = 0
    while (found < 3) {
      const index = lower.indexOf(term, from)
      if (index < 0) break
      starts.push(Math.max(0, index - Math.floor(maxChars / 3)))
      from = index + term.length
      found += 1
    }
  }
  if (starts.length === 0) {
    const rawEnd = Math.min(flat.length, maxChars - 1)
    const end = snapEnd(flat, 0, rawEnd)
    return `${flat.slice(0, end).trimEnd()}...`
  }

  // Pick the window covering the highest total query-term weight, so a snippet
  // anchored on a rare term beats one that only catches a common prefix word.
  let bestStart = starts[0]!
  let bestScore = -1
  for (const start of starts) {
    const end = Math.min(flat.length, start + maxChars)
    const window = lower.slice(start, end)
    let score = 0
    for (const term of terms) {
      if (window.includes(term)) score += idfByTerm.get(term) ?? 1
    }
    if (score > bestScore || (score === bestScore && start < bestStart)) {
      bestScore = score
      bestStart = start
    }
  }

  const start = snapStart(flat, Math.max(0, Math.min(bestStart, flat.length - maxChars)))
  const end = snapEnd(flat, start, Math.min(flat.length, start + maxChars))
  return `${start > 0 ? "..." : ""}${flat.slice(start, end).trim()}${end < flat.length ? "..." : ""}`
}

/** Move a window start forward to the next word boundary. */
function snapStart(flat: string, rawStart: number): number {
  if (rawStart <= 0) return 0
  if (flat[rawStart - 1] === " " || flat[rawStart] === " ") return flat[rawStart] === " " ? rawStart + 1 : rawStart
  const next = flat.indexOf(" ", rawStart)
  return next >= 0 ? next + 1 : rawStart
}

/** Move a window end backward to the end of the previous whole word. */
function snapEnd(flat: string, start: number, rawEnd: number): number {
  if (rawEnd >= flat.length) return flat.length
  if (flat[rawEnd] === " " || flat[rawEnd - 1] === " ") {
    return flat[rawEnd - 1] === " " ? rawEnd - 1 : rawEnd
  }
  const space = flat.lastIndexOf(" ", rawEnd)
  return space > start ? space : rawEnd
}

function revision(content: string): string {
  return createHash("sha1").update(content).digest("hex").slice(0, 12)
}

/** Search the cached graph. Callers provide the resolver for path matching. */
export function searchWiki(
  graph: WikiGraph,
  input: WikiSearchInput,
  context: WikiSearchContext = {},
): WikiSearchResult {
  const query = input.query?.trim() ?? ""
  const rawPaths = [...new Set((input.paths ?? []).map((value) => value.trim()).filter(Boolean))]
  const wantedTags = [...new Set((input.tags ?? []).map((value) => value.trim().toLowerCase()).filter(Boolean))]
  const limit = Math.max(1, Math.min(50, Math.floor(input.limit ?? 6)))
  const queryTerms = [...new Set(tokenizeWikiText(query))].slice(0, MAX_QUERY_TERMS)
  const catalog = query.length === 0 && rawPaths.length === 0 && wantedTags.length === 0
  const index = indexOf(graph)
  const idfByTerm = new Map(queryTerms.map((term) => [term, termIdf(index, term)]))
  const queryPaths = rawPaths.map((raw) => {
    const abs = absoluteQueryPath(raw, context.workspace)
    const rawNorm = normalizeMatchPath(raw)
    return { raw, rawNorm, abs, base: pageBasename(abs), multiSegment: rawNorm.includes("/") }
  })
  const minMatched = queryTerms.length > 1 ? Math.max(2, Math.ceil(queryTerms.length * 0.3)) : 1

  const candidates: {
    hit: WikiSearchHit
    lexicalScore: number
    hasSignal: boolean
    lastReviewedMs: number
    refSignature: string
  }[] = []

  for (const page of index.pages) {
    if (input.kind && page.node.kind !== input.kind) continue
    if (wantedTags.length > 0) {
      const tags = page.node.parsed.frontmatter.tags.map((tag) => tag.toLowerCase())
      if (!wantedTags.every((tag) => tags.includes(tag))) continue
    }

    const pathHit = pathMatch(page.pathRefs, queryPaths, index.basenameDf, context.resolver)
    if (!catalog && queryTerms.length === 0 && !pathHit && wantedTags.length === 0) continue

    const lexical = queryTerms.length > 0
      ? bm25(index, page, queryTerms, idfByTerm)
      : { score: 0, matched: [] as string[] }
    const hasSignal = Boolean(pathHit) || wantedTags.length > 0
    if (!catalog && queryTerms.length > 0 && lexical.matched.length === 0 && !hasSignal) continue
    // Require meaningful term coverage for pure prose matches. Otherwise a long
    // natural-language query fills up with pages matching one ubiquitous word.
    if (!catalog && queryTerms.length > 1 && !hasSignal && lexical.matched.length < minMatched) continue

    let score = lexical.score + (pathHit?.score ?? 0)
    const why: string[] = []
    if (pathHit) why.push(pathHit.why)
    if (wantedTags.length > 0) {
      score += wantedTags.length * 5
      why.push(`tag ${wantedTags.join("+")}`)
    }
    if (lexical.matched.length > 0) {
      if (queryTerms.length > 1) {
        score += (lexical.matched.length / queryTerms.length) * 0.75
        why.push(`term ${lexical.matched.slice(0, 3).join(" ")} (${lexical.matched.length}/${queryTerms.length})`)
      } else {
        why.push(`term ${lexical.matched.slice(0, 3).join(" ")}`)
      }
    }
    if (score <= 0 && !catalog) continue

    // Small freshness signal: recently reviewed pages are more trustworthy.
    const ageDays = page.lastReviewedMs > 0 ? (Date.now() - page.lastReviewedMs) / 86_400_000 : Infinity
    if (ageDays <= 90) score += 0.5
    else if (ageDays <= 365) score += 0.25

    score += Math.log(1 + page.node.inbound.length) * 0.5

    const section = bestSection(page, queryTerms, idfByTerm, page.node.parsed.frontmatter.title ?? page.node.title)
    const pageSnippet = catalog
      ? page.node.summary || page.node.parsed.summary || ""
      : section.text.length > 0
        ? section.text
        : page.node.summary || page.node.parsed.summary || ""

    candidates.push({
      hit: {
        page: page.node.id,
        title: page.node.title,
        kind: page.node.kind,
        section: section.heading,
        score: Math.round(score * 1000) / 1000,
        why: why.length > 0 ? why : ["catalog"],
        snippet: snippet(pageSnippet, queryTerms, idfByTerm),
        sourceRefs: page.node.parsed.frontmatter.sourceRefs.slice(0, 8),
        lastReviewed: page.node.parsed.frontmatter.lastReviewedRaw,
        rev: revision(page.node.content),
        pathMatched: Boolean(pathHit),
      },
      lexicalScore: lexical.score,
      hasSignal,
      lastReviewedMs: page.lastReviewedMs,
      refSignature: page.refSignature,
    })
  }

  // Drop weak lexical tail matches relative to the best prose match.
  const topPureLexical = candidates
    .filter((candidate) => !candidate.hasSignal)
    .reduce((max, candidate) => Math.max(max, candidate.lexicalScore), 0)
  const filtered =
    !catalog && queryTerms.length > 1 && topPureLexical > 0
      ? candidates.filter(
          (candidate) =>
            candidate.hasSignal || candidate.lexicalScore >= topPureLexical * 0.35,
        )
      : candidates

  const compare = (
    left: { hit: WikiSearchHit; lastReviewedMs: number },
    right: { hit: WikiSearchHit; lastReviewedMs: number },
  ): number => {
    // A requested source path is the strongest task signal: keep every path
    // match above lexical-only hits even when prose repeats the query terms.
    if (left.hit.pathMatched !== right.hit.pathMatched) return left.hit.pathMatched ? -1 : 1
    if (right.hit.score !== left.hit.score) return right.hit.score - left.hit.score
    if (right.lastReviewedMs !== left.lastReviewedMs) return right.lastReviewedMs - left.lastReviewedMs
    return left.hit.page.localeCompare(right.hit.page)
  }
  filtered.sort(compare)

  // Soft diversity: pages sharing the exact same sourceRefs set are
  // near-duplicates (also reported by wiki_lint); keep them below the owner.
  const signatureOwners = new Map<string, string>()
  for (const candidate of filtered) {
    if (!candidate.refSignature) continue
    const owner = signatureOwners.get(candidate.refSignature)
    if (!owner) {
      signatureOwners.set(candidate.refSignature, candidate.hit.page)
      continue
    }
    candidate.hit.score = Math.round(candidate.hit.score * 0.65 * 1000) / 1000
    candidate.hit.why.push(`near-duplicate sourceRefs of ${owner}`)
  }
  filtered.sort(compare)

  return {
    hits: filtered.slice(0, limit).map((candidate) => candidate.hit),
    terms: queryTerms,
    catalog,
  }
}
