import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdtempSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { buildWikiBrief } from "../src/wiki/brief.js"
import { computeHotUncovered, createCoverageStore } from "../src/wiki/coverage.js"
import { buildWikiDigest } from "../src/wiki/digest.js"
import { clearGitCache, createGitWalkCache, getFileTouchTimestamps } from "../src/wiki/git.js"
import { getWikiGraph } from "../src/wiki/graph.js"
import { buildWikiHelp } from "../src/wiki/help.js"
import { formatLintReport, lintWiki } from "../src/wiki/lint.js"
import { analyzePageHealth, PAGE_H2_WARN_COUNT, PAGE_SIZE_WARN_BYTES } from "../src/wiki/page-health.js"
import { parseCatalogSummaries } from "../src/wiki/page-parse.js"
import { buildWikiCommandInstructions, buildWikiSystemPrompt, parseWikiAction } from "../src/wiki/prompt.js"
import { searchWiki } from "../src/wiki/search.js"
import { createSourceResolver } from "../src/wiki/source-refs.js"
import { formatWikiStatus, inspectWiki } from "../src/wiki/status.js"
import { writeWikiPage } from "../src/wiki/write.js"
import { createWikiTools } from "../src/wiki-tools.js"
import { parseOptions } from "../src/options.js"

function refsYaml(refs: readonly string[]): string {
  return refs.length > 0 ? refs.map((ref) => `"${ref}"`).join(", ") : ""
}

function pageFile(
  title: string,
  body: string,
  options: { refs?: readonly string[]; tags?: readonly string[]; reviewed?: string } = {},
): string {
  return [
    "---",
    `title: "${title}"`,
    `tags: [${(options.tags ?? ["wiki"]).join(", ")}]`,
    `sourceRefs: [${refsYaml(options.refs ?? [])}]`,
    `lastReviewed: ${options.reviewed ?? "2030-01-01"}`,
    "---",
    `# ${title}`,
    "",
    body,
    "",
  ].join("\n")
}

function writeWikiFile(wikiDir: string, relative: string, content: string): void {
  const target = path.join(wikiDir, relative)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(target, content, "utf8")
}

function makeWiki(
  pages: Record<string, string>,
  indexLines: string[],
  log = "# Wiki log\n\n## [2026-12-25] seed | initial\n",
): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wiki-0315-"))
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "index.md"), `# Wiki index\n\n${indexLines.join("\n")}\n`, "utf8")
  writeFileSync(path.join(dir, "log.md"), log, "utf8")
  for (const [relative, content] of Object.entries(pages)) writeWikiFile(dir, relative, content)
  return dir
}

function contextFor(dir: string) {
  return {
    resolver: createSourceResolver({ workspace: dir, canonical: dir }),
    workspace: dir,
  }
}

function memoryStorage(initial: Record<string, unknown> = {}) {
  const values = new Map<string, unknown>(Object.entries(initial))
  const storage = {
    async get(key: string): Promise<unknown> {
      return values.get(key)
    },
    async set(key: string, value: unknown): Promise<void> {
      values.set(key, JSON.parse(JSON.stringify(value)) as unknown)
    },
  }
  return { values, storage }
}

