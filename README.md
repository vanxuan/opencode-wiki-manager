# opencode-wiki-manager

An [OpenCode 2](https://opencode.ai/) plugin that gives an agent a durable project wiki and the workflow to use it: path-aware recall before an edit, one-call capture after a finding, and deterministic health checks. The wiki is plain markdown under version control.

The plugin also works when `opencode-auto-worktrees` is installed. Its writer guard decides who may write; this plugin explains how to cooperate and never enforces permissions itself.

## Agent workflow

```text
Before a non-trivial edit
  wiki_context({ query, paths: [files being edited] })
  read the linked pages

After a durable finding
  wiki_ingest({ page, title, summary, sourceRefs, body })
  -> writes the page, index.md, and log.md

When health matters
  wiki_lint (git staleness, dead refs, page health, hot uncovered files)
  wiki_status({ compare: "content" }) in a worktree
  /wiki sync in a worktree with wiki drift
```

Available tools (all direct, `codemode: false`):

| Tool | Access | Purpose |
| --- | --- | --- |
| `wiki_status` | read | Structural status, page health, coverage backlog, drift, optional content comparison |
| `wiki_graph` | read | Backlinks, outlinks, neighbors, orphans, dangling links |
| `wiki_lint` | read | Deterministic health report, including git staleness, page health, and hot uncovered files |
| `wiki_search` | read | Ranked page/section lookup by query, source path, and tags |
| `wiki_context` | read | Token-budgeted task brief built from search plus graph context |
| `wiki_ingest` | write | Create/update a page plus its index and log entries in one call |
| `wiki_log` | read/write | Recent timeline entries; append a standalone entry |
| `wiki_help` | read | On-demand protocol and workflow guidance |

`wiki_ingest` is not registered for `reader` sessions or when `writes: "off"`. `wiki_log` stays available in those sessions, but its append mode is refused.

## How it works

1. On load, the plugin resolves `directory` against the current checkout. Relative paths stay inside the checkout; absolute paths and `~/...` are allowed. A directory that equals the workspace, the canonical checkout, or one of their ancestors is refused. Symlinks are resolved before that check.
2. A role-aware protocol is injected into the model context. The default `minimal` protocol is a short card (<1,200 chars) that names the recall/capture/health loop and capture examples; `compact` and `full` keep more maintenance detail, and `wiki_help protocol` returns the full text on demand. Unless `injectDigest: false`, the context hook also appends a compact `## Wiki digest` (content counts, latest review, recent log headings, hubs) built once per setup.
3. The eight tools read the files on disk. Search and brief calls use the cached wiki graph; `wiki_lint` walks git, and `wiki_context` runs git for the top hits by default (`freshness: "none"` skips the probe).
4. `/wiki` supports status, lint, review, seed, find, context, sync, and help. Find/context compute results before submitting the prompt; sync compares content drift and submits role-aware merge guidance; help includes the requested guidance.
5. `wiki_ingest` validates the page id, portable refs, links, encoding, and revision before writing the page, `index.md`, and `log.md` as one ordered batch. It warns when a page grows past 12,000 bytes or 12 level-2 headings.

## Install

The package is not published on npm yet. Clone the repository and register the checkout by absolute path:

```sh
git clone https://github.com/vanxuan/opencode-wiki-manager.git
cd opencode-wiki-manager
npm install
```

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": [
    {
      "package": "/absolute/path/to/opencode-wiki-manager",
      "options": {
        "directory": ".opencode/wiki",
        "tools": true,
        "maxPages": 500,
        "role": "auto",
        "protocol": "minimal",
        "writes": "auto",
        "contextBudgetTokens": 1500,
        "logLevel": "info",
        "logFile": "/tmp/wiki-manager.log"
      }
    }
  ]
}
```

A local plugin entry must point at the directory, not a bare `.ts` file.

When the package is published, the npm form works too:

```jsonc
{
  "$schema": "https://opencode.ai/config.json",
  "plugins": ["opencode-wiki-manager"]
}
```

Config changes hot-reload; use `reload` (V2 CLI) to force a full reload. A `reload` can briefly show an empty plugin list; query it again.

## Project registration and per-member settings

Register the plugin in the tracked project config `.opencode/opencode.jsonc`, so every new worktree receives the same entry. Each developer keeps a Git-ignored `.opencode/wiki-manager.json` in the canonical checkout:

```jsonc
{
  "enabled": true,
  "directory": ".opencode/wiki",
  "tools": true,
  "role": "auto",
  "protocol": "minimal",
  "writes": "auto",
  "contextBudgetTokens": 1500,
  "logLevel": "info",
  "logFile": "/tmp/wiki-manager.log"
}
```

The plugin always reads `.opencode/wiki-manager.json` from `ctx.location.project.canonical`, so every worktree uses the canonical file. There is no `settingsFile` option, and sibling `.local.json` files are ignored. When the file is absent, inline options apply; when it is malformed, the error is logged and inline options apply.

## Options

| Option | Type | Default | Description |
| --- | --- | --- | --- |
| `enabled` | boolean | `true` | Master switch. |
| `directory` | string | `".opencode/wiki"` | Wiki root, relative to the current checkout; absolute and `~/...` paths are accepted. A relative path gives each worktree its own copy. |
| `tools` | boolean | `true` | Register the wiki tools. `false` keeps the protocol and `/wiki` only. |
| `maxPages` | integer | `500` | Page cap for graph, status, lint, search, and sync scans. |
| `role` | string | `"auto"` | `auto`, `writer`, `reader`, or `isolated`; `shared` and `external` are derived from the checkout and wiki location. |
| `protocol` | string | `"minimal"` | Injected text size: `minimal`, `compact`, or `full`. |
| `writes` | string | `"auto"` | `auto`/`on` register `wiki_ingest` outside `reader`; `off` keeps every tool read-only. |
| `contextBudgetTokens` | integer | `1500` | Default `wiki_context` budget, 250-8000; per-call `budgetTokens` overrides it. |
| `injectSubagents` | boolean | `true` | Inject the protocol into child/subagent sessions when the host can detect them. |
| `injectDigest` | boolean | `true` | Append the compact always-on wiki digest to the context hook. |
| `captureNudge` | boolean | `false` | After completed mutating tools without `wiki_ingest`, admit one synthetic capture reminder on idle (requires host hooks and `ctx.session.synthetic`; deferred while background work is pending). |
| `sourceRoots` | object | - | Map logical ref roots to absolute directories for `root:path` refs. |
| `logLevel` | string | `"error"` | `debug` adds bounded tool and graph-scan summaries (never page text). |
| `logFile` | string | - | JSONL diagnostics path. |
| `logMaxBytes` | integer | `0` | Rotate the log to `.1` after this size; 0 disables rotation. |
| `logFindingIds` | boolean | `false` | Add page ids and bounded `missingPathSamples` to lint/tool debug metadata. |

`staleDays` is a per-call argument of `wiki_status` and `wiki_lint`, not a settings option. There is no log-entry cap setting; `logMaxBytes` bounds the diagnostic JSONL file instead.

### `writes` and roles

- `auto`: `reader` never gets `wiki_ingest`; every other role does.
- `on`: same as auto for non-readers.
- `off`: no write registration; `wiki_log` recent still works.
- `shared`: talk to the writer guard before editing; `wiki_ingest` is advisory.
- `isolated` (the auto role in a worktree): edit locally and commit.

### Source refs

Use portable `<root>:<path>` refs:

- `workspace:src/foo.ts` — the current checkout (worktree or canonical).
- `canonical:src/foo.ts` — the canonical checkout.
- `wiki-manager:src/wiki/lint.ts` — a sibling package directory; an `opencode-` prefix is optional.
- `https://...` — external evidence.

