# opencode-wiki-manager

An [OpenCode 2](https://opencode.ai/) plugin that gives an agent a durable, merge-safe team wiki and the workflow to use it: typed **knowledge**, **skill**, and **instruction** records shared after each job, path-aware recall before an edit, full create/update/delete, and deterministic health checks. The wiki is plain markdown under version control; every record and every log entry is a separate file, so parallel branches merge cleanly without rewriting a shared `index.md` or `log.md`.

The plugin also works when `opencode-auto-worktrees` is installed. Its writer guard decides who may write; this plugin explains how to cooperate and never enforces permissions itself.

## Agent workflow

```text
Before a non-trivial edit
  wiki_context({ query, paths: [files being edited], kind? })
  read the linked records

After each job: share knowledge, skills, and instructions
  wiki_ingest({ page, kind, title, summary, sourceRefs, body })
  -> writes one self-contained record + one immutable log/ entry file
  wiki_ingest({ page, mode: "update", expectedRev, summary?, body? })
  wiki_delete({ page, expectedRev })        # remove obsolete records
  -> never touches legacy index.md or log.md

When health matters
  wiki_lint (git staleness, dead refs, page health, hot uncovered files)
  wiki_status({ compare: "content" }) in a worktree
  /wiki sync in a worktree with wiki drift
```

Available tools (all direct, `codemode: false`):

| Tool | Access | Purpose |
| --- | --- | --- |
| `wiki_status` | read | Structural status, records by kind, page health, coverage backlog, drift, optional content comparison |
| `wiki_graph` | read | Backlinks, outlinks, neighbors, orphans, dangling links |
| `wiki_lint` | read | Deterministic health report, including git staleness, record kinds, page health, and hot uncovered files |
| `wiki_search` | read | Ranked record/section lookup by query, source path, tags, and `kind` |
| `wiki_context` | read | Token-budgeted task brief built from search plus graph context; accepts `kind` |
| `wiki_ingest` | write | Create/update a typed record and its immutable log entry in one call |
| `wiki_delete` | write | Delete one record (revision-aware, dry-run, inbound-link warnings) and log the deletion |
| `wiki_log` | read/write | Recent history from legacy `log.md` plus `log/` entry files; append a new immutable entry file |
| `wiki_help` | read | On-demand protocol and workflow guidance |

`wiki_ingest` and `wiki_delete` are not registered for `reader` sessions or when `writes: "off"`. `wiki_log` stays available in those sessions, but its append mode is refused.

## How it works

1. On load, the plugin resolves `directory` against the current checkout. Relative paths stay inside the checkout; absolute paths and `~/...` are allowed. A directory that equals the workspace, the canonical checkout, or one of their ancestors is refused. Symlinks are resolved before that check.
2. A role-aware protocol is injected into the model context. The default `minimal` protocol is a short card (<1,200 chars) that names the recall/share/health loop, the three record kinds, CRUD, and merge-safe storage; `compact` and `full` keep more maintenance detail, and `wiki_help protocol` returns the full text on demand. Unless `injectDigest: false`, the context hook also appends a compact `## Wiki digest` (content counts, records by kind, latest review, skill/instruction playbooks, recent log headings, hubs) built once per setup.
3. The tools read the files on disk: seven read tools always, plus `wiki_ingest` and `wiki_delete` for writers. Search and brief calls use the cached wiki graph; `wiki_lint` walks git, and `wiki_context` runs git for the top hits by default (`freshness: "none"` skips the probe).
4. `/wiki` supports status, lint, review, seed, find, context, sync, and help. Find/context compute results before submitting the prompt; sync compares content drift and submits role-aware merge guidance; help includes the requested guidance.
5. `wiki_ingest` validates the record id, kind, portable refs, links, encoding, and revision before writing the record and any `linkFrom` backlinks as one ordered batch, then attempting one immutable `log/<timestamp>-<op>-<slug>-<random>.md` entry in a separate best-effort batch. It never writes `index.md` or `log.md`. It warns when a record grows past 12,000 bytes or 12 level-2 headings. `wiki_delete` removes a record and records the deletion the same way, reporting inbound links instead of rewriting them.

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
| `writes` | string | `"auto"` | `auto`/`on` register `wiki_ingest` and `wiki_delete` outside `reader`; `off` keeps every tool read-only. |
| `contextBudgetTokens` | integer | `1500` | Default `wiki_context` budget, 250-8000; per-call `budgetTokens` overrides it. |
| `injectSubagents` | boolean | `true` | Inject the protocol into child/subagent sessions when the host can detect them. |
| `injectDigest` | boolean | `true` | Append the compact always-on wiki digest to the context hook. |
| `captureNudge` | boolean | `false` | After completed mutating tools without `wiki_ingest`/`wiki_delete`, admit one synthetic capture reminder on idle (requires host hooks and `ctx.session.synthetic`; deferred while background work is pending). |
| `sourceRoots` | object | - | Map logical ref roots to absolute directories for `root:path` refs. |
| `logLevel` | string | `"error"` | `debug` adds bounded tool and graph-scan summaries (never page text). |
| `logFile` | string | - | JSONL diagnostics path. |
| `logMaxBytes` | integer | `0` | Rotate the log to `.1` after this size; 0 disables rotation. |
| `logFindingIds` | boolean | `false` | Add page ids and bounded `missingPathSamples` to lint/tool debug metadata. |

`staleDays` is a per-call argument of `wiki_status` and `wiki_lint`, not a settings option. There is no log-entry cap setting; `logMaxBytes` bounds the diagnostic JSONL file instead.

### `writes` and roles

- `auto`: `reader` never gets `wiki_ingest` or `wiki_delete`; every other role does.
- `on`: same as auto for non-readers.
- `off`: no write registration; `wiki_log` recent still works.
- `shared`: talk to the writer guard before editing; `wiki_ingest`/`wiki_delete` are advisory.
- `isolated` (the auto role in a worktree): create, update, and delete records locally and commit.

### Source refs

Use portable `<root>:<path>` refs:

- `workspace:src/foo.ts` — the current checkout (worktree or canonical).
- `canonical:src/foo.ts` — the canonical checkout.
- `wiki-manager:src/wiki/lint.ts` — a sibling package directory; an `opencode-` prefix is optional.
- `https://...` — external evidence.

A ref may name a file or a directory. Inside a git repository, staleness for a directory ref follows the newest commit (or working-tree change) of any file under it, and a ref to the repository root is evaluated against the whole repository. Refs outside git use file or directory mtime. Absolute refs still resolve on this machine but are reported as non-portable. Unknown logical roots produce a warning, not a write failure. A ref that escapes its root fails the write.

## Records and merge-safe storage

Every content record is one self-contained markdown file:

```yaml
---
title: Deploy the service
kind: knowledge | skill | instruction
summary: One-line catalog summary
tags: [deploy, runbook]
sourceRefs: ["workspace:scripts/deploy.sh"]
lastReviewed: 2026-12-25
---
```

- **`knowledge`** (default, including legacy four-key pages) — facts, decisions, invariants, gotchas.
- **`skill`** — repeatable procedures and runbooks (`skills/...`).
- **`instruction`** — rules, constraints, and checklists teammates must follow (`instructions/...`).

The catalog is **derived** from record frontmatter (`kind` and `summary`), so nothing has to update a shared list. A legacy `index.md` is read-only: its entries still provide fallback summaries and catalog membership for old four-key pages, and duplicate or stale index lines produce no findings and are never rewritten. `log.md` is also read-only legacy history. Every new log entry is an immutable standalone file under `log/` with a unique timestamped name, so two branches adding records or log entries merge without `index.md`/`log.md` conflicts. `log/` is excluded from content scans; `wiki_log recent` reads legacy `log.md` plus `log/` entries in date order.

## Write safety

`wiki_ingest`:

- Generates frontmatter from fields (`title`, `kind`, `summary`, `tags`, `sourceRefs`, `lastReviewed`); `kind` is `knowledge`, `skill`, or `instruction` (default `knowledge`, invalid values rejected), and `summary` is persisted in frontmatter (derived from the body when omitted). A body starting with `---` is rejected.
- Adds an H1 when the body has none.
- Rejects malformed ids (`../x`, absolute paths, `index`, `log`) and directory/symlink escapes.
- Rejects U+FFFD replacement characters unless `allowEncodingDamage: true`.
- Rejects dangling wiki links unless `allowDangling: true`.
- Supports `expectedRev`; a mismatch returns the current revision and writes nothing.
- Preserves omitted metadata, `kind`, `title`, the body, and the old `lastReviewed` on update; `mode: "update"` requires an existing record and supports metadata-only edits. `reviewed: true` sets today, a date is used as written.
- Returns `action`, `rev`, `previousRev`, `bytes`, `kind`, `summary`, `log` (`recorded`/`skipped`), `logEntry` (`log/...`), warnings, and a graph summary. No record text is returned.
- Supports `dryRun: true`, which validates and reports without writing.

Writes go through one ordered batch for the record and any `linkFrom` backlinks; if a rename fails, previous contents are restored. The immutable log entry file is written afterward in its own batch: if `log/` is unwritable the record still saves, the result reports `log: "skipped"` without `logEntry`, and a `logWriteFailed` warning includes the bounded error reason (`wiki_delete` does the same). An unchanged record still records a log entry when `linkFrom` actually adds a backlink; repeating the same call reports `already-linked` and skips the log. `mode` is `upsert` (default), `create`, `update`, `replace`, or `append`. `index.md` and `log.md` are never written.

`wiki_delete`:

- Removes one record by id; supports `expectedRev` (conflict leaves the record in place) and `dryRun` (reports `would-delete`).
- Reports inbound links as `inboundLinks` and a `danglingInbound` warning, and never rewrites linking records.
- Writes an immutable `delete` log entry file unless `log: false`; returns `action`, `page`, `path`, `rev`, `bytes`, `kind`, `log`, `logEntry`, and warnings.
- Is not registered for `reader` sessions or `writes: "off"`.

`wiki_log`:

- `recent` returns only matching entries from legacy `log.md` and `log/` entry files, oldest first, capped by `limit`.
- `append` creates a new immutable `## [YYYY-MM-DD] op | title` entry file under `log/`; it never edits `log.md`.

`wiki_log` `append` and both write tools are refused in read-only sessions; `recent` stays available.

## Search and brief

`wiki_search` scores title x4, tags x3, frontmatter/legacy catalog summaries x2, headings x2, and body, with BM25 and a small graph/freshness bonus. It accepts a `kind` filter (`knowledge`, `skill`, or `instruction`) and returns each hit's `kind`, `why`, a bounded snippet, `lastReviewed`, `rev`, and `pathMatched`. Path-matched records sort ahead of lexical-only hits and carry `pathMatched`; exact source path +8, multi-segment path suffix +6, directory prefix +4, rare/unique basename +3 (common names like `service.go` do not match a multi-segment path by basename), and each required tag +5. Multi-term queries require meaningful coverage (at least `max(2, ceil(terms × 0.3))` terms for pure prose hits) and drop weak tail matches below 35% of the best lexical score; `why` shows `term ... (matched/total)`. The matching section and snippet are IDF-weighted around rare query terms; snippets clip on word boundaries. Records sharing the exact same `sourceRefs` set are penalized as near-duplicates. Legacy `index.md` and `log.md` and `log/` entry files are excluded from content results.

`wiki_context` builds a brief:

- Path-first matching records with `kind:`, `refs:` (sourceRefs), review age (`(Nd ago)`), an H2 `sections:` outline, and a staleness marker (`| stale`, `| fresh`, ...) when freshness runs. Pass `kind` to focus on `knowledge`, `skill`, or `instruction` records.
- Best matching section plus any gotcha/decision/constraint/limitation section.
- Related records from inbound/outbound edges and shared sourceRefs.
- A coverage gap for each requested path with no record; gaps are also recorded in a durable per-workspace backlog (deduped, capped at 200, pruned when later covered) shown by `wiki_status`.
- Cheap graph health and worktree content drift (`N page(s) differ from canonical`, with `/wiki sync` guidance).
- `freshness: "top"` (the default) adds git staleness for the top records only; `freshness: "none"` skips the git probe.
- Deterministic truncation to `budgetTokens`; the header and top title survive.

## Role policy

`role: "auto"` resolves to `shared` when the wiki is inside the canonical checkout and `isolated` in a worktree. `shared` sessions check for a `writer` tool and claim it before wiki edits; `isolated` sessions create, update, and delete records locally and commit. `reader` is read-only and never receives `wiki_ingest` or `wiki_delete`. `external` may write but should use `expectedRev`. This plugin never enforces permissions and never reads another plugin's writer state.

## Worktrees

Each worktree gets its own wiki copy when `directory` is relative. `wiki_status({ compare: "content" })` compares record ids and SHA-1s with the canonical wiki and reports same, local-only, canonical-only, and diverged records. `wiki_context` reports record counts and warns when the local content differs from canonical, pointing at `/wiki sync`, which computes content drift and submits role-aware commit/cherry-pick/lint guidance (readers and external wikis get read-only guidance). Records and per-entry `log/` files are separate files, so merging wiki branches does not conflict on shared `index.md`/`log.md`. The plugin never merges, commits, or deletes a worktree.

## Health checks

`wiki_lint` reports frontmatter (including invalid `kind`), records by kind, stale/dead/unverified/empty refs, unresolved roots, non-portable refs, page health (records over 12,000 bytes or 12 H2 headings), hot uncovered files, orphans, dangling links, uncataloged records, missing `lastReviewed`, and encoding damage. Legacy `index.md`/`log.md` are read-only and produce no dangling, duplicate, or missing-entry findings; duplicate legacy index lines are ignored. `wiki_ingest` adds `oversizedPage`/`tooManyHeadings` warnings (non-blocking, counted in `warningKinds`); `wiki_ingest` and `wiki_delete` add `logWriteFailed` when the immutable `log/` entry cannot be written; `wiki_delete` adds `danglingInbound` when linked records would break; `wiki_status` lists flagged records and counts records by kind, and focused lints scope page health to the focus. Full lints add **Hot uncovered files**: files changed most in `hotDays` (default 14, 1-365) that no content record's `sourceRefs` covers, skipping the wiki directory, build/dependency directories, lockfiles, binaries, and low-signal root files (`README.md`, `AGENTS.md`, `LICENSE`); focused lints omit them.

Cost is dominated by git: one bounded `git log` walk per repository, then a working-tree scan only when a ref is newer than its page's review cutoff (directory refs always scan the tree when a cutoff exists). Probes are async, walks for different repos run concurrently, and a 12 h HEAD-keyed cache makes repeat lints and briefs cheap; a new commit invalidates the walk immediately, and a HEAD-matched walk stays valid for a full working day (the 0.4.1 host window had `wiki_context` calls 21-35 minutes apart all missing the old 10 min TTL while HEAD had not moved). A cached walk from an earlier window covers a later focused window, parallel lints coalesce onto one in-flight walk, and repository-root lookups are cached briefly so warm focused lints do not keep spawning `git rev-parse`. When the host exposes durable plugin storage, completed walks and per-file commit counts are also saved there (version 2 shape, versioned repo-hash key, same 12 h TTL, at most 32 repositories), so the first lint after a plugin reload is warm instead of a cold 10 s walk; a memory hit warms the durable entry too, and cache reads and writes are best-effort and never fail a lint. The durable value holds repository file paths, commit timestamps, and commit counts only, never file contents. The hot-churn probe requires an exact window so a wider cached staleness walk cannot inflate commit counts. History walks have a 30 s timeout, and a walk over 10 s sets `gitSlow`/adds a lint note so the margin is visible. A failed probe marks affected refs **unverified**, never fresh.

`wiki_status` is git-free and lists the coverage backlog from plugin storage. `wiki_context` is git-free only when `freshness: "none"` is requested. `staleDays` adds a frontmatter age wheel only when asked.

## `/wiki` command

- `/wiki` or `/wiki status` — structural status.
- `/wiki lint` — full health workflow.
- `/wiki review <record>` — restricted lint before updating `lastReviewed`.
- `/wiki seed` — create the initial wiki.
- `/wiki find <query>` — pre-computed search results in the prompt.
- `/wiki context <task>` — pre-computed brief.
- `/wiki sync` — compare content drift with canonical and submit role-aware merge/commit guidance.
- `/wiki help [topic]` — overview/protocol/search/ingest/health/roles/worktree.

## Diagnostics

`logLevel: "debug"` emits JSONL events, and every line carries the loaded package `version` plus a per-setup `setupId`: `resolved` (plugin version, settings source, `gitCache` availability, `injectDigest`, `captureNudge`), `enabled` (role, protocol, writes, tool count, `isCanonical`), `context hook` (one line per session per setup, including `digestChars`), `tool` (session id, duration, graph-cache fields, and bounded counts; never page text; a `toolError` result adds a bounded `errorMessage`, clipped at 160 chars), `graph scan` (cache hit/miss and duration), `capture nudge`, and `command`. A thrown tool failure is a `warn` line with the tool, session, duration, and error. Lint tool lines add `missingRefs`/`unverifiedRefs` (ref counts, alongside the page counts), `pageHealth`, `hotUncovered`/`hotDays`, and `gitSlow`; `gitCached` includes durable hits after a reload. `wiki_status`, `wiki_search`, and `wiki_context` tool lines expose `graphCached`/`graphMs`; `wiki_status` adds `pageHealth` and `coverageBacklog`, and `wiki_context` adds `tokens`, the requested `budgetTokens`, `freshness`, and `freshMs`/`freshGitMs`/`freshCached` when freshness runs git. `logMaxBytes` rotates to `.1`; `logFindingIds` adds page ids to finding metadata and up to 4 clipped `missingPathSamples` (120 chars each) to `wiki_context` tool lines. `wiki_ingest` tool lines add `backlinks`/`backlinksAdded` when `linkFrom` is used; an unchanged page whose `linkFrom` backlinks changed now reports and logs the update instead of `log: "skipped"`.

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
- `src/wiki/` — parser/sections, typed record kinds (`records.ts`), derived graph, source refs, staleness, lint, status, search, brief, CRUD write/delete, merge-safe log entries (`log.ts`), sync, help, prompt, page-health, digest, coverage.
- `src/tools/` — one wrapper per tool plus shared config/debug helpers.
- `src/wiki-tools.ts` — public barrel (`createWikiTools`, tool constants, config).
- `test/` — `node:test` unit tests; no running OpenCode server needed.

## Credits

The original wiki parser, link graph, staleness checks, and lint report are adapted from [OpenCodeRAG](https://github.com/MrDoe/OpenCodeRAG), copyright Christoph Döllinger, MIT licensed. See `NOTICE`.

## Behavior notes

### 0.4.2 behavior notes

- **`linkFrom` backlinks on an unchanged page are logged.** The 0.4.1 host window showed a `wiki_ingest` returning `action: "unchanged"`, `log: "skipped"`, and `backlinksAdded: 2`: the backlink files were written but no immutable log entry was created. Backlink mutations now trigger the log entry (and repeating the same `linkFrom` skips it).
- **History walk cache lives 12 h per HEAD.** `wiki_context` calls 21-35 minutes apart missed the 10 min TTL and repeated the full git walk (465-962 ms) although HEAD was unchanged; the HEAD-keyed memory and durable caches now keep a walk for 12 h, and working-tree scans still run separately for refs newer than a page's review date.
- **`wiki_context` logs its requested budget.** Tool metadata now includes `budgetTokens` beside `tokens`, explaining outputs that differ from the 1,500-token default when a caller passes an explicit budget.

### 0.4.0 behavior notes

- **Typed team records.** Content frontmatter gains `kind` (`knowledge` default, `skill`, `instruction`) and `summary`; legacy four-key pages still work and default to `knowledge`. `wiki_search` and `wiki_context` accept a `kind` filter and expose `kind` on hits; the digest lists records by kind plus skill/instruction playbooks; `wiki_status` and `wiki_lint` report `Records by kind`.
- **Create, update, delete.** `wiki_ingest` adds `mode: "update"` (existing record, omitted fields/body/review date preserved) and returns `kind`, `summary`, `log: "recorded"|"skipped"`, and `logEntry` instead of `index`. New `wiki_delete` removes a record with `expectedRev`, `dryRun`, inbound-link warnings (`danglingInbound`), and a logged deletion. Both write tools are registered outside `reader`/`writes: "off"`.
- **Merge-safe derived catalog and history.** Writes and deletes never touch legacy `index.md` or `log.md`; the catalog derives from frontmatter (legacy `index.md` is read-only fallback for summaries/membership). Each write/delete/log append creates one immutable file under `log/`; `wiki_log recent`, `wiki_status`, and the digest combine legacy `log.md` with `log/` entries. Duplicate legacy index entries and index entries with no file produce no findings and are never collapsed. Real two-branch git merges with records + log entries are conflict-free.
- **Guidance.** Minimal prompt stays under 1,200 chars while naming the three kinds, `wiki_delete`, and merge-safe storage; compact/full prompts, `wiki_help`, `/wiki seed|lint|review|sync`, and the capture nudge tell agents to use typed records and never hand-edit `index.md`/`log.md`.
- Validation: 171 tests (170 pass, 1 symlink skip on Windows; typecheck clean) including `test/wiki-040.test.ts`; see CHANGELOG for details.

### 0.3.15 behavior notes

- Path-matched search hits sort above lexical-only hits; results expose `pathMatched`. Catalog summaries from `index.md` (plain or wrapped entries) are attached as `catalogSummary` and indexed at weight 2. Snippets clip on word boundaries.
- `wiki_context` defaults to `freshness: "top"` (set `"none"` to skip git). Briefs list `refs:`, review age, an H2 `sections:` outline, a staleness marker per hit, and a content-drift warning with `/wiki sync` guidance in a worktree.
- The context hook appends a stable `## Wiki digest` (`injectDigest`, default `true`). Capture guidance in the minimal protocol and `wiki_help ingest` names examples (decisions, gotchas/invariants, runbooks) and exclusions (changelogs, release timelines).
- `wiki_ingest` warns on pages over 12,000 bytes or 12 H2 headings (`oversizedPage`, `tooManyHeadings`); duplicate appends stay `unchanged` without page-health noise. `wiki_lint` and `wiki_status` report the same flags.
- `wiki_context` records missing paths in a durable per-workspace coverage backlog (shown by `wiki_status`). Full `wiki_lint` adds **Hot uncovered files** from the bounded git churn walk (exact `hotDays` window, default 14; commit counts persisted in durable cache version 2).
- `/wiki sync` computes content drift and submits role-aware commit/cherry-pick/lint guidance. Opt-in `captureNudge` (default `false`) registers `execute.after` and `experimental.idle` hooks and admits one synthetic capture reminder after completed edits without `wiki_ingest`, skipping dry runs and pending background work; older hosts without hooks or `synthetic` stay unaffected.

### 0.3.10 behavior notes

- `wiki_ingest` accepts `appendTo` for section-aware appends and returns `unchanged` for duplicate append blocks; a missing heading error lists the page's available headings (up to 12). Results list `suggestedLinks` (shared sourceRefs/tags/title terms). Missing `sourceRefs` warn with nearby-path or sibling-checkout hints; set `strictSourceRefs: true` (per call or in settings) to reject them. Tool metadata `warningKinds` classifies every warning (`missingRefs`, `unresolvedRoots`, `danglingLinks`, `duplicateAppend`, `logWriteFailed`, `orphan`, and for deletes `danglingInbound`) and its counts sum to `warnings`.
- `wiki_ingest` accepts `linkFrom` (up to 5 existing page ids) to add a backlink under `## Related` in the same rollback-capable batch. Pages that already link to the target are reported as `already-linked` and left unchanged; missing targets fail with `not-found` before any write; `dryRun` reports planned backlinks without writing. Results list `backlinks` and tool lines add `backlinks`/`backlinksAdded`, so a create can clear the orphan warning without a second edit.
- `wiki_context` logs bounded `missingPathSamples` (up to 4, clipped at 120 chars) when `logFindingIds` is enabled; the fallback behavior and token budget are unchanged.
- `wiki_context` falls back to path-term search for uncovered paths, shows closest pages in the coverage-gap line, and lists pages related by shared sourceRefs.
- Search folds Latin/Vietnamese diacritics (`tr?ng th?i` matches `trang thai`).
- `wiki_lint` adds dead-ref suggestions and git-detected renames, root hints, focused-lint scope, and near-duplicate page groups sharing the same sourceRefs. `wiki_status` lists logical `sourceRoots` and unresolved roots.
- Search (0.3.13) drops low-coverage/weak-tail multi-term matches, shows `(matched/total)` coverage in `why`, matches multi-segment path suffixes before falling back to rare basenames, picks sections/snippets by IDF with rare-term anchors, and penalizes near-duplicate sourceRef pages.

## Contributing

See [CONTRIBUTING.md](CONTRIBUTING.md). Licensed under [MIT](LICENSE).
