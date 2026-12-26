# Changelog

## 0.4.2 - 2026-12-26

- **Unchanged record with new `linkFrom` backlinks is logged.** In the 0.4.1
  host window a `wiki_ingest` on `concepts/voice-paths-test-coverage` returned
  `action: "unchanged"`, `log: "skipped"`, and `backlinksAdded: 2`: the two
  backlink files were written but the log entry decision was made before
  backlinks were computed. `writeWikiPage` now creates the immutable log entry
  when backlinks change, and a repeated call reports `already-linked` and
  skips the log; the unchanged target page is still skipped by
  `writeWikiChanges`.
- **HEAD-keyed history cache TTL raised from 10 min to 12 h.** The 0.4.1
  host window's `wiki_context` calls on my-srekf-nav were 21-35 minutes apart
  and every one had `freshCached: 0` with 465-962 ms git walks despite an
  unchanged HEAD. HEAD still invalidates a walk immediately, and dirty-tree
  scans still run when a ref is newer than its review cutoff; only the idle
  expiry changed. Durable cache entries use the same TTL.
- **`wiki_context` tool metadata logs `budgetTokens`.** The requested budget
  (per-call `budgetTokens` or `contextBudgetTokens`) now sits beside `tokens`
  in tool metadata/debug lines, so a brief over the 1,500 default can be
  attributed to an explicit caller budget instead of looking like a budget
  bug.
- Validation: 174 tests (173 pass, 1 symlink skip on Windows), typecheck clean.

## 0.4.1 - 2026-12-26

- **Log entry failure no longer loses the record write.** In the 2026-12-25/26
  Magento window (`/var/www/html/ecom-headless/.opencode/wiki/log` was
  root-owned mode 755 while OpenCode runs as `www-data`), the first 0.4.0
  `wiki_ingest` failed with `EACCES` and the model then passed `log: false` on
  every later ingest, so all 0.4.0 writes logged `log: "skipped"`. `wiki_ingest`
  now writes the record and any `linkFrom` backlinks as one atomic batch first,
  then attempts the immutable `log/` entry in a separate batch. If the log
  entry cannot be written, the record stays saved, the result reports
  `log: "skipped"`, omits `logEntry`, adds a `logWriteFailed` warning (with a
  bounded error reason), and increments `warningKinds.logWriteFailed`; the same
  warning detail is reported by `wiki_delete`.
- Fixed the date-dependent `wiki-040` log test that hardcoded 2026-12-25 for a
  log entry created with the wall clock (failed from 2026-12-26 onward), and
  added a cross-platform test where `<wiki>/log` is a regular file so the page
  write must survive the log failure.
- Validation: 172 tests (171 pass, 1 symlink skip on Windows), typecheck clean.

## 0.4.0 - 2026-12-25

- **Typed team records: knowledge, skill, and instruction.** Content frontmatter
  gains `kind` (`knowledge` default, `skill`, `instruction`) and `summary`;
  legacy four-key pages still load, default to `knowledge`, and are
  self-cataloged once rewritten. `wiki_search` and `wiki_context` accept a
  `kind` filter and expose `kind` on hits/briefs; the digest lists record-kind
  counts plus skill/instruction playbooks; `wiki_status` and `wiki_lint` report
  `Records by kind`. Invalid kinds are rejected on write and flagged in
  frontmatter.
- **Full create/update/delete CRUD.** `wiki_ingest` adds `mode: "update"`
  (existing record required; omitted title/kind/tags/refs/body/review date are
  preserved, metadata-only edits supported) and returns `kind`, `summary`,
  `log: "recorded" | "skipped"`, and `logEntry` instead of `index`. New
  `wiki_delete` tool + `deleteWikiPage` removes a record with `expectedRev`
  conflicts, `dryRun`, `not-found`, inbound-link warnings (`danglingInbound`),
  and a `delete` log entry; linking records are reported, never rewritten.
  Both write tools are registered only outside `reader`/`writes: "off"`.
- **Merge-safe catalog and history; no shared file rewrites.** Writes and
  deletes never touch legacy `index.md` or `log.md`. The catalog is derived
  from record frontmatter; legacy `index.md` is read-only fallback for
  summaries and membership, and duplicate or missing-file index entries are
  ignored (no findings, no collapsing). Every write, delete, and `wiki_log
  append` creates one immutable timestamped file under `log/`; `wiki_log
  recent`, `wiki_status`, and the digest read legacy `log.md` plus `log/`
  entries in date order, and content scans skip `log/`. A real two-branch git
  merge adding records and log entries is conflict-free.