A ref may name a file or a directory. Inside a git repository, staleness for a directory ref follows the newest commit (or working-tree change) of any file under it, and a ref to the repository root is evaluated against the whole repository. Refs outside git use file or directory mtime. Absolute refs still resolve on this machine but are reported as non-portable. Unknown logical roots produce a warning, not a write failure. A ref that escapes its root fails the write.

## Write safety

`wiki_ingest`:

- Generates frontmatter from fields (`title`, `tags`, `sourceRefs`, `lastReviewed`); a body starting with `---` is rejected.
- Adds an H1 when the body has none.
- Rejects malformed ids (`../x`, absolute paths, `index`, `log`) and directory/symlink escapes.
- Rejects U+FFFD replacement characters unless `allowEncodingDamage: true`.
- Rejects dangling wiki links unless `allowDangling: true`.
- Supports `expectedRev`; a mismatch returns the current revision and writes nothing.
- Preserves omitted metadata and the old `lastReviewed` on update; `reviewed: true` sets today, a date is used as written.
- Returns `action`, `rev`, `previousRev`, `bytes`, `index`, `log`, warnings, and a graph summary. No page text is returned.
- Supports `dryRun: true`, which validates and reports without writing.

Writes go through one ordered batch: page, `index.md`, `log.md`. If a rename fails, previous contents are restored. `mode` is `upsert` (default), `create`, `replace`, or `append`.

