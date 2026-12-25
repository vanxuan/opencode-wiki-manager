/** On-demand help topics for `wiki_help`; keeps the always-on prompt small. */
import { buildWikiSystemPrompt, type WikiPromptInput } from "./prompt.js"

export type WikiHelpTopic =
  | "overview"
  | "protocol"
  | "search"
  | "ingest"
  | "health"
  | "roles"
  | "worktree"

/** Return a focused help section; `protocol` returns the full protocol. */
export function buildWikiHelp(topic: WikiHelpTopic, input: WikiPromptInput): string {
  switch (topic) {
    case "protocol":
      return buildWikiSystemPrompt({ ...input, protocol: "full" })
    case "search":
      return [
        "## Wiki search",
        "Call `wiki_search` with a query, source paths, and/or tags.",
        "Path matches use the page's portable `sourceRefs` (exact path, multi-segment suffix, directory, or a rare basename); they rank above prose.",
        "Multi-term queries require meaningful term coverage; why shows `term ... (matched/total)`, and near-duplicate sourceRef pages are penalized.",
        "Results include page id, matched section, why, a short snippet, `lastReviewed`, and `rev`; rare terms pick the section and snippet anchor.",
        "Search folds Latin/Vietnamese diacritics (`trạng thái` matches `trang thai`).",
        "Use `wiki_context` when you want a token-budgeted brief for the current task.",
        "`index.md` and `log.md` are never content-search results; use `wiki_log` for history.",
      ].join("\n")
    case "ingest":
      return [
        "## Wiki ingest",
        "Call `wiki_ingest` after a durable finding: decisions, invariants/gotchas, architecture, and runbooks. Skip changelogs, release timelines, and task-by-task logs.",
        "It writes the page, `index.md`, and `log.md`.",
        "Required for a create: `page`, `title`, `body`.",
        "Keep pages focused: under 12,000 bytes and 12 level-2 headings; split current state from history and move dated entries to `log.md`.",
        "Prefer `tags` and portable `sourceRefs` (`workspace:path`, `canonical:path`, or a sibling package name).",
        "`reviewed: true` sets today's date; omit it on an update to preserve the existing date.",
        "Pass `expectedRev` from `wiki_search`/`wiki_context` when updating a page you did not just read.",
        "Use `mode: \"append\"` with `appendTo: \"## Heading\"` to add to an existing section; a byte-identical block already present leaves the page unchanged.",
        "Missing `sourceRefs` warn with a `Did you mean` hint when a nearby path exists; set `strictSourceRefs: true` (or in settings) to reject them instead.",
        "Results include `suggestedLinks` (pages sharing sourceRefs/tags/title terms) so you can link related pages and avoid orphans.",
        "`linkFrom: ['page-id']` adds a backlink from up to 5 existing pages (under `## Related`) in the same atomic write, clearing the orphan warning without editing other pages separately.",
        "Use `dryRun: true` to validate without writing. Bodies with U+FFFD or dangling links are rejected unless explicitly allowed.",
      ].join("\n")
    case "health":
      return [
        "## Wiki health",
        "`wiki_lint` checks frontmatter, stale/dead refs, page health (oversized or heading-heavy pages), hot uncovered files, orphans, dangling links, index coverage, and encoding damage.",
        "`wiki_status` reports layout, page health, the coverage backlog recorded by `wiki_context`, the logical `sourceRoots` table, and drift; `compare: \"content\"` hashes local and canonical pages in a worktree.",
        "Lint uses one bounded git walk per repository and caches by HEAD. It stays on demand.",
        "`wiki_context` defaults to `freshness: \"top\"` (git staleness for the top hits); set `freshness: \"none\"` to skip the git probe.",
        "A path with no wiki page falls back to path-term search, lists closest pages in the coverage-gap line, and records the gap in the coverage backlog shown by `wiki_status`; with `logFindingIds`, debug tool lines include up to 4 bounded `missingPathSamples`.",
        "`wiki_lint` reports dead refs with sourceRef suggestions and detected git renames, unresolved roots with sibling-checkout hints, focused-lint scope, and near-duplicate pages sharing the same sourceRefs.",
      ].join("\n")
    case "roles":
      return [
        "## Roles",
        "`auto` resolves to `shared` in the canonical checkout and `isolated` in a worktree.",
        "`shared` sessions should claim the `writer` tool before editing; `isolated` sessions edit locally and commit.",
        "`reader` is read-only. `external` may write but should use `expectedRev`.",
        "Write tools are advisory; the host and any writer guard still own permissions.",
      ].join("\n")
    case "worktree":
      return [
        "## Worktrees",
        "Each worktree has its own wiki copy. `wiki_status({ compare: \"content\" })` reports same/local-only/canonical-only/diverged pages, and `wiki_context` warns when the local wiki content differs from canonical.",
        "Run `/wiki sync` for role-aware guidance: commit the worktree wiki, then merge or cherry-pick that commit into the canonical checkout and run `wiki_lint`.",
        "The plugin never merges, commits, or deletes a worktree. Commit wiki changes from the worktree like any other change.",
      ].join("\n")
    default:
      return [
        `## Wiki at ${input.displayDir}`,
        "Markdown is the source of truth. The four frontmatter keys are `title`, `tags`, `sourceRefs`, and `lastReviewed`.",
        "",
        "Loop:",
        "1. `wiki_context` with the files you are about to touch and the task.",
        "2. Read the linked pages you rely on; use `wiki_search` for a narrower lookup.",
        "3. After a durable finding, `wiki_ingest`; then `wiki_lint` when health matters.",
        "",
        "Use `wiki_help` with `protocol`, `search`, `ingest`, `health`, `roles`, or `worktree` for detail.",
      ].join("\n")
  }
}