- **Guidance and docs.** Minimal prompt (<1,200 chars) covers the three kinds,
  CRUD, `wiki_delete`, and merge-safe storage; compact/full prompts,
  `wiki_help`, `/wiki seed|lint|review|sync`, and the capture nudge direct
  agents to typed records and away from hand-editing `index.md`/`log.md`.
  README, package description/version, and historical behavior notes updated.
- Validation: 171 tests (170 pass, 1 symlink skip on Windows; typecheck clean),
  including new `test/wiki-040.test.ts` acceptance coverage AC-1..AC-8;
  legacy tests intentionally updated for removed index/log write behavior and
  tools/registrations count (9 tools for writers, 7 for read-only, 11
  registrations).

## 0.3.15 - 2026-12-25

- **Recall: path-first briefs and a surface that shows trust signals.** Source
  path matches now sort above lexical-only hits even when a prose page repeats
  the query terms; every hit carries `pathMatched`, its portable `sourceRefs`,
  review age (`(Nd ago)`), an H2 section outline, and (when freshness ran) a
  staleness marker. `wiki_context` now defaults to `freshness: "top"` (git
  staleness for the top hits); explicit `freshness: "none"` skips the probe.
  Snippets clip on word boundaries instead of cutting mid-word. The brief also
  reports content drift (`N page(s) differ from canonical`, `Worktree wiki
  differs from canonical`, `/wiki sync`) instead of page-set counts only.
- **Recall: catalog summaries and an always-on digest.** `index.md` summaries
  are parsed (wikilink and wrapped markdown entries), attached to graph nodes
  as `catalogSummary`, and indexed at weight 2 so a page's catalog summary is
  searchable. The context hook appends a compact `## Wiki digest` (content
  counts by directory, latest review, three recent log headings, top hubs)
  built once per setup; new `injectDigest` option defaults to `true`.
- **Capture guidance and page health.** The minimal protocol and `wiki_help`
  now name capture examples (decisions, gotchas/invariants, runbooks) and
  exclusions (changelogs, release timelines), and keep the minimal prompt
  under 1,200 chars. `wiki_ingest` warns on oversized pages (>12,000 bytes) and
  heading-heavy pages (>12 H2) with new `oversizedPage`/`tooManyHeadings`
  `warningKinds`; duplicate appends stay unchanged without page-health noise.
  `wiki_lint` and `wiki_status` report the same flags, focused lints scope
  them to the focus, and `findingCount` includes them.
- **Coverage feedback.** `wiki_context` records missing paths in a durable
  per-workspace backlog in `ctx.storage` (deduped, capped at 200, pruned when
  later covered) and `wiki_status` lists the backlog. Full `wiki_lint` runs add
  **Hot uncovered files** from the bounded git churn walk (an exact `hotDays`
  window, 1-365, default 14; commit counts persisted in the durable cache,
  version 2, and a memory hit warms the durable entry). Low-signal root files,
  lockfiles, binaries, excluded directories, and wiki files are skipped; the
  hot probe requires an exact window so a wider cached staleness walk cannot
  inflate commit counts. Focused lints skip it and `hotDays` is accepted by
  `wiki_lint`.
- **Worktree sync and optional capture nudge.** `/wiki sync` compares content
  drift and submits role-aware commit/cherry-pick/lint guidance (readers and
  external wikis get non-mutating guidance). New opt-in `captureNudge`
  (default `false`) registers `execute.after` and experimental
  `experimental.idle` hooks; after a completed mutating tool without
  `wiki_ingest`, idle admits one synthetic `wiki_ingest` reminder with
  `sourceRefs` unless background work is pending, with all hook/synthetic
  paths guarded for older hosts. The git-walk cache now stores per-file
  commit counts and warms the durable cache from a memory hit.