`wiki_log`:

- `recent` returns only matching entries, newest last, capped by `limit`.
- `append` writes a typed `## [YYYY-MM-DD] op | title` block.

## Search and brief

`wiki_search` scores title x4, tags x3, catalog summaries x2, headings x2, and body, with BM25 and a small graph/freshness bonus. Path-matched pages sort ahead of lexical-only hits and carry `pathMatched`; exact source path +8, multi-segment path suffix +6, directory prefix +4, rare/unique basename +3 (common names like `service.go` do not match a multi-segment path by basename), and each required tag +5. Multi-term queries require meaningful coverage (at least `max(2, ceil(terms × 0.3))` terms for pure prose hits) and drop weak tail matches below 35% of the best lexical score; `why` shows `term ... (matched/total)`. The matching section and snippet are IDF-weighted around rare query terms; snippets clip on word boundaries. Pages sharing the exact same `sourceRefs` set are penalized as near-duplicates. `index.md` and `log.md` are excluded. Results include `why`, a bounded snippet, `lastReviewed`, `rev`, and `pathMatched`.

`wiki_context` builds a brief:

- Path-first matching pages with `refs:` (sourceRefs), review age (`(Nd ago)`), an H2 `sections:` outline, and a staleness marker (`| stale`, `| fresh`, ...) when freshness runs.
- Best matching section plus any gotcha/decision/constraint/limitation section.
- Related pages from inbound/outbound edges and shared sourceRefs.
- A coverage gap for each requested path with no page; gaps are also recorded in a durable per-workspace backlog (deduped, capped at 200, pruned when later covered) shown by `wiki_status`.
- Cheap graph health and worktree content drift (`N page(s) differ from canonical`, with `/wiki sync` guidance).
- `freshness: "top"` (the default) adds git staleness for the top pages only; `freshness: "none"` skips the git probe.
- Deterministic truncation to `budgetTokens`; the header and top title survive.

## Role policy

`role: "auto"` resolves to `shared` when the wiki is inside the canonical checkout and `isolated` in a worktree. `shared` sessions check for a `writer` tool and claim it before wiki edits; `isolated` sessions edit and commit locally. `reader` is read-only. `external` may write but should use `expectedRev`. This plugin never enforces permissions and never reads another plugin's writer state.

## Worktrees

Each worktree gets its own wiki copy when `directory` is relative. `wiki_status({ compare: "content" })` compares page ids and SHA-1s with the canonical wiki and reports same, local-only, canonical-only, and diverged pages. `wiki_context` reports page counts and warns when the local content differs from canonical, pointing at `/wiki sync`, which computes content drift and submits role-aware commit/cherry-pick/lint guidance (readers and external wikis get read-only guidance). The plugin never merges, commits, or deletes a worktree.

## Health checks

`wiki_lint` reports frontmatter, stale/dead/unverified/empty refs, unresolved roots, non-portable refs, page health (pages over 12,000 bytes or 12 H2 headings), hot uncovered files, orphans, dangling links, uncataloged pages, duplicate `index.md` catalog entries, missing `lastReviewed`, and encoding damage. `wiki_ingest` updates both `[[wikilink]]` and standard `[Title](page.md)` catalog entries (including wrapped continuation summaries), collapses duplicate catalog lines for the page it writes (a common git-merge artifact), and warns about the cleanup. `wiki_ingest` also adds `oversizedPage`/`tooManyHeadings` warnings (non-blocking, counted in `warningKinds`); `wiki_status` lists flagged pages, and focused lints scope page health to the focus. Full lints add **Hot uncovered files**: files changed most in `hotDays` (default 14, 1-365) that no content page's `sourceRefs` covers, skipping the wiki directory, build/dependency directories, lockfiles, binaries, and low-signal root files (`README.md`, `AGENTS.md`, `LICENSE`); focused lints omit them.

