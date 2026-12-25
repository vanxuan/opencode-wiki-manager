/**
 * Typed team records.
 *
 * After a job an agent usually learns one of three durable things:
 * - knowledge: a fact, decision, invariant, or gotcha ("what we know")
 * - skill: a reusable procedure or runbook ("how to do it")
 * - instruction: a rule or constraint teammates must follow ("what to do")
 *
 * Records are ordinary markdown pages; the kind is stored in frontmatter so a
 * record stays self-contained and mergeable as a single file.
 */

export const WIKI_RECORD_KINDS = ["knowledge", "skill", "instruction"] as const

export type WikiRecordKind = (typeof WIKI_RECORD_KINDS)[number]

export const DEFAULT_RECORD_KIND: WikiRecordKind = "knowledge"

export type WikiRecordKindCounts = Record<WikiRecordKind, number>

export function normalizeRecordKind(value: unknown): WikiRecordKind | undefined {
  if (typeof value !== "string") return undefined
  const normalized = value.trim().toLowerCase()
  return (WIKI_RECORD_KINDS as readonly string[]).includes(normalized)
    ? (normalized as WikiRecordKind)
    : undefined
}

export function recordKindOf(value: unknown): WikiRecordKind {
  return normalizeRecordKind(value) ?? DEFAULT_RECORD_KIND
}

export function emptyRecordKindCounts(): WikiRecordKindCounts {
  return { knowledge: 0, skill: 0, instruction: 0 }
}

export function formatRecordKindCounts(counts: WikiRecordKindCounts): string {
  return `knowledge ${counts.knowledge}, skill ${counts.skill}, instruction ${counts.instruction}`
}
