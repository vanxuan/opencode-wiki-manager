# Changelog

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
