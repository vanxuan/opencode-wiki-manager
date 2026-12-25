/**
 * Cheap page-shape checks shared by ingest, lint, and status.
 *
 * Agents read wiki pages before tasks; a page that keeps growing by dated
 * appends stops being a reusable reference. These checks are deliberately
 * simple and deterministic: raw bytes plus level-2 heading count, ignoring
 * fenced code blocks.
 */
import { wikiBody } from "./page-parse.js"

/** Warn when a rendered page exceeds this many UTF-8 bytes. */
export const PAGE_SIZE_WARN_BYTES = 12_000

/** Warn when a page has more than this many `##` headings. */
export const PAGE_H2_WARN_COUNT = 12

export interface PageHealth {
  /** UTF-8 byte length of the full page (frontmatter included). */
  bytes: number
  /** Level-2 headings in the body, ignoring fenced code blocks. */
  headings: number
  oversized: boolean
  headingHeavy: boolean
}

/** Count level-2 headings outside fenced code blocks. */
export function countH2Headings(body: string): number {
  let headings = 0
  let fence: string | undefined
  for (const line of body.replace(/\r\n?/g, "\n").split("\n")) {
    const fenceMatch = /^\s*(```|~~~)/.exec(line)
    if (fenceMatch) {
      const marker = fenceMatch[1] ?? "```"
      if (!fence) fence = marker
      else if (line.trim().startsWith(fence)) fence = undefined
      continue
    }
    if (fence) continue
    if (/^##\s+\S/.test(line)) headings += 1
  }
  return headings
}

/** Analyze a page's size and heading count. */
export function analyzePageHealth(content: string): PageHealth {
  const bytes = Buffer.byteLength(content, "utf8")
  const headings = countH2Headings(wikiBody(content))
  return {
    bytes,
    headings,
    oversized: bytes > PAGE_SIZE_WARN_BYTES,
    headingHeavy: headings > PAGE_H2_WARN_COUNT,
  }
}

/** Human-readable byte size for reports (`111.4 KB`). */
export function formatByteSize(bytes: number): string {
  if (bytes < 1024) return `${bytes} B`
  if (bytes < 1024 * 1024) return `${(bytes / 1024).toFixed(1)} KB`
  return `${(bytes / (1024 * 1024)).toFixed(1)} MB`
}
