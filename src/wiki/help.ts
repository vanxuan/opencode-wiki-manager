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
        "Call `wiki_search` with a query, source paths, tags, and/or `kind` (knowledge, skill, instruction).",
        "Path matches use the record's portable `sourceRefs` (exact path, multi-segment suffix, directory, or a rare basename); they rank above prose.",
        "Typed discovery: `wiki_search({ kind: \"skill\" })` lists runbooks/procedures; `kind: \"instruction\"` lists rules/constraints; `wiki_context` accepts the same `kind` filter.",
        "Multi-term queries require meaningful term coverage; why shows `term ... (matched/total)`, and near-duplicate sourceRef records are penalized.",
        "Results include record id, kind, matched section, why, a short snippet, `lastReviewed`, and `rev`; rare terms pick the section and snippet anchor.",
        "Search folds Latin/Vietnamese diacritics (`trạng thái` matches `trang thai`).",
        "Use `wiki_context` when you want a token-budgeted brief for the current task.",
        "Legacy `index.md`/`log.md` are not content records; use `wiki_log` for history and `wiki_status` for the derived catalog.",
      ].join("\n")
    case "ingest":
      return [
        "## Wiki records (create / update / delete)",
        "After each job, share what teammates should reuse as a typed record: `knowledge` (facts, decisions, invariants, gotchas), `skill` (repeatable procedures, runbooks), or `instruction` (rules, constraints, checklists).",
        "Create or update with `wiki_ingest`: required on create are `page`, `title`, `body`; pass `kind`, `summary`, `tags`, and portable `sourceRefs` (`workspace:path`, `canonical:path`, or a sibling package name). `summary` is persisted in frontmatter and drives the derived catalog.",
        "Modes: `create` fails if the record exists; `update` requires it and keeps omitted fields (metadata-only updates keep body/title/kind/review date); `upsert` is create-or-update; `replace` rewrites the body; `append` with `appendTo: \"## Heading\"` adds to a section and a duplicate block leaves the record unchanged.",
        "Pass `expectedRev` from `wiki_search`/`wiki_context` when updating or deleting a record you did not just read; use `dryRun: true` to validate without writing.",
        "Delete obsolete records with `wiki_delete` (`page`, optional `expectedRev`, `dryRun`, `log`); inbound links are reported as warnings, not silently rewritten.",
        "Never rewrite shared `index.md` or `log.md`: the catalog is derived from record frontmatter, and each log entry is an immutable separate file under `log/` (`log: false` skips it). This keeps git merges conflict-free across branches.",
        "Keep records focused: under 12,000 bytes and 12 level-2 headings; split current state from history.",
        "Missing `sourceRefs` warn with a `Did you mean` hint when a nearby path exists; set `strictSourceRefs: true` (or in settings) to reject them instead.",
        "Results include `suggestedLinks` (records sharing sourceRefs/tags/title terms) so you can link related records; `linkFrom: ['record-id']` adds a backlink from up to 5 existing records in the same atomic write. Bodies with U+FFFD or dangling links are rejected unless explicitly allowed.",
      ].join("\n")
    case "health":
      return [
        "## Wiki health",
        "`wiki_lint` checks frontmatter (including invalid `kind`), stale/dead refs, page health (oversized or heading-heavy records), hot uncovered files, orphans, dangling links, catalog coverage, record kinds, and encoding damage.",
        "`wiki_status` reports layout, records by kind, the derived catalog, immutable log entries, page health, the coverage backlog recorded by `wiki_context`, the logical `sourceRoots` table, and drift; `compare: \"content\"` hashes local and canonical records in a worktree.",
        "Lint uses one bounded git walk per repository and caches by HEAD. It stays on demand.",
        "`wiki_context` defaults to `freshness: \"top\"` (git staleness for the top hits); set `freshness: \"none\"` to skip the git probe.",
        "A path with no wiki record falls back to path-term search, lists closest records in the coverage-gap line, and records the gap in the coverage backlog shown by `wiki_status`; with `logFindingIds`, debug tool lines include up to 4 bounded `missingPathSamples`.",
        "`wiki_lint` reports dead refs with sourceRef suggestions and detected git renames, unresolved roots with sibling-checkout hints, focused-lint scope, and near-duplicate records sharing the same sourceRefs.",
      ].join("\n")
    case "roles":
      return [
        "## Roles",
        "`auto` resolves to `shared` in the canonical checkout and `isolated` in a worktree.",
        "`shared` sessions should claim the `writer` tool before editing; `isolated` sessions edit locally and commit.",
        "`reader` is read-only and never receives `wiki_ingest` or `wiki_delete`. `external` may write but should use `expectedRev`.",
        "Write tools are advisory; the host and any writer guard still own permissions.",
      ].join("\n")
    case "worktree":
      return [
        "## Worktrees",
        "Each worktree has its own wiki copy. `wiki_status({ compare: \"content\" })` reports same/local-only/canonical-only/diverged records, and `wiki_context` warns when local wiki content differs from canonical.",
        "Records, per-entry log files, and derived catalogs are separate files, so merging wiki branches does not conflict on `index.md`/`log.md`.",
        "Run `/wiki sync` for role-aware guidance: commit the worktree wiki, then merge or cherry-pick that commit into the canonical checkout and run `wiki_lint`.",
        "The plugin never merges, commits, or deletes a worktree. Commit wiki changes from the worktree like any other change.",
      ].join("\n")
    default:
      return [
        `## Wiki at ${input.displayDir}`,
        "Markdown records are the source of truth. A record's frontmatter carries `title`, `kind`, `summary`, `tags`, `sourceRefs`, and `lastReviewed`; legacy four-key records default to `kind: knowledge`.",
        "Share reusable learnings after each job: `knowledge` (facts/decisions/invariants), `skill` (runbooks/procedures), or `instruction` (rules/constraints).",
        "",
        "Loop:",
        "1. `wiki_context` with the files you are about to touch and the task (optionally `kind`).",
        "2. Read the linked records; use `wiki_search` (query/paths/tags/kind) for a narrower lookup.",
        "3. After a job, create/update with `wiki_ingest`, remove obsolete records with `wiki_delete`; run `wiki_lint` when health matters.",
        "4. The catalog derives from record frontmatter and log entries are separate files under `log/`; never edit `index.md` or `log.md`.",
        "",
        "Use `wiki_help` with `protocol`, `search`, `ingest`, `health`, `roles`, or `worktree` for detail.",
      ].join("\n")
  }
}