- Validation: 166 tests on Node 24.23.0 (165 pass, 1 symlink skip; typecheck
  clean); new `test/wiki-0315.test.ts` and `test/index.test.ts` cases cover
  path-first ranking, catalog summaries, word-boundary snippets, brief
  refs/age/outline/staleness/drift, default freshness, page health in
  write/lint/status/ingest, coverage storage, hot uncovered files (including
  the exact-window check after a wider cached walk), digest injection,
  `/wiki sync`, capture nudge, and new option defaults. Workspace wiki cleanup
  (current-state pages plus split history) is in the workspace repository, not
  this package.

## 0.3.14 - 2026-12-25

- **Tool diagnostics: bounded error messages on `toolError` results.** The
  2026-12-23..25 Magento window (63 records on 0.3.13, 14 tool calls, zero
  warn/error) exposed two `wiki_ingest` `invalid-input` failures at
  `2026-12-24T02:25:19Z`/`02:25:30Z` against `concepts/email-repayment-link`:
  the agent passed `appendTo: "Gotchas"` and `"Gotchas:"` for the page's
  plain `Gotchas:` block, so the error never reached the debug log. Error
  results now include a bounded `errorMessage` (clipped to 160 chars).
- **`appendTo` missing-section errors list available headings.** The same
  failure now reports `Available sections: # ..., ## ...` (up to 12, fence
  aware), so a wrong heading is fixed in one call.
- **`wiki_context` respects `limit` when adding missing-path fallback hits.**
  `Math.max(1, limit - initialHits.length)` added a fallback hit even when
  the initial search already filled `limit`, returning up to `limit + 1`
  pages (observed 5 with default limit 4 at 2026-12-25T02:09:56Z and 5 with
  `limit: 4` at 02:48:25Z). Fallback hits are now added only when room remains.
- **Every log line carries `version` and `setupId`.** Setting lines had
  `version`, but 27 other 0.3.13 lines (`context hook`, `tool`) had `setupId`
  only. `withContext` now stamps the loaded version on every line.
- Validation: 147 tests (146 pass, 1 symlink skip) on Node 24.23.0, typecheck
  clean; new tests cover fallback-hit limit, missing-section heading hints,
  bounded `errorMessage` on error results, and version/setupId on disabled.

## 0.3.13 - 2026-12-23

- **Precision: coverage-aware multi-term search.** `wiki_search` and `wiki_context` no longer fill long natural-language queries with pages matching one common word. Multi-term lexical hits must match at least `max(2, ceil(terms × 0.3))` distinct query terms, and weak prose matches below 35% of the best pure-lexical score are dropped. `why` now prints the coverage, for example `term payment result thank (4/7)`. A query such as `OTP countdown register forgot password setting` returns only the OTP page, and `SWA-427` returns no hits instead of pages matching only `SWA`.
- **Precision: path suffixes and common basenames.** Multi-segment paths now match sourceRef suffixes (`internal/app/wishlist/service.go` matches `bff/internal/app/wishlist/service.go` at score +6) and only fall back to a basename when that basename appears on at most two pages. Generic basenames such as `service.go` (41 pages in the 2026-12-23 Magento wiki) and `page.tsx` (23 pages) no longer boost unrelated pages in `wiki_context`.
- **Snippets: IDF-weighted sections and rare-term anchors.** The best section is chosen by query-term IDF rather than raw counts, so a short section with a rare term beats a long section repeating a common word. The snippet window picks the position covering the highest total query-term weight and folds diacritics before searching, so rare terms stay visible.
- **Diversity: near-duplicate sourceRefs penalty.** Pages sharing the exact same non-empty `sourceRefs` set (the same group `wiki_lint` reports) are penalized below their first owner, with `near-duplicate sourceRefs of <page>` in `why`.
- Validation: 145 tests on Node 24.23.0 (144 pass, 1 symlink skip; typecheck clean); new `test/wiki-0313.test.ts` covers coverage filtering, weak-tail removal, suffix vs common-basename paths, rare-term section/snippet selection, and near-duplicate diversification.

## 0.3.12 - 2026-12-23

