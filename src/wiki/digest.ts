/**
 * Compact always-on wiki digest injected with the protocol card.
 *
 * It is built once per plugin setup from the cached graph, so the text is
 * identical across requests in a session (prompt-cache friendly) and cheap:
 * page counts, recent log headings, and the most linked pages. It tells an
 * agent what the wiki roughly contains without opening any page.
 */
import type { WikiGraph } from "./graph.js"
import { recentLogHeadings } from "./log.js"
import {
  emptyRecordKindCounts,
  formatRecordKindCounts,
  recordKindOf,
} from "./records.js"

export interface WikiDigestInput {
  graph: WikiGraph
}

const MAX_LOG_ENTRIES = 3
const MAX_LOG_CHARS = 90
const MAX_DIRECTORIES = 5
const MAX_HUBS = 3

function clip(text: string, max: number): string {
  const flat = text.replace(/\s+/g, " ").trim()
  return flat.length > max ? `${flat.slice(0, Math.max(0, max - 1)).trimEnd()}...` : flat
}

/** Build a compact digest, or an empty string when there is no content. */
export function buildWikiDigest(input: WikiDigestInput): string {
  const graph = input.graph
  if (!graph.exists) return ""
  const content = [...graph.pages.values()].filter((page) => page.isContent)
  if (content.length === 0) return ""

  const directoryCounts = new Map<string, number>()
  for (const page of content) {
    const slash = page.id.lastIndexOf("/")
    const directory = slash >= 0 ? page.id.slice(0, slash) : "(root)"
    directoryCounts.set(directory, (directoryCounts.get(directory) ?? 0) + 1)
  }
  const directories = [...directoryCounts.entries()]
    .sort((left, right) => right[1] - left[1] || left[0].localeCompare(right[0]))
    .slice(0, MAX_DIRECTORIES)
    .map(([directory, count]) => `${directory} ${count}`)

  const reviewed = content
    .map((page) => page.parsed.frontmatter.lastReviewedRaw)
    .filter((value): value is string => typeof value === "string" && value.length > 0)
    .sort()
  const latestReview = reviewed.at(-1)

  const kindCounts = emptyRecordKindCounts()
  for (const page of content) kindCounts[recordKindOf(page.kind)] += 1

  const recent = recentLogHeadings(graph.wikiDir, MAX_LOG_ENTRIES).map((heading) =>
    clip(heading, MAX_LOG_CHARS),
  )

  const hubs = [...content]
    .sort((left, right) => right.inbound.length - left.inbound.length || left.id.localeCompare(right.id))
    .slice(0, MAX_HUBS)
    .map((page) => page.id)

  // Shared skills and instructions are the most actionable team records; list
  // a few explicitly so another session can jump straight to them.
  const playbooks = content
    .filter((page) => page.kind === "skill" || page.kind === "instruction")
    .sort(
      (left, right) =>
        (right.parsed.frontmatter.lastReviewedMs ?? 0) - (left.parsed.frontmatter.lastReviewedMs ?? 0) ||
        left.id.localeCompare(right.id),
    )
    .slice(0, 4)
    .map((page) => `${page.id} (${page.kind})`)

  const stats = [
    `${content.length} content page${content.length === 1 ? "" : "s"}`,
    `kinds: ${formatRecordKindCounts(kindCounts)}`,
    ...(directories.length > 0 ? [directories.join(", ")] : []),
    ...(latestReview ? [`latest review ${latestReview}`] : []),
  ]
  const lines = ["## Wiki digest", `${stats.join(" | ")}.`]
  if (playbooks.length > 0) lines.push(`Playbooks: ${playbooks.join(", ")}.`)
  if (recent.length > 0) lines.push(`Recent log: ${recent.join("; ")}.`)
  lines.push(`Hubs: ${hubs.join(", ")}.`)
  lines.push("Use `wiki_context` with paths and the task for a brief; `wiki_search` for a focused lookup or `kind` filter.")
  return lines.join("\n")
}