function git(cwd: string, args: string[], env?: Record<string, string>): string {
  const result = spawnSync("git", args, {
    cwd,
    encoding: "utf8",
    ...(env ? { env: { ...process.env, ...env } } : {}),
  })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

function bigBody(): string {
  const sections = Array.from({ length: PAGE_H2_WARN_COUNT + 1 }, (_, index) => {
    return `## Section ${index + 1}\n\n${index === 0 ? "dense ".repeat(2400) : `Short note ${index + 1}.`}`
  })
  return sections.join("\n\n")
}

// AC-A1: path matches outrank lexical matches and expose pathMatched.
test("path-matched hits outrank a stronger lexical match", () => {
  const dir = makeWiki(
    {
      "concepts/budget.md": pageFile("Budget planner", "## Overview\n\nBudget rules live here.", {
        refs: ["workspace:src/budget.ts"],
      }),
      "concepts/truncation.md": pageFile(
        "Per call truncation pass cache invalidation gotchas implemented",
        "## Verification\n\nper call truncation pass cache invalidation implemented gotchas notes.",
        { refs: ["workspace:src/other.ts"] },
      ),
    },
    ["- [[concepts/budget]] - Budget.", "- [[concepts/truncation]] - Truncation."],
  )

  const result = searchWiki(
    getWikiGraph(dir),
    {
      paths: ["src/budget.ts"],
      query: "per call truncation pass cache invalidation implemented gotchas",
    },
    contextFor(dir),
  )
  assert.equal(result.hits[0]?.page, "concepts/budget")
  assert.equal(result.hits[0]?.pathMatched, true)
  const lexical = result.hits.find((hit) => hit.page === "concepts/truncation")
  assert.ok(lexical, "the lexical match should remain in the result")
  assert.equal(lexical.pathMatched, false)
})

// AC-A2: catalog summaries are parsed and indexed by search.
test("catalog summaries are parsed, attached to pages, and searchable", () => {
  const index = [
    "# Wiki index",
    "- [[wiki/concepts/alpha]] - Zebra migration rollout notes.",
    "- [Beta page](concepts/beta.md) — Wrapped summary line",
    "  that continues on the next line.",
  ].join("\n")
  const summaries = parseCatalogSummaries(index)
  assert.equal(summaries.get("concepts/alpha"), "Zebra migration rollout notes.")
  assert.equal(summaries.get("concepts/beta"), "Wrapped summary line that continues on the next line.")

  const dir = makeWiki(
    { "concepts/alpha.md": pageFile("Alpha", "Alpha body only.") },
    ["- [[concepts/alpha]] - Zebra migration rollout notes."],
  )
  const graph = getWikiGraph(dir)
  assert.equal(graph.pages.get("concepts/alpha")?.catalogSummary, "Zebra migration rollout notes.")
  const result = searchWiki(graph, { query: "zebra" }, contextFor(dir))
  assert.equal(result.hits[0]?.page, "concepts/alpha")
})

// AC-A3: snippets are clipped on word boundaries.
test("long snippets do not cut words at window edges", () => {
  const words = Array.from({ length: 70 }, (_, index) => `token${index}`)
  words[34] = "needleterm"
  const flat = words.join(" ")
  const dir = makeWiki(
    { "concepts/needle.md": pageFile("Needle guide", `## Details\n\n${flat}`) },
    ["- [[concepts/needle]] - Needle guide."],
  )
  const hit = searchWiki(getWikiGraph(dir), { query: "needleterm" }, contextFor(dir)).hits[0]
  assert.ok(hit)
  assert.match(hit.snippet, /needleterm/)
  assert.ok(hit.snippet.length <= 300)
  const stripped = hit.snippet.replace(/^\.\.\./, "").replace(/\.\.\.$/, "")
  const start = flat.indexOf(stripped)
  assert.ok(start >= 0, "snippet should be a contiguous slice of the section")
  assert.ok(start === 0 || flat[start - 1] === " ", `snippet starts mid-word: ${hit.snippet}`)
  const end = start + stripped.length
  assert.ok(end === flat.length || flat[end] === " ", `snippet ends mid-word: ${hit.snippet}`)
})

// AC-A4/A5/A6/A7: refs, age, outline, freshness annotation, and content drift.
test("brief shows refs, review age, section outline, staleness, and worktree drift", async () => {
  const workspace = mkdtempSync(path.join(tmpdir(), "wiki-0315-brief-"))
  mkdirSync(path.join(workspace, "src"), { recursive: true })
  writeFileSync(path.join(workspace, "src", "budget.ts"), "export const budget = 1\n")
  writeFileSync(path.join(workspace, "src", "other.ts"), "export const other = 1\n")
  const wiki = path.join(workspace, ".opencode", "wiki")
  const budgetBody = [
    "## Overview",
    "",
    "Budget limits and invariants live here.",
    "",
    "## Gotchas",
    "",
    "Truncation can reset the budget when a request is over the ceiling.",
    "",
    "## Interfaces",
    "",
    "`budget.ts` exports the estimator.",
  ].join("\n")
  writeWikiFile(
    wiki,
    "concepts/budget.md",
    pageFile("Budget planner", budgetBody, {
      refs: ["workspace:src/budget.ts"],
      reviewed: "2020-01-01",
    }),
  )
  writeWikiFile(
    wiki,
    "concepts/other.md",
    pageFile(
      "Per call truncation pass cache invalidation gotchas implemented",
      "## Details\n\nper call truncation pass cache invalidation implemented gotchas notes.",
      { refs: ["workspace:src/other.ts"], reviewed: "2030-01-01" },
    ),
  )
  writeWikiFile(wiki, "index.md", "# Wiki index\n\n- [[concepts/budget]] - Budget.\n- [[concepts/other]] - Other.\n")
  writeWikiFile(wiki, "log.md", "# Wiki log\n")

  // Canonical copy diverges on concepts/other only.
  const canonicalBase = mkdtempSync(path.join(tmpdir(), "wiki-0315-canonical-"))
  const canonicalWiki = path.join(canonicalBase, ".opencode", "wiki")
  writeWikiFile(canonicalWiki, "concepts/budget.md", readFileSync(path.join(wiki, "concepts", "budget.md"), "utf8"))
  writeWikiFile(
    canonicalWiki,
    "concepts/other.md",
    readFileSync(path.join(wiki, "concepts", "other.md"), "utf8").replace("notes.", "canonical notes."),
  )
  writeWikiFile(canonicalWiki, "index.md", "# Wiki index\n\n- [[concepts/budget]] - Budget.\n- [[concepts/other]] - Other.\n")
  writeWikiFile(canonicalWiki, "log.md", "# Wiki log\n")

  const nowMs = Date.UTC(2026, 11, 25)
  const expectedAge = Math.floor((nowMs - Date.UTC(2020, 0, 1)) / 86_400_000)
  const brief = await buildWikiBrief({
    graph: getWikiGraph(wiki),
    displayDir: ".opencode/wiki",
    workspace,
    resolver: createSourceResolver({ workspace, canonical: canonicalBase }),
    canonicalDir: canonicalWiki,
    paths: ["src/budget.ts"],
    query: "per call truncation pass cache invalidation implemented gotchas",
    freshness: "top",
    nowMs,
  })

  assert.equal(brief.hits[0]?.page, "concepts/budget")
  const budgetAt = brief.text.indexOf("[[concepts/budget]]")
  const otherAt = brief.text.indexOf("[[concepts/other]]")
  assert.ok(budgetAt >= 0 && otherAt >= 0 && budgetAt < otherAt, "path hit must be listed first")
  assert.match(brief.text, new RegExp(`reviewed: 2020-01-01 \\(${expectedAge}d ago\\)`))
  assert.match(brief.text, /refs: workspace:src\/budget\.ts/)
  assert.match(brief.text, /sections: Overview, Gotchas, Interfaces/)
  assert.match(brief.text, /\| stale/)
  assert.match(brief.text, /Freshness: concepts\/budget: stale/)
  assert.equal(typeof brief.freshMs, "number")
  assert.match(brief.text, /1 page\(s\) differ from canonical/)
  assert.match(brief.text, /differs from canonical/)
  assert.match(brief.text, /\/wiki sync/)
  rmSync(workspace, { recursive: true, force: true })
  rmSync(canonicalBase, { recursive: true, force: true })
})

// AC-A8: wiki_context records coverage gaps and wiki_status surfaces them.
test("wiki_context records coverage gaps and wiki_status lists the backlog", async (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "wiki-0315-cov-"))
  mkdirSync(path.join(workspace, "src"), { recursive: true })
  writeFileSync(path.join(workspace, "src", "known.ts"), "export const known = 1\n")
  const wiki = path.join(workspace, ".opencode", "wiki")
  writeWikiFile(
    wiki,
    "concepts/known.md",
    pageFile("Known module", "## Overview\n\nKnown module behavior.", {
      refs: ["workspace:src/known.ts"],
    }),
  )
  writeWikiFile(wiki, "index.md", "# Wiki index\n\n- [[concepts/known]] - Known.\n")
  writeWikiFile(wiki, "log.md", "# Wiki log\n")
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const { storage } = memoryStorage()
  const store = createCoverageStore(storage, workspace)
  assert.ok(store)
  const tools = createWikiTools({
    wikiDir: wiki,
    workspace,
    canonical: workspace,
    displayDir: ".opencode/wiki",
    maxPages: 50,
    coverageStore: store,
  })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const context = { sessionID: "ses_1" }

  const brief = (await byName.get("wiki_context")!.execute(
    { paths: ["src/missing.ts", "src/known.ts"], query: "known module" },
    context,
  )) as { content: string; metadata?: Record<string, unknown> }
  assert.equal(brief.metadata?.missingPaths, 1)
  assert.deepEqual((await store.list()).map((entry) => entry.path), ["src/missing.ts"])

  const status = (await byName.get("wiki_status")!.execute({}, context)) as {
    content: string
    metadata?: Record<string, unknown>
  }
  assert.equal(status.metadata?.coverageBacklog, 1)
  assert.match(status.content, /Coverage backlog/)
  assert.match(status.content, /src\/missing\.ts/)
})

