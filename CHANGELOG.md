# Changelog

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