- **`linkFrom` closes the orphan loop.** `wiki_ingest` now accepts `linkFrom` (up to 5 existing page ids) and adds a backlink to the new/updated page under `## Related` in the same atomic page/backlinks/index/log batch. Existing links are reported as `already-linked` and skipped, missing source pages fail with `not-found` before writing, `dryRun` reports planned backlinks, and result metadata logs `backlinks`/`backlinksAdded`. This turns `suggestedLinks` into a one-call fix for pages that would otherwise stay orphaned (as seen with `concepts/auth-otp-countdown` in the 2026-12-23 Magento log).
- **Coverage-gap diagnostics.** With `logFindingIds`, `wiki_context` tool lines now include up to 4 clipped `missingPathSamples` (120 chars each) alongside the `missingPaths` count, so future log analysis can distinguish path typos, wrong roots, and genuine coverage gaps without changing fallback behavior or token output.
- Validation: 140 tests on Node 24.23.0 (139 pass, 1 symlink skip; typecheck clean), covering backlink creation, existing Related sections, already-linked dedupe, atomic validation, dry-run, orphan clearing, and bounded missing-path samples.

## 0.3.11 - 2026-12-23

- **Complete `warningKinds` classification.** The 2026-12-23 Magento container log showed the first 0.3.10 `wiki_ingest` (`concepts/auth-otp-countdown`) logging `warnings: 2` with `warningKinds: {"unresolvedRoots": 1}`: the orphan warning added by the tool wrapper was not classified, and dangling-link and collapsed-duplicate-index warnings were not classified either. `warningKinds` now counts every warning category (`missingRefs`, `unresolvedRoots`, `danglingLinks`, `duplicateAppend`, `duplicateIndexEntries`, `orphan`) and sums to `warnings`.
- Validation: new unit tests cover orphan ingest warnings, dangling links, duplicate index collapse, and the warning count invariant.

## 0.3.10 - 2026-12-22

- **Strict and actionable sourceRefs.** `wiki_ingest` now honors `strictSourceRefs: true` (or the `strictSourceRefs` setting) and rejects missing paths or unresolved logical roots with a `missing-ref` error instead of writing broken refs. Missing-root warnings name a matching sibling checkout and its `sourceRoots` setting (`bff:...` sees `../ecom-bff`); every result carries bounded `warningKinds` counts in the tool log. `wiki_lint` reports sourceRef suggestions, git-detected renames (`--diff-filter=R`, bounded recent history), and root hints on unresolved refs; focused lints say they are focused rather than full-wiki.
- **Section-aware and idempotent appends.** `wiki_ingest` accepts `appendTo` (a unique `##`/`###` heading) and inserts the block at the end of that section, fence-aware; duplicate append blocks are detected line-wise and return `unchanged` without touching page, index, or log. Result `suggestedLinks` ranks existing pages by shared sourceRefs, tags, and title terms, and is printed for the curator.
- **Better `wiki_context` coverage gaps.** A requested path with no page now falls back to path-term search (dropping generic directories like `src`, `app`, `lib`), includes closest pages in the coverage-gap line, logs `fallbackHits`, and adds up to four existing pages sharing a sourceRef with the top hits under `Related by shared sourceRef`.
- **Vietnamese/Latin diacritic folding.** Search tokenization folds diacritics (including `đ`/`Đ`) before splitting, so `trạng thái` matches `trang thai` instead of splitting into `tr`/`ng`.
- **Root diagnostics and lint.** `wiki_status` lists known logical roots and marks unresolved ones; tool metadata carries `unresolvedRoots`. `wiki_lint` reports near-duplicate content pages sharing exactly the same non-empty sourceRefs and includes them in finding counts.
- Validation: 134 tests on Node 24.23.0 (133 pass, 1 symlink skip), typecheck clean; new `test/wiki-0310.test.ts` covers root discovery/suggestions, strict mode, section append/duplicate append, suggested links, missing-path fallback, diacritic search, git renames, and near-duplicates.

## 0.3.9 - 2026-12-21

- `wiki_ingest` sourceRef warnings now suggest a nearby existing path when a
  ref is missing. In the 2026-12-21 Magento container log, dry runs and real
  ingests supplied `workspace:web/src/...` (the workspace root is `src/...`),
  `bff/...` (a separate sibling `ecom-bff` checkout), and `magento/...` (a
  sibling `magento` checkout); the warning only said `does not exist yet` and
  the three appends to `headless-loyalty-points-history` kept eight broken refs
  each time. The warning now appends `Did you mean "workspace:src/..."?` when
  dropping a redundant first directory inside the same root exists, or
  `Did you mean "magento:app/..."?` when promoting a first segment to a
  logical root exists; line/range suffixes are preserved. Unknown roots and
  refs with no nearby existing file keep the previous warning.