// AC-A6 tool default: wiki_context defaults to freshness top; "none" opts out.
test("wiki_context defaults to top freshness and accepts freshness none", async (t) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "wiki-0315-fresh-"))
  mkdirSync(path.join(workspace, "src"), { recursive: true })
  writeFileSync(path.join(workspace, "src", "a.ts"), "export const a = 1\n")
  const wiki = path.join(workspace, ".opencode", "wiki")
  writeWikiFile(
    wiki,
    "concepts/a.md",
    pageFile("Module A", "## Overview\n\nModule A budget behavior.", {
      refs: ["workspace:src/a.ts"],
      reviewed: "2030-01-01",
    }),
  )
  writeWikiFile(wiki, "index.md", "# Wiki index\n\n- [[concepts/a]] - Module A.\n")
  writeWikiFile(wiki, "log.md", "# Wiki log\n")
  t.after(() => rmSync(workspace, { recursive: true, force: true }))

  const tools = createWikiTools({
    wikiDir: wiki,
    workspace,
    canonical: workspace,
    displayDir: ".opencode/wiki",
    maxPages: 50,
  })
  const contextTool = tools.find((tool) => tool.name === "wiki_context")!
  const context = { sessionID: "ses_1" }
  const top = (await contextTool.execute({ query: "module budget" }, context)) as {
    content: string
    metadata?: Record<string, unknown>
  }
  assert.equal(top.metadata?.freshness, "top")
  assert.equal(top.metadata?.budgetTokens, 1500)
  assert.equal(typeof top.metadata?.freshMs, "number")
  assert.match(top.content, /Freshness:/)

  const capped = (await contextTool.execute({ query: "module budget", budgetTokens: 2000 }, context)) as {
    content: string
    metadata?: Record<string, unknown>
  }
  assert.equal(capped.metadata?.budgetTokens, 2000)

  const none = (await contextTool.execute({ query: "module budget", freshness: "none" }, context)) as {
    content: string
    metadata?: Record<string, unknown>
  }
  assert.equal(none.metadata?.freshness, "none")
  assert.equal(none.metadata?.freshMs, undefined)
  assert.doesNotMatch(none.content, /Freshness:/)
  assert.match(none.content, /reviewed: 2030-01-01/)
})

