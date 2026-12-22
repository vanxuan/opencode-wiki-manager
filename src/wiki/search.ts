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
import type { SourceResolver } from "./source-refs.js"

/** One ranked page/section result. */
export interface WikiSearchHit {
  page: string
  title: string
  section: string
  score: number
  why: string[]
  snippet: string
  sourceRefs: string[]
  lastReviewed?: string
  rev: string
}

/** Search input shared by `wiki_search` and the brief builder. */
export interface WikiSearchInput {
  query?: string
  paths?: string[]
  tags?: string[]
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
  lastReviewedMs: number
}

interface SearchIndex {
  pages: IndexedPage[]
  df: Map<string, number>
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

  for (const node of graph.pages.values()) {
    if (!node.isContent) continue

    const terms = new Map<string, number>()
    addTerms(terms, node.title, 4)
    addTerms(terms, node.parsed.frontmatter.tags.join(" "), 3)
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

    const length = [...terms.values()].reduce((sum, count) => sum + count, 0)
    pages.push({
      node,
      terms,
      length,
      sections: node.parsed.sections.map((section) => ({ heading: section.heading, text: section.text })),
      sectionTerms,
      pathRefs: node.parsed.frontmatter.sourceRefs,
      lastReviewedMs: node.parsed.frontmatter.lastReviewedMs ?? 0,
    })
  }

  const totalLength = pages.reduce((sum, page) => sum + page.length, 0)
  const index: SearchIndex = {
    pages,
    df,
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
  queryPaths: { raw: string; rawNorm: string; abs: string; base: string }[],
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
        if (query.base.length > 0 && pageBasename(candidate) === query.base) {
          consider(3, `source basename ${query.base}`)
        }
      }
    }
  }

  return best
}

function bm25(
  index: SearchIndex,
  page: IndexedPage,
  queryTerms: string[],
): { score: number; matched: string[] } {
  let score = 0
  const matched: string[] = []
  const count = index.pages.length || 1

  for (const term of queryTerms) {
    const tf = page.terms.get(term)
    if (!tf) continue
    const df = index.df.get(term) ?? 0
    const idf = Math.log(1 + (count - df + 0.5) / (df + 0.5))
    const denominator = tf + K1 * (1 - B + (B * page.length) / (index.avgLength || 1))
    score += idf * ((tf * (K1 + 1)) / denominator)
    matched.push(term)
  }

  return { score, matched }
}

function bestSection(page: IndexedPage, queryTerms: string[], fallback: string): { heading: string; text: string } {
  let bestIndex = -1
  let bestScore = 0
  for (let index = 0; index < page.sections.length; index += 1) {
    const terms = page.sectionTerms[index]
    let score = 0
    for (const term of queryTerms) score += terms?.get(term) ?? 0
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

function snippet(text: string, terms: string[], maxChars = 280): string {
  const flat = text.replace(/\s+/g, " ").trim()
  if (flat.length <= maxChars) return flat

  const lower = flat.toLowerCase()
  let match = -1
  for (const term of terms) {
    const index = lower.indexOf(term.toLowerCase())
    if (index >= 0 && (match < 0 || index < match)) match = index
  }
  if (match < 0) return `${flat.slice(0, maxChars - 1).trimEnd()}...`

  const start = Math.max(0, match - Math.floor(maxChars / 3))
  const end = Math.min(flat.length, start + maxChars)
  return `${start > 0 ? "..." : ""}${flat.slice(start, end).trim()}${end < flat.length ? "..." : ""}`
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
  const queryPaths = rawPaths.map((raw) => {
    const abs = absoluteQueryPath(raw, context.workspace)
    return { raw, rawNorm: normalizeMatchPath(raw), abs, base: pageBasename(abs) }
  })

  const hits: WikiSearchHit[] = []
  for (const page of index.pages) {
    if (wantedTags.length > 0) {
      const tags = page.node.parsed.frontmatter.tags.map((tag) => tag.toLowerCase())
      if (!wantedTags.every((tag) => tags.includes(tag))) continue
    }

    const pathHit = pathMatch(page.pathRefs, queryPaths, context.resolver)
    if (!catalog && queryTerms.length === 0 && !pathHit && wantedTags.length === 0) continue

    const lexical = queryTerms.length > 0
      ? bm25(index, page, queryTerms)
      : { score: 0, matched: [] as string[] }
    if (!catalog && queryTerms.length > 0 && lexical.matched.length === 0 && !pathHit && wantedTags.length === 0) {
      continue
    }

    let score = lexical.score + (pathHit?.score ?? 0)
    const why: string[] = []
    if (pathHit) why.push(pathHit.why)
    if (wantedTags.length > 0) {
      score += wantedTags.length * 5
      why.push(`tag ${wantedTags.join("+")}`)
    }
    if (lexical.matched.length > 0) why.push(`term ${lexical.matched.slice(0, 3).join(" ")}`)
    if (score <= 0 && !catalog) continue

    // Small freshness signal: recently reviewed pages are more trustworthy.
    const ageDays = page.lastReviewedMs > 0 ? (Date.now() - page.lastReviewedMs) / 86_400_000 : Infinity
    if (ageDays <= 90) score += 0.5
    else if (ageDays <= 365) score += 0.25

    score += Math.log(1 + page.node.inbound.length) * 0.5

    const section = bestSection(page, queryTerms, page.node.parsed.frontmatter.title ?? page.node.title)
    const pageSnippet = catalog
      ? page.node.parsed.summary ?? section.text
      : section.text.length > 0 ? section.text : page.node.parsed.summary ?? ""

    hits.push({
      page: page.node.id,
      title: page.node.title,
      section: section.heading,
      score: Math.round(score * 1000) / 1000,
      why: why.length > 0 ? why : ["catalog"],
      snippet: snippet(pageSnippet, queryTerms),
      sourceRefs: page.node.parsed.frontmatter.sourceRefs.slice(0, 8),
      lastReviewed: page.node.parsed.frontmatter.lastReviewedRaw,
      rev: revision(page.node.content),
    })
  }

  hits.sort((left, right) => {
    if (right.score !== left.score) return right.score - left.score
    const leftDate = graph.pages.get(left.page)?.parsed.frontmatter.lastReviewedMs ?? 0
    const rightDate = graph.pages.get(right.page)?.parsed.frontmatter.lastReviewedMs ?? 0
    if (rightDate !== leftDate) return rightDate - leftDate
    return left.page.localeCompare(right.page)
  })

  return { hits: hits.slice(0, limit), terms: queryTerms, catalog }
}