- Validation: 126 tests on Node 24.23.0 (1 symlink test skipped on Windows),
  typecheck clean; new test covers both suggestion forms, suffix preservation,
  and no suggestion when no candidate exists.

## 0.3.8 - 2026-12-21

- `wiki_search` and `wiki_context` tool records now include `graphCached` and
  `graphMs`, matching `wiki_status` and the `graph scan` lines from
  `wiki_graph`/`wiki_lint`, so a cold first call (177 ms in the magento log)
  can be told apart from search/brief work in the debug log.

## 0.3.7 - 2026-12-18

- Recognize standard `[Title](page.md)` index catalog entries, including
  summaries wrapped across indented continuation lines, when `wiki_ingest`
  updates `index.md`. Since 0.3.6 only `[[wikilink]]` lines matched, so an
  append to a page cataloged in the older markdown style inserted a second
  line (`index: "inserted"`) instead of updating the existing entry; the
  rewrite now replaces the whole entry block and collapses any duplicate.
- `wiki_context` tool records include `freshness`, and when `freshness: "top"`
  runs git they add `freshMs`, `freshGitMs`, and `freshCached` so a slow brief
  can be attributed in the debug log.

## 0.3.6 - 2026-12-16

- Collapse duplicate `index.md` catalog lines for the same page when
  `wiki_ingest` rewrites its catalog entry. Git merges that touch both
  branches' `index.md` can leave two lines for one page; only the first was
  updated before, leaving the second stale. The write now removes the later
  copies and reports a `Collapsed N duplicate index.md entry(s)` warning.
- `wiki_lint` and `wiki_graph` (overview) report content pages cataloged more
  than once in `index.md` as `duplicateCatalogEntries` / `duplicateIndexEntries`
  and include the duplicate page ids in lint findings and debug metadata.

## 0.3.5 - 2026-12-15

- Reuse a cached git-history walk when it started earlier than the requested
  focused `lastReviewed` window: an earlier walk is a superset, so focused
  lints on pages with different review dates no longer re-walk the same repo.
- Keep the wider cached walk when a narrower window would overwrite it, in
  both the in-memory and durable caches.
- Coalesce parallel lints onto one in-flight walk per repository/HEAD/window
  instead of each starting its own cold `git log`.
- Cache repository-root lookups for 10 minutes, removing repeated
  `git rev-parse --show-toplevel` spawns from warm focused lints on Windows.

## 0.3.4 - 2026-12-13

- `npm test` works on Node 20 and on Windows shells. The previous
  `node --test test/*.test.ts` relied on the caller expanding the glob, which
  only happens in POSIX shells or on Node 22+; under cmd.exe/PowerShell on Node
  20 the run failed outright. A small runner enumerates `test/*.test.ts`
  instead.
- CI now runs on Node 20 and 22 to match the `engines` field.
- Documentation: clone over HTTPS rather than SSH, so the quick start works for
  readers without a GitHub key.

## 0.3.3 - 2026-12-09

- Rename the `enabled` boolean to `isCanonical` so it cannot be confused with
  the plugin's own enabled state in diagnostics.
- Ship the agent-first tool set (`wiki_context`, `wiki_search`, `wiki_ingest`,
  `wiki_log`, `wiki_help`) alongside status, graph, and lint.
- Add the `minimal` protocol (under 1,200 chars), the `writes`
  (`auto`/`on`/`off`) switch, and `contextBudgetTokens` (default 1,500).

## 0.3.2 - 2026-12-09

- Persist the git-history walk in `ctx.storage` (versioned repo-hash key, same
  10 min TTL, 32-repo index), so the first lint after a reload is warm.
- Support directory `sourceRefs`, non-ASCII dirty paths, and repository-root
  refs.
- Bound the history walk at 30 s and add a `gitSlow` lint note over 10 s.
- Report ingest page/content counts with an orphan warning, and add graph trace
  fields to status.

## 0.3.0 - 2026-12-07

- First public release: role-aware markdown wiki with `wiki_status`,
  `wiki_graph`, and `wiki_lint`, guarded ingest, portable `root:path`
  `sourceRefs`, and the `/wiki` command.