// AC-B1/B2/B3: page health warnings in write, lint, and status.
test("page health flags oversized and heading-heavy pages in write, lint, and status", async (t) => {
  const body = bigBody()
  const health = analyzePageHealth(pageFile("Huge", body))
  assert.ok(health.bytes > PAGE_SIZE_WARN_BYTES)
  assert.equal(health.headings, PAGE_H2_WARN_COUNT + 1)
  assert.equal(health.oversized, true)
  assert.equal(health.headingHeavy, true)

  const dir = makeWiki({}, ["- [[concepts/huge]] - Huge."], "# Wiki log\n",)
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const resolver = createSourceResolver({ workspace: dir, canonical: dir })

  const dry = writeWikiPage({
    wikiDir: dir,
    page: "concepts/dry",
    title: "Dry huge",
    body,
    dryRun: true,
    resolver,
    knownPages: new Set(),
  })
  assert.equal(dry.dryRun, true)
  assert.equal(dry.warningKinds.oversizedPage, 1)
  assert.equal(dry.warningKinds.tooManyHeadings, 1)
  assert.equal(
    Object.values(dry.warningKinds).reduce((sum, count) => sum + count, 0),
    dry.warnings.length,
  )
  assert.ok(dry.warnings.some((warning) => /over 12,000 bytes/.test(warning)))
  assert.ok(dry.warnings.some((warning) => /level-2 headings/.test(warning)))
  assert.equal(existsSync(path.join(dir, "concepts", "dry.md")), false)

  const created = writeWikiPage({
    wikiDir: dir,
    page: "concepts/huge",
    title: "Huge",
    body,
    resolver,
    knownPages: new Set(),
  })
  assert.equal(created.action, "created")
  assert.equal(created.warningKinds.oversizedPage, 1)
  assert.equal(created.warningKinds.tooManyHeadings, 1)

  const duplicate = writeWikiPage({
    wikiDir: dir,
    page: "concepts/huge",
    mode: "append",
    body: "## Section 1\n\n" + "dense ".repeat(2400),
    resolver,
    knownPages: new Set(),
  })
  assert.equal(duplicate.action, "unchanged")
  assert.equal(duplicate.warningKinds.duplicateAppend, 1)
  assert.equal(duplicate.warningKinds.oversizedPage, undefined)
  assert.equal(duplicate.warningKinds.tooManyHeadings, undefined)

  const small = writeWikiPage({
    wikiDir: dir,
    page: "concepts/small",
    title: "Small",
    body: "## Overview\n\nSmall page.",
    resolver,
    knownPages: new Set(),
  })
  assert.equal(small.warnings.length, 0)

  // Lint reports the oversized page and scopes it under focus.
  const lintReport = await lintWiki(dir, dir, { maxPages: 50 })
  assert.ok(lintReport.pageHealth.some((entry) => entry.id === "concepts/huge"))
  const text = formatLintReport(lintReport)
  assert.match(text, /Oversized pages/)
  assert.match(text, /concepts\/huge/)
  const focused = await lintWiki(dir, dir, { maxPages: 50, page: "concepts/small" })
  assert.equal(focused.pageHealth.some((entry) => entry.id === "concepts/huge"), false)
  assert.doesNotMatch(formatLintReport(focused), /Oversized pages/)

  // Status reports the same page health without git.
  const status = inspectWiki(dir)
  assert.ok(status.pageHealth.some((entry) => entry.id === "concepts/huge"))
  assert.match(formatWikiStatus(status, ".opencode/wiki"), /Page health: 1 flagged/)

  // The ingest tool exposes the same warning kinds through metadata.
  const ingest = createWikiTools({
    wikiDir: dir,
    workspace: dir,
    displayDir: ".opencode/wiki",
    maxPages: 50,
    role: "isolated",
    writes: "auto",
  }).find((tool) => tool.name === "wiki_ingest")!
  const result = (await ingest.execute(
    { page: "concepts/empty", title: "Empty", sourceRefs: [], body: "Body." },
    { sessionID: "ses_1" },
  )) as { metadata?: Record<string, unknown> }
  assert.equal(result.metadata?.warnings, 1)
  assert.deepEqual(result.metadata?.warningKinds, { orphan: 1 })

  const bigIngest = (await ingest.execute(
    {
      page: "concepts/huge2",
      title: "Huge 2",
      sourceRefs: [],
      body,
      linkFrom: ["concepts/small"],
    },
    { sessionID: "ses_1" },
  )) as { metadata?: Record<string, unknown> }
  const kinds = bigIngest.metadata?.warningKinds as Record<string, number>
  assert.equal(kinds.oversizedPage, 1)
  assert.equal(kinds.tooManyHeadings, 1)
  assert.equal(
    Object.values(kinds).reduce((sum, count) => sum + count, 0),
    bigIngest.metadata?.warnings,
  )
})