Cost is dominated by git: one bounded `git log` walk per repository, then a working-tree scan only when a ref is newer than its page's review cutoff (directory refs always scan the tree when a cutoff exists). Probes are async, walks for different repos run concurrently, and a 10 min HEAD-keyed cache makes repeat lints cheap; a new commit invalidates the walk immediately. A cached walk from an earlier window covers a later focused window, parallel lints coalesce onto one in-flight walk, and repository-root lookups are cached briefly so warm focused lints do not keep spawning `git rev-parse`. When the host exposes durable plugin storage, completed walks and per-file commit counts are also saved there (version 2 shape, versioned repo-hash key, same 10 min TTL, at most 32 repositories), so the first lint after a plugin reload is warm instead of a cold 10 s walk; a memory hit warms the durable entry too, and cache reads and writes are best-effort and never fail a lint. The durable value holds repository file paths, commit timestamps, and commit counts only, never file contents. The hot-churn probe requires an exact window so a wider cached staleness walk cannot inflate commit counts. History walks have a 30 s timeout, and a walk over 10 s sets `gitSlow`/adds a lint note so the margin is visible. A failed probe marks affected refs **unverified**, never fresh.

`wiki_status` is git-free and lists the coverage backlog from plugin storage. `wiki_context` is git-free only when `freshness: "none"` is requested. `staleDays` adds a frontmatter age wheel only when asked.

## `/wiki` command

- `/wiki` or `/wiki status` — structural status.
- `/wiki lint` — full health workflow.
- `/wiki review <page>` — restricted lint before updating `lastReviewed`.
- `/wiki seed` — create the initial wiki.
- `/wiki find <query>` — pre-computed search results in the prompt.
- `/wiki context <task>` — pre-computed brief.
- `/wiki sync` — compare content drift with canonical and submit role-aware merge/commit guidance.
- `/wiki help [topic]` — overview/protocol/search/ingest/health/roles/worktree.

## Diagnostics

`logLevel: "debug"` emits JSONL events, and every line carries the loaded package `version` plus a per-setup `setupId`: `resolved` (plugin version, settings source, `gitCache` availability, `injectDigest`, `captureNudge`), `enabled` (role, protocol, writes, tool count, `isCanonical`), `context hook` (one line per session per setup, including `digestChars`), `tool` (session id, duration, graph-cache fields, and bounded counts; never page text; a `toolError` result adds a bounded `errorMessage`, clipped at 160 chars), `graph scan` (cache hit/miss and duration), `capture nudge`, and `command`. A thrown tool failure is a `warn` line with the tool, session, duration, and error. Lint tool lines add `missingRefs`/`unverifiedRefs` (ref counts, alongside the page counts), `pageHealth`, `hotUncovered`/`hotDays`, and `gitSlow`; `gitCached` includes durable hits after a reload. `wiki_status`, `wiki_search`, and `wiki_context` tool lines expose `graphCached`/`graphMs`; `wiki_status` adds `pageHealth` and `coverageBacklog`, and `wiki_context` adds `freshness` plus `freshMs`/`freshGitMs`/`freshCached` when freshness runs git. `logMaxBytes` rotates to `.1`; `logFindingIds` adds page ids to finding metadata and up to 4 clipped `missingPathSamples` (120 chars each) to `wiki_context` tool lines. `wiki_ingest` tool lines add `backlinks`/`backlinksAdded` when `linkFrom` is used.

## Local development

```sh
npm install
npm run check        # typecheck + unit tests
npm run typecheck
npm test
```

Verify a running instance:

```sh
opencode plugin list
opencode api get '/api/plugin?location%5Bdirectory%5D=%2Fpath%2Fto%2Fproject'
```

Look for `wiki-manager` with `state.status: "active"`, then call `wiki_status` or run `/wiki status`.

## Architecture