test("coverage store dedupes, bounds, prunes covered paths, and tolerates bad storage", async () => {
  const mem = memoryStorage()
  const store = createCoverageStore(mem.storage, "C:/work/project")
  assert.ok(store)
  await store.record(["src/a.ts", "src/b.ts"], [], 1000)
  await store.record(["src/a.ts"], ["src/b.ts"], 2000)
  const entries = await store.list()
  assert.equal(entries.length, 1)
  assert.deepEqual(entries[0], { path: "src/a.ts", count: 2, firstSeen: 1000, lastSeen: 2000 })

  // Persisted backlog survives a new store instance.
  const again = createCoverageStore(mem.storage, "C:/work/project")
  assert.ok(again)
  assert.deepEqual(await again.list(), entries)

  // Bounded to 200 entries.
  const many = Array.from({ length: 230 }, (_, index) => `src/many-${index}.ts`)
  await again.record(many, [], 3000)
  assert.ok((await again.list()).length <= 200)

  // Malformed storage falls back to an empty backlog.
  const key = [...mem.values.keys()][0]
  assert.ok(key)
  await mem.storage.set(key, { version: 1, entries: "not-an-array" })
  assert.deepEqual(await again.list(), [])

  // Storage failures are swallowed.
  const broken = createCoverageStore(
    {
      async get() {
        throw new Error("read failed")
      },
      async set() {
        throw new Error("write failed")
      },
    },
    "/work/broken",
  )
  assert.ok(broken)
  await broken.record(["src/x.ts"], [], 1)
  assert.deepEqual(await broken.list(), [])

  // Without storage there is no store.
  assert.equal(createCoverageStore(undefined, "/work/none"), undefined)
})

test("hot uncovered files come from git churn and exclude covered, low-signal, and wiki files", async (t) => {
  const repo = mkdtempSync(path.join(tmpdir(), "wiki-0315-hot-"))
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  mkdirSync(path.join(repo, "src"), { recursive: true })
  const wiki = path.join(repo, ".opencode", "wiki")
  writeWikiFile(
    wiki,
    "concepts/covered.md",
    pageFile("Covered module", "## Overview\n\nCovered module.", {
      refs: ["workspace:src/covered.ts"],
      reviewed: "2020-01-01",
    }),
  )
  writeWikiFile(wiki, "index.md", "# Wiki index\n\n- [[concepts/covered]] - Covered.\n")
  writeWikiFile(wiki, "log.md", "# Wiki log\n")
  writeFileSync(path.join(repo, "src", "hot.ts"), "export const hot = 1\n")
  writeFileSync(path.join(repo, "src", "covered.ts"), "export const covered = 1\n")
  writeFileSync(path.join(repo, "README.md"), "# readme\n")

  git(repo, ["init", "-q"])
  git(repo, ["config", "user.email", "test@example.com"])
  git(repo, ["config", "user.name", "Test"])
  git(repo, ["add", "."])
  git(repo, ["commit", "-q", "-m", "initial"])
  writeFileSync(path.join(repo, "src", "hot.ts"), "export const hot = 2\n")
  git(repo, ["add", "src/hot.ts"])
  git(repo, ["commit", "-q", "-m", "hot 2"])
  writeFileSync(path.join(repo, "src", "hot.ts"), "export const hot = 3\n")
  git(repo, ["add", "src/hot.ts"])
  git(repo, ["commit", "-q", "-m", "hot 3"])

  clearGitCache()
  const graph = getWikiGraph(wiki)
  const resolver = createSourceResolver({ workspace: repo, canonical: repo })
  const hot = await computeHotUncovered({ graph, workspace: repo, resolver, days: 14, maxCommits: 500 })
  assert.equal(hot.ok, true)
  assert.equal(hot.files[0]?.path, "src/hot.ts")
  assert.equal(hot.files[0]?.commits, 3)
  assert.equal(hot.files.some((entry) => entry.path === "src/covered.ts"), false)
  assert.equal(hot.files.some((entry) => entry.path === "README.md"), false)
  assert.equal(hot.files.some((entry) => entry.path.includes(".opencode/wiki")), false)

  // Commit counts are available from the shared git walk and survive the durable cache.
  const { storage } = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)
  const sinceIso = new Date(Date.now() - 14 * 86_400_000).toISOString().slice(0, 10)
  const first = await getFileTouchTimestamps(repo, sinceIso, 500, { cache })
  assert.equal(first.ok, true)
  assert.equal(first.commitCounts.get("src/hot.ts"), 3)
  clearGitCache()
  const second = await getFileTouchTimestamps(repo, sinceIso, 500, { cache })
  assert.equal(second.cached, true)
  assert.equal(second.commitCounts.get("src/hot.ts"), 3)

  // Lint includes hot uncovered files for full lints, scoped lints skip them.
  const report = await lintWiki(wiki, repo, { canonical: repo, maxPages: 50, hotDays: 14 })
  assert.equal(report.hotUncovered?.files[0]?.path, "src/hot.ts")
  const lintText = formatLintReport(report)
  assert.match(lintText, /Hot uncovered files/)
  assert.match(lintText, /src\/hot\.ts/)
  const focused = await lintWiki(wiki, repo, { canonical: repo, maxPages: 50, hotDays: 14, page: "concepts/covered" })
  assert.equal(focused.hotUncovered, undefined)
  assert.doesNotMatch(formatLintReport(focused), /Hot uncovered files/)

  // A non-git workspace simply has no hot coverage section.
  const plain = makeWiki(
    { "concepts/a.md": pageFile("A", "Body.") },
    ["- [[concepts/a]] - A."],
  )
  const plainReport = await lintWiki(plain, plain, { maxPages: 20 })
  assert.equal(plainReport.hotUncovered, undefined)
  rmSync(plain, { recursive: true, force: true })

  // The lint tool surfaces the count in metadata and accepts hotDays.
  createWikiTools({
    wikiDir: wiki,
    workspace: repo,
    canonical: repo,
    displayDir: ".opencode/wiki",
    maxPages: 50,
  })
  clearGitCache()
  const tools = createWikiTools({
    wikiDir: wiki,
    workspace: repo,
    canonical: repo,
    displayDir: ".opencode/wiki",
    maxPages: 50,
  })
  const lintTool = tools.find((tool) => tool.name === "wiki_lint")!
  const lintResult = (await lintTool.execute({ hotDays: 14 }, { sessionID: "ses_1" })) as {
    content: string
    metadata?: Record<string, unknown>
  }
  assert.match(lintResult.content, /Hot uncovered files/)
  assert.equal(lintResult.metadata?.hotUncovered, 1)
  assert.equal(typeof lintResult.metadata?.pageHealth, "number")
})