- `src/index.ts` — `Plugin.define` entrypoint: directory resolution, role selection, hook/tool/command registration, cleanup.
- `src/options.ts`, `src/types.ts` — option validation and public types.
- `src/wiki/` — parser/sections, graph, source refs, staleness, lint, status, search, brief, write, sync, help, prompt, page-health, digest, coverage.
- `src/tools/` — one wrapper per tool plus shared config/debug helpers.
- `src/wiki-tools.ts` — public barrel (`createWikiTools`, tool constants, config).
- `test/` — `node:test` unit tests; no running OpenCode server needed.

## Credits

The original wiki parser, link graph, staleness checks, and lint report are adapted from [OpenCodeRAG](https://github.com/MrDoe/OpenCodeRAG), copyright Christoph Döllinger, MIT licensed. See `NOTICE`.

## 0.3.15 behavior notes

- Path-matched search hits sort above lexical-only hits; results expose `pathMatched`. Catalog summaries from `index.md` (plain or wrapped entries) are attached as `catalogSummary` and indexed at weight 2. Snippets clip on word boundaries.
- `wiki_context` defaults to `freshness: "top"` (set `"none"` to skip git). Briefs list `refs:`, review age, an H2 `sections:` outline, a staleness marker per hit, and a content-drift warning with `/wiki sync` guidance in a worktree.
- The context hook appends a stable `## Wiki digest` (`injectDigest`, default `true`). Capture guidance in the minimal protocol and `wiki_help ingest` names examples (decisions, gotchas/invariants, runbooks) and exclusions (changelogs, release timelines).
- `wiki_ingest` warns on pages over 12,000 bytes or 12 H2 headings (`oversizedPage`, `tooManyHeadings`); duplicate appends stay `unchanged` without page-health noise. `wiki_lint` and `wiki_status` report the same flags.
- `wiki_context` records missing paths in a durable per-workspace coverage backlog (shown by `wiki_status`). Full `wiki_lint` adds **Hot uncovered files** from the bounded git churn walk (exact `hotDays` window, default 14; commit counts persisted in durable cache version 2).
- `/wiki sync` computes content drift and submits role-aware commit/cherry-pick/lint guidance. Opt-in `captureNudge` (default `false`) registers `execute.after` and `experimental.idle` hooks and admits one synthetic capture reminder after completed edits without `wiki_ingest`, skipping dry runs and pending background work; older hosts without hooks or `synthetic` stay unaffected.

## 0.3.10 behavior notes

- `wiki_ingest` accepts `appendTo` for section-aware appends and returns `unchanged` for duplicate append blocks; a missing heading error lists the page's available headings (up to 12). Results list `suggestedLinks` (shared sourceRefs/tags/title terms). Missing `sourceRefs` warn with nearby-path or sibling-checkout hints; set `strictSourceRefs: true` (per call or in settings) to reject them. Tool metadata `warningKinds` classifies every warning (`missingRefs`, `unresolvedRoots`, `danglingLinks`, `duplicateAppend`, `duplicateIndexEntries`, `orphan`) and its counts sum to `warnings`.
- `wiki_ingest` accepts `linkFrom` (up to 5 existing page ids) to add a backlink under `## Related` in the same rollback-capable batch. Pages that already link to the target are reported as `already-linked` and left unchanged; missing targets fail with `not-found` before any write; `dryRun` reports planned backlinks without writing. Results list `backlinks` and tool lines add `backlinks`/`backlinksAdded`, so a create can clear the orphan warning without a second edit.
- `wiki_context` logs bounded `missingPathSamples` (up to 4, clipped at 120 chars) when `logFindingIds` is enabled; the fallback behavior and token budget are unchanged.
- `wiki_context` falls back to path-term search for uncovered paths, shows closest pages in the coverage-gap line, and lists pages related by shared sourceRefs.
- Search folds Latin/Vietnamese diacritics (`tr?ng th?i` matches `trang thai`).
- `wiki_lint` adds dead-ref suggestions and git-detected renames, root hints, focused-lint scope, and near-duplicate page groups sharing the same sourceRefs. `wiki_status` lists logical `sourceRoots` and unresolved roots.
- Search (0.3.13) drops low-coverage/weak-tail multi-term matches, shows `(matched/total)` coverage in `why`, matches multi-segment path suffixes before falling back to rare basenames, picks sections/snippets by IDF with rare-term anchors, and penalizes near-duplicate sourceRef pages.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under [MIT](LICENSE).