test("hot uncovered commits stay inside the requested window even after a wider walk is cached", async (t) => {
  const repo = mkdtempSync(path.join(tmpdir(), "wiki-0315-hotwin-"))
  t.after(() => {
    clearGitCache()
    rmSync(repo, { recursive: true, force: true })
  })
  const wiki = path.join(repo, ".opencode", "wiki")
  writeWikiFile(
    wiki,
    "concepts/a.md",
    pageFile("A", "## Overview\n\nBody.", { refs: ["workspace:src/covered.ts"] }),
  )
  writeWikiFile(wiki, "index.md", "# Wiki index\n\n- [[concepts/a]] - A.\n")
  writeWikiFile(wiki, "log.md", "# Wiki log\n")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  writeFileSync(path.join(repo, "src", "old.ts"), "export const old = 1\n")
  writeFileSync(path.join(repo, "src", "recent.ts"), "export const recent = 1\n")
  writeFileSync(path.join(repo, "src", "covered.ts"), "export const covered = 1\n")
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.email", "test@example.com"])
  git(repo, ["config", "user.name", "Test"])
  git(repo, ["add", "src/old.ts", "src/recent.ts", "src/covered.ts"])
  const oldDate = new Date(Date.now() - 60 * 86_400_000).toISOString()
  git(repo, ["commit", "-q", "-m", "old files"], {
    GIT_AUTHOR_DATE: oldDate,
    GIT_COMMITTER_DATE: oldDate,
  })
  writeFileSync(path.join(repo, "src", "recent.ts"), "export const recent = 2\n")
  git(repo, ["add", "src/recent.ts"])
  git(repo, ["commit", "-q", "-m", "recent change"])

  clearGitCache()
  const wideSince = new Date(Date.now() - 90 * 86_400_000).toISOString().slice(0, 10)
  const wide = await getFileTouchTimestamps(repo, wideSince, 500)
  assert.equal(wide.ok, true)
  assert.ok((wide.commitCounts.get("src/old.ts") ?? 0) > 0)

  const graph = getWikiGraph(wiki)
  const resolver = createSourceResolver({ workspace: repo, canonical: repo })
  const hot = await computeHotUncovered({ graph, workspace: repo, resolver, days: 14, maxCommits: 500 })
  assert.equal(hot.ok, true)
  assert.equal(hot.files.some((entry) => entry.path === "src/old.ts"), false)
  assert.equal(hot.files.some((entry) => entry.path === "src/recent.ts"), true)
  const repeat = await computeHotUncovered({ graph, workspace: repo, resolver, days: 14, maxCommits: 500 })
  assert.deepEqual(repeat.files, hot.files)
})

test("minimal protocol adds capture guidance, examples, and exclusions within its length budget", () => {
  const text = buildWikiSystemPrompt({
    displayDir: ".opencode/wiki",
    tools: true,
    role: "isolated",
    roots: [],
    protocol: "minimal",
  })
  assert.ok(text.length <= 1200, `minimal prompt was ${text.length} chars`)
  assert.match(text, /wiki_context/)
  assert.match(text, /wiki_ingest/)
  assert.match(text, /decisions/i)
  assert.match(text, /gotchas|invariants/i)
  assert.match(text, /runbooks/i)
  assert.match(text, /changelogs/i)
  assert.match(text, /release timelines/i)
  assert.match(text, /12 KB|focused/i)

  assert.match(buildWikiHelp("ingest", { displayDir: ".opencode/wiki", tools: true, role: "isolated", protocol: "minimal" }), /decisions|changelogs/i)
  assert.match(buildWikiHelp("health", { displayDir: ".opencode/wiki", tools: true, role: "isolated", protocol: "minimal" }), /hot uncovered|page health|freshness/i)
  assert.match(buildWikiHelp("worktree", { displayDir: ".opencode/wiki", tools: true, role: "isolated", protocol: "minimal" }), /\/wiki sync/)
})

test("the digest summarizes categories, recent log headings, and hub pages", (t) => {
  const dir = makeWiki(
    {
      "concepts/a.md": pageFile("Alpha", "## Overview\n\nAlpha page.", { tags: ["core"] }),
      "entities/b.md": pageFile("Beta", "## Overview\n\nBeta page. [[concepts/a]]"),
    },
    ["- [[concepts/a]] - Alpha.", "- [[entities/b]] - Beta."],
    [
      "# Wiki log",
      "",
      "## [2026-12-20] seed | first entry",
      "## [2026-12-21] update | second entry",
      "## [2026-12-22] fix | third entry",
      "## [2026-12-25] feat | latest entry that is intentionally very long to exercise clipping in the digest output",
    ].join("\n"),
  )
  t.after(() => rmSync(dir, { recursive: true, force: true }))
  const graph = getWikiGraph(dir)
  const digest = buildWikiDigest({ graph })
  assert.match(digest, /^## Wiki digest/)
  assert.match(digest, /2 content pages/)
  assert.match(digest, /concepts 1/)
  assert.match(digest, /Recent log:/)
  assert.match(digest, /second entry/)
  assert.match(digest, /third entry/)
  assert.match(digest, /latest entry/)
  assert.match(digest, /Hubs: concepts\/a, entities\/b/)

  const empty = buildWikiDigest({ graph: getWikiGraph(path.join(dir, "missing")) })
  assert.equal(empty, "")
})

test("sync command parses and gives role-appropriate worktree and canonical guidance", () => {
  assert.equal(parseWikiAction("/wiki sync"), "sync")
  assert.equal(parseWikiAction("sync"), "sync")
  const base = { displayDir: ".opencode/wiki", tools: true }
  const isolated = buildWikiCommandInstructions({
    action: "sync",
    ...base,
    role: "isolated",
    syncText: "1 diverged, 1 local-only, 0 canonical-only",
  })
  assert.match(isolated, /1 diverged, 1 local-only/)
  assert.match(isolated, /git add \.opencode\/wiki/)
  assert.match(isolated, /cherry-pick/)
  assert.match(isolated, /wiki_lint/)

  const canonical = buildWikiCommandInstructions({
    action: "sync",
    ...base,
    role: "shared",
    syncText: "The current checkout is canonical.",
  })
  assert.match(canonical, /canonical/i)
  assert.match(canonical, /cherry-pick|worktree/)
  assert.match(canonical, /wiki_lint/)

  const reader = buildWikiCommandInstructions({
    action: "sync",
    ...base,
    role: "reader",
    syncText: "2 diverged",
  })
  assert.match(reader, /2 diverged/)
  assert.match(reader, /Do not edit|report/i)
  assert.doesNotMatch(reader, /git add \.opencode\/wiki/)

  const external = buildWikiCommandInstructions({
    action: "sync",
    ...base,
    role: "external",
    syncText: "external",
  })
  assert.match(external, /external/)
  assert.doesNotMatch(external, /git add \.opencode\/wiki/)
})

test("options add injectDigest (on) and captureNudge (off)", () => {
  const defaults = parseOptions(undefined)
  assert.equal(defaults.injectDigest, true)
  assert.equal(defaults.captureNudge, false)
  const parsed = parseOptions({ injectDigest: false, captureNudge: true })
  assert.equal(parsed.injectDigest, false)
  assert.equal(parsed.captureNudge, true)
})
