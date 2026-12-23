import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import type { Logger } from "../src/types.js"
import { createWikiTools } from "../src/wiki-tools.js"
import { buildWikiGraph, findPage, graphNeighbors } from "../src/wiki/graph.js"
import { formatLintReport, lintWiki } from "../src/wiki/lint.js"
import {
  normalizePageId,
  pageBasename,
  parseFrontmatter,
  parseWikiLinks,
  parseWikiPage,
} from "../src/wiki/page-parse.js"
import { buildWikiCommandInstructions, buildWikiSystemPrompt, parseWikiAction, parseWikiPageArgument, parseWikiQueryArgument } from "../src/wiki/prompt.js"
import {
  displayWikiDirectory,
  formatWikiStatus,
  inspectWiki,
  isUnsafeWikiDirectory,
  isWikiOutsideWorkspace,
  resolveWikiDirectory,
} from "../src/wiki/status.js"

function fixture(files: Record<string, string>): string {
  const root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-"))
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(root, rel)
    mkdirSync(path.dirname(abs), { recursive: true })
    writeFileSync(abs, content, "utf-8")
  }
  return root
}

function page(title: string, refs: string[], reviewed: string, links: string[]): string {
  return [
    "---",
    `title: ${title}`,
    "tags: [t]",
    `sourceRefs: [${refs.join(", ")}]`,
    `lastReviewed: ${reviewed}`,
    "---",
    "",
    ...links.map((link) => `- ${link}`),
  ].join("\n")
}

test("page parsing normalizes ids, frontmatter, and wikilinks", () => {
  for (const raw of [
    "entities/config-system",
    "entities/config-system.md",
    "wiki/entities/config-system",
    ".opencode/wiki/entities/config-system.md",
    ".\\wiki\\entities\\config-system.md",
  ]) {
    assert.equal(normalizePageId(raw), "entities/config-system", raw)
  }
  assert.equal(normalizePageId("   "), "")
  assert.equal(pageBasename("entities/config-system"), "config-system")

  const fm = parseFrontmatter(
    [
      "---",
      'title: "Quoted, title"',
      "tags:",
      "  - one",
      "  - two",
      "sourceRefs: [src/a.ts, src/b.ts]",
      "lastReviewed: 2026-11-01",
      "---",
      "# Body",
    ].join("\r\n"),
  )
  assert.equal(fm.present, true)
  assert.equal(fm.title, "Quoted, title")
  assert.deepEqual(fm.tags, ["one", "two"])
  assert.deepEqual(fm.sourceRefs, ["src/a.ts", "src/b.ts"])
  assert.equal(fm.lastReviewedRaw, "2026-11-01")
  assert.ok(fm.lastReviewedMs)

  const placeholder = parseFrontmatter(["---", "lastReviewed: <date>", "---"].join("\n"))
  assert.equal(placeholder.lastReviewedMs, undefined)
  assert.match(placeholder.issues[0]?.message ?? "", /placeholder/)

  const links = parseWikiLinks("see [[wiki/plugin#usage|the plugin]] and `[[ignored]]` and [[a]]")
  assert.equal(links.length, 2)
  assert.equal(links[0]?.target, "wiki/plugin")
  assert.equal(links[0]?.anchor, "usage")
  assert.equal(links[0]?.alias, "the plugin")
  assert.equal(parseWikiPage("# Heading\n\nbody [[a]]").headingTitle, "Heading")

  const invalid = parseFrontmatter(
    ["---", "title: X", "tags: [t]", "sourceRefs: []", "lastReviewed: 2026-02-30", "---"].join("\n"),
  )
  assert.equal(invalid.lastReviewedMs, undefined)
  assert.match(invalid.issues[0]?.message ?? "", /not a real date/)

  const incomplete = parseFrontmatter(["---", "title: X", "---"].join("\n"))
  assert.deepEqual(
    incomplete.issues.map((issue) => issue.key),
    ["tags", "sourceRefs", "lastReviewed"],
  )
})

test("page parsing ignores frontmatter links and accepts anchored index links", () => {
  const parsed = parseWikiPage(
    [
      "---",
      "title: '[[entities/not-a-link]]'",
      'sourceRefs: ["[[concepts/also-not-a-link]]"]',
      "tags: [t]",
      "lastReviewed: 2026-11-01",
      "---",
      "",
      "# Title",
      "",
      "Body [[entities/real]] and [A](entities/a.md#usage).",
    ].join("\n"),
  )
  assert.deepEqual(parsed.links.map((link) => link.target), ["entities/real"])
  assert.deepEqual(parsed.mdPageLinks, ["entities/a.md"])
})

test("graph resolves links, orphans, dangling targets, and index coverage", (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-11-01", [
      "[[entities/a]]",
      "[[entities/b]]",
      "[[concepts/c]]",
      "[[missing-page]]",
    ]),
    "log.md": page("Log", [], "2026-11-01", ["[[concepts/c]]", "[[history-only]]"]),
    "entities/a.md": page("A", ["README.md"], "2026-11-01", [
      "[[entities/b]]",
      "[[concepts/c#section|with anchor]]",
    ]),
    "entities/b.md": page("B", [], "2026-11-01", []),
    "concepts/c.md": page("C", [], "2026-11-01", []),
    "concepts/NoFrontmatter.md": "# No Frontmatter\n\nplain page",
    "node_modules/pkg/README.md": "# Dependency noise\n",
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const graph = buildWikiGraph(root, { maxPages: 100 })
  assert.equal(graph.pageCount, 6)
  assert.deepEqual(graph.pages.get("entities/a")?.outbound, ["entities/b", "concepts/c"])
  assert.deepEqual(graph.pages.get("entities/b")?.inbound, ["entities/a"])
  assert.ok(graph.orphans.includes("concepts/nofrontmatter"))
  assert.ok(!graph.orphans.includes("index"))
  assert.equal(graph.dangling.length, 1)
  assert.equal(graph.dangling[0]?.raw, "missing-page")
  // log.md is append-only history; its unresolved links are not findings.
  assert.ok(!graph.dangling.some((entry) => entry.fromId === "log"))
  assert.equal(graph.indexEntriesMissingFile.length, 1)
  assert.deepEqual(graph.uncataloged, ["concepts/nofrontmatter"])
  assert.deepEqual(graph.pagesMissingFrontmatter, ["concepts/nofrontmatter"])

  assert.ok(findPage(graph, "a"))
  assert.equal(findPage(graph, "zzz"), undefined)
  assert.ok(graphNeighbors(graph, "entities/b", 1).includes("entities/a"))
  assert.ok(graphNeighbors(graph, "entities/b", 2).includes("concepts/c"))

  const truncated = buildWikiGraph(root, { maxPages: 2 })
  assert.equal(truncated.truncated, true)
  assert.equal(truncated.pageCount, 2)

  // Exactly at the cap is not truncation: nothing was omitted.
  const exact = buildWikiGraph(root, { maxPages: 6 })
  assert.equal(exact.truncated, false)
  assert.equal(exact.pageCount, 6)
})

test("graph catalogs standard markdown links in index.md", (t) => {
  const root = fixture({
    "index.md": "# Index\n\n- [A](entities/a.md#usage)\n- [gone](entities/gone.md)\n",
    "entities/a.md": "# A\n\nplain",
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const graph = buildWikiGraph(root, { maxPages: 50 })
  assert.ok(graph.pages.get("entities/a")?.cataloged)
  assert.equal(graph.uncataloged.length, 0)
  assert.equal(graph.indexEntriesMissingFile.length, 1)
})

test("graph reports duplicate index catalog entries", (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-11-01", [
      "[[entities/a]]",
      "[[entities/a]] - stale twin",
      "[B](entities/b.md)",
      "[B again](entities/b.md)",
      "[[entities/c]]",
    ]),
    "entities/a.md": page("A", [], "2026-11-01", []),
    "entities/b.md": page("B", [], "2026-11-01", []),
    "entities/c.md": page("C", [], "2026-11-01", []),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const graph = buildWikiGraph(root, { maxPages: 50 })
  assert.deepEqual(graph.duplicateCatalogEntries, ["entities/a", "entities/b"])
  assert.equal(graph.uncataloged.length, 0)
})

test("lint reports duplicate index catalog entries as a finding", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-11-01", ["[[entities/a]]", "[[entities/a]] - twin"]),
    "entities/a.md": page("A", [], "2026-11-01", []),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const report = await lintWiki(root, root, { maxPages: 50 })
  assert.deepEqual(report.duplicateCatalogEntries, ["entities/a"])
  assert.ok(report.findingCount >= 1)
  assert.match(formatLintReport(report), /Duplicate index entries.*: 1/)
  assert.match(formatLintReport(report), /`entities\/a`/)
})

test("status reports layout, latest log entry, and missing wikis", (t) => {
  const root = fixture({
    "wiki/index.md": page("Index", [], "2026-11-01", ["[[entities/a]]"]),
    "wiki/log.md": [
      "## [2026-11-19] seed | initial",
      "## [2026-11-20] lint | clean",
      "Some notes.",
      "```md",
      "## [2026-11-21] fenced | example only",
      "```",
    ].join("\n"),
    "wiki/entities/a.md": page("A", [], "2026-11-01", []),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const wikiDir = path.join(root, "wiki")
  const status = inspectWiki(wikiDir)
  assert.equal(status.exists, true)
  assert.equal(status.pageCount, 3)
  assert.equal(status.contentPages, 1)
  assert.deepEqual(status.contentPageIds, ["entities/a"])
  assert.equal(status.hasIndex, true)
  assert.equal(status.hasLog, true)
  assert.equal(status.latestLogEntry, "## [2026-11-20] lint | clean")
  assert.equal(status.directories[0]?.directory, "(root)")

  const text = formatWikiStatus(status, ".opencode/wiki")
  assert.match(text, /Pages: 3 \(1 content\)/)
  assert.match(text, /Latest log: `## \[2026-11-20\] lint \| clean`/)

  const missing = inspectWiki(path.join(root, "nope"))
  assert.equal(missing.exists, false)
  assert.match(formatWikiStatus(missing, ".opencode/wiki"), /No wiki at/)
})

test("wiki paths resolve, display, and reject workspace-wide scans", () => {
  assert.equal(
    resolveWikiDirectory(".opencode/wiki", "/project"),
    path.resolve("/project", ".opencode/wiki"),
  )
  assert.equal(
    resolveWikiDirectory("docs/wiki", "/project"),
    path.resolve("/project", "docs/wiki"),
  )
  assert.equal(resolveWikiDirectory("/tmp/wiki", "/project"), path.resolve("/tmp/wiki"))
  assert.equal(displayWikiDirectory("/project/.opencode/wiki", "/project"), ".opencode/wiki")
  assert.equal(displayWikiDirectory("/tmp/wiki", "/project"), "/tmp/wiki")
  assert.equal(isUnsafeWikiDirectory("/project", "/project"), true)
  assert.equal(isUnsafeWikiDirectory("/", "/project"), true)
  assert.equal(isUnsafeWikiDirectory("/project/wiki", "/project"), false)
  assert.equal(isUnsafeWikiDirectory("/elsewhere/wiki", "/project"), false)
  assert.equal(isWikiOutsideWorkspace("/project/wiki", "/project"), false)
  assert.equal(isWikiOutsideWorkspace("/project", "/project"), false)
  assert.equal(isWikiOutsideWorkspace("/elsewhere/wiki", "/project"), true)
})

test("wiki safety follows symlinks instead of trusting the lexical path", (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-link-"))
  const project = path.join(root, "project")
  mkdirSync(project)
  t.after(() => rmSync(root, { recursive: true, force: true }))

  try {
    symlinkSync(root, path.join(project, "wiki"), "dir")
  } catch {
    t.skip("symlinks unavailable")
    return
  }

  assert.equal(isUnsafeWikiDirectory(path.join(project, "wiki"), project), true)
  assert.equal(isUnsafeWikiDirectory(path.join(project, "missing", "wiki"), project), false)
})

test("prompt and command text use the configured directory and role", () => {
  assert.equal(parseWikiAction("/wiki lint"), "lint")
  assert.equal(parseWikiAction("seed"), "seed")
  assert.equal(parseWikiAction("other"), "status")
  assert.equal(parseWikiAction("/wiki find checkout"), "find")
  assert.equal(parseWikiAction("/wiki context checkout"), "context")
  assert.equal(parseWikiAction("/wiki help ingest"), "help")
  assert.equal(parseWikiQueryArgument("/wiki find checkout flow"), "checkout flow")
  assert.equal(parseWikiQueryArgument("/wiki help"), undefined)

  const writerPrompt = buildWikiSystemPrompt({
    displayDir: "docs/wiki",
    tools: true,
    role: "writer",
    roots: ["workspace", "canonical", "lib"],
  })
  assert.match(writerPrompt, /docs\/wiki/)
  assert.match(writerPrompt, /This session is the \*\*writer\*\*/)
  assert.match(writerPrompt, /wiki_graph/)
  assert.match(writerPrompt, /root:path/)
  assert.match(writerPrompt, /Reserved roots: `workspace`, `canonical`; configured roots: `lib`/)

  const readerPrompt = buildWikiSystemPrompt({
    displayDir: "docs/wiki",
    tools: false,
    role: "reader",
  })
  assert.match(readerPrompt, /This session is \*\*read-only\*\*/)
  assert.match(readerPrompt, /The writer owns this layer/)
  assert.doesNotMatch(readerPrompt, /You own this layer/)

  const isolatedPrompt = buildWikiSystemPrompt({
    displayDir: "docs/wiki",
    tools: true,
    role: "isolated",
  })
  assert.match(isolatedPrompt, /isolated Git worktree/)
  assert.match(isolatedPrompt, /no `writer` tool/)

  const externalPrompt = buildWikiSystemPrompt({
    displayDir: "C:/shared/wiki",
    tools: true,
    role: "external",
  })
  assert.match(externalPrompt, /shared external wiki/)
  assert.match(externalPrompt, /not isolated/)
  assert.match(externalPrompt, /no one-writer lock/)
  assert.match(externalPrompt, /shared across checkouts/)
  assert.match(externalPrompt, /not versioned with the repository/)
  assert.doesNotMatch(externalPrompt, /isolated Git worktree/)
  assert.doesNotMatch(externalPrompt, /You own this layer/)
  assert.doesNotMatch(externalPrompt, /git-trackable/)

  const seed = buildWikiCommandInstructions({
    action: "seed",
    displayDir: "docs/wiki",
    tools: true,
    role: "reader",
  })
  assert.match(seed, /cannot edit it/)
  assert.match(seed, /call the `writer` tool/)
  assert.doesNotMatch(seed, /Create or update `index.md`/)

  const isolatedSeed = buildWikiCommandInstructions({
    action: "seed",
    displayDir: "docs/wiki",
    tools: true,
    role: "isolated",
  })
  assert.match(isolatedSeed, /Seed the project wiki at `docs\/wiki`/)
  assert.match(isolatedSeed, /commit changes in the worktree/)

  const externalSeed = buildWikiCommandInstructions({
    action: "seed",
    displayDir: "C:/shared/wiki",
    tools: true,
    role: "external",
  })
  assert.match(externalSeed, /external directory shared by every session and worktree/)
  assert.match(externalSeed, /do not commit the external wiki/)
  assert.doesNotMatch(externalSeed, /commit changes in the worktree/)

  const lint = buildWikiCommandInstructions({
    action: "lint",
    displayDir: "docs/wiki",
    tools: true,
    role: "writer",
  })
  assert.match(lint, /Run `wiki_lint` first/)
  assert.match(lint, /Append a short summary/)

  assert.equal(parseWikiPageArgument("/wiki review entities/system"), "entities/system")
  const review = buildWikiCommandInstructions({
    action: "review",
    page: "entities/system",
    displayDir: "docs/wiki",
    tools: true,
    role: "isolated",
  })
  assert.match(review, /Review the wiki page `entities\/system`/)
  assert.match(review, /lastReviewed/)
  assert.match(review, /commit changes in the worktree/)

  const missingReview = buildWikiCommandInstructions({
    action: "review",
    displayDir: "docs/wiki",
    tools: true,
    role: "isolated",
  })
  assert.match(missingReview, /page argument is missing/)

  const readerLint = buildWikiCommandInstructions({
    action: "lint",
    displayDir: "docs/wiki",
    tools: true,
    role: "reader",
  })
  assert.match(readerLint, /Do not edit the wiki/)
  assert.doesNotMatch(readerLint, /Append a short summary/)
})

test("wiki_lint reports aging pages in both markdown and JSON", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2020-01-01", ["[[entities/old]]"]),
    "log.md": "## [2020-01-01] seed | initial\n",
    "entities/old.md": page("Old", [], "2020-01-01", []),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const lint = createWikiTools({
    wikiDir: root,
    workspace: root,
    displayDir: "wiki",
    maxPages: 50,
  }).find((tool) => tool.name === "wiki_lint")
  assert.ok(lint)

  const markdown = await lint.execute({ staleDays: 1 }, { sessionID: "ses_1" })
  assert.match((markdown as { content: string }).content, /Aging.*: 1/)

  const json = await lint.execute({ staleDays: 1, format: "json" }, { sessionID: "ses_1" })
  const parsed = JSON.parse((json as { content: string }).content) as {
    aging?: { staleDays: number; pages: { id: string }[] }
  }
  assert.equal(parsed.aging?.staleDays, 1)
  assert.deepEqual(parsed.aging?.pages.map((entry) => entry.id), ["entities/old"])
})

test("wiki tools expose status, graph, and lint over a configured directory", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-11-01", ["[[entities/a]]"]),
    "log.md": "## [2026-11-20] seed | initial\n",
    "entities/a.md": page("A", [], "2026-11-01", []),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const tools = createWikiTools({
    wikiDir: root,
    workspace: root,
    displayDir: ".opencode/wiki",
    maxPages: 50,
  })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const context = { sessionID: "ses_1" }

  async function content(name: string, input: unknown): Promise<string> {
    const result = await byName.get(name)!.execute(input, context)
    return (result as { content: string }).content
  }

  assert.match(await content("wiki_status", {}), /Pages: 3/)
  assert.match(await content("wiki_graph", { mode: "overview" }), /Wiki overview/)
  assert.match(
    await content("wiki_graph", { mode: "backlinks", page: "entities/a" }),
    /Backlinks \(0\)/,
  )
  assert.match(await content("wiki_lint", {}), /Wiki lint/)

  const report = await lintWiki(root, root, { maxPages: 50 })
  assert.equal(report.exists, true)
  assert.match(formatLintReport(report), /Deterministic findings/)
})

test("wiki_lint page and dir filters narrow ref checks", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-11-01", ["[[entities/a]]", "[[entities/b]]"]),
    "log.md": "## [2026-11-20] seed | initial\n",
    "entities/a.md": page("A", [], "2026-11-01", []),
    "entities/b.md": page("B", [], "2026-11-01", []),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const pageReport = await lintWiki(root, root, { maxPages: 50, page: "a" })
  assert.equal(pageReport.focus?.matched, 1)
  assert.deepEqual(pageReport.staleness.pages.map((entry) => entry.id), ["entities/a"])
  assert.equal(pageReport.contentPages, 2)

  const dirReport = await lintWiki(root, root, { maxPages: 50, dir: "entities" })
  assert.equal(dirReport.focus?.matched, 2)
  assert.deepEqual(
    dirReport.staleness.pages.map((entry) => entry.id),
    ["entities/a", "entities/b"],
  )

  const missing = await lintWiki(root, root, { maxPages: 50, page: "nope" })
  assert.equal(missing.focus?.matched, 0)
  assert.equal(missing.staleness.pages.length, 0)
  assert.ok(missing.staleness.notes.some((note) => /no content pages matched/.test(note)))
})

test("wiki_status reports frontmatter aging and the canonical page count", async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-status-"))
  const canonical = path.join(base, "canonical")
  const worktree = path.join(base, "worktree")
  const canonicalWiki = path.join(canonical, ".opencode", "wiki")
  const worktreeWiki = path.join(worktree, ".opencode", "wiki")
  mkdirSync(canonicalWiki, { recursive: true })
  mkdirSync(worktreeWiki, { recursive: true })
  writeFileSync(
    path.join(canonicalWiki, "index.md"),
    page("Index", [], "2020-01-01", ["[[a]]", "[[b]]"]),
  )
  writeFileSync(path.join(canonicalWiki, "a.md"), page("A", [], "2020-01-01", []))
  writeFileSync(path.join(canonicalWiki, "b.md"), page("B", [], "2020-01-01", []))
  writeFileSync(path.join(worktreeWiki, "index.md"), page("Index", [], "2020-01-01", ["[[a]]"]))
  writeFileSync(path.join(worktreeWiki, "a.md"), page("A", [], "2020-01-01", []))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const tools = createWikiTools({
    wikiDir: worktreeWiki,
    workspace: worktree,
    canonicalWikiDir: canonicalWiki,
    canonicalDisplayDir: ".opencode/wiki",
    displayDir: ".opencode/wiki",
    maxPages: 50,
  })
  const status = tools.find((tool) => tool.name === "wiki_status")!
  const result = (await status.execute({ staleDays: 1 }, { sessionID: "ses_1" })) as {
    content: string
  }

  assert.match(result.content, /Unreviewed > 1 days: 1 page\(s\)/)
  assert.match(result.content, /Canonical wiki: `\.opencode\/wiki` has 3 pages/)
  assert.match(result.content, /Canonical-only pages: `b`/)
})

test("wiki_status reports page-set drift and points to canonical when the local wiki is missing", async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-drift-"))
  const canonical = path.join(base, "canonical")
  const worktree = path.join(base, "worktree")
  const missing = path.join(base, "missing")
  const canonicalWiki = path.join(canonical, ".opencode", "wiki")
  const worktreeWiki = path.join(worktree, ".opencode", "wiki")
  mkdirSync(canonicalWiki, { recursive: true })
  mkdirSync(worktreeWiki, { recursive: true })

  writeFileSync(
    path.join(canonicalWiki, "index.md"),
    page("Index", [], "2026-01-01", ["[[a]]", "[[b]]"]),
  )
  writeFileSync(path.join(canonicalWiki, "a.md"), page("A", [], "2026-01-01", []))
  writeFileSync(path.join(canonicalWiki, "b.md"), page("B", [], "2026-01-01", []))
  writeFileSync(
    path.join(worktreeWiki, "index.md"),
    page("Index", [], "2026-01-01", ["[[a]]", "[[c]]"]),
  )
  writeFileSync(path.join(worktreeWiki, "a.md"), page("A", [], "2026-01-01", []))
  writeFileSync(path.join(worktreeWiki, "c.md"), page("C", [], "2026-01-01", []))
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const tools = createWikiTools({
    wikiDir: worktreeWiki,
    workspace: worktree,
    canonicalWikiDir: canonicalWiki,
    canonicalDisplayDir: ".opencode/wiki",
    displayDir: ".opencode/wiki",
    maxPages: 50,
  })
  const status = tools.find((tool) => tool.name === "wiki_status")!
  const result = (await status.execute({}, { sessionID: "ses_1" })) as { content: string }
  assert.match(result.content, /Canonical-only pages: `b`/)
  assert.match(result.content, /Local-only pages: `c`/)

  const missingWiki = path.join(missing, ".opencode", "wiki")
  const missingTools = createWikiTools({
    wikiDir: missingWiki,
    workspace: missing,
    canonicalWikiDir: canonicalWiki,
    canonicalDisplayDir: ".opencode/wiki",
    displayDir: ".opencode/wiki",
    maxPages: 50,
  })
  const missingStatus = missingTools.find((tool) => tool.name === "wiki_status")!
  const missingResult = (await missingStatus.execute({}, { sessionID: "ses_1" })) as {
    content: string
  }
  assert.match(missingResult.content, /No wiki at/)
  assert.match(
    missingResult.content,
    /Canonical wiki: `\.opencode\/wiki` has 3 pages \(2 content\)/,
  )
  assert.match(missingResult.content, /no local copy/)
})

test("wiki tools emit debug summaries and graph cache traces", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-11-01", ["[[entities/a]]"]),
    "log.md": "## [2026-11-20] seed | initial\n",
    "entities/a.md": page("A", [], "2026-11-01", []),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const events: { message: string; details?: Record<string, unknown> }[] = []
  const logger: Logger = {
    debug(message, details) {
      events.push({ message, ...(details ? { details } : {}) })
    },
    info() {},
    warn() {},
    error() {},
  }
  const tools = createWikiTools({
    wikiDir: root,
    workspace: root,
    displayDir: ".opencode/wiki",
    maxPages: 50,
    logger,
    logFindingIds: true,
  })
  const byName = new Map(tools.map((tool) => [tool.name, tool]))
  const context = { sessionID: "ses_1" }

  await byName.get("wiki_graph")!.execute({ mode: "overview" }, context)
  await byName.get("wiki_graph")!.execute({ mode: "overview" }, context)
  await byName.get("wiki_status")!.execute({}, context)
  await byName.get("wiki_search")!.execute({ query: "A" }, context)
  await byName.get("wiki_context")!.execute({ query: "A" }, context)
  const lintResult = (await byName.get("wiki_lint")!.execute({}, context)) as {
    metadata?: Record<string, unknown>
  }
  assert.ok(Array.isArray(lintResult.metadata?.findingIds))

  const scans = events.filter(
    (event) => event.message === "graph scan" && event.details?.tool === "wiki_graph",
  )
  assert.ok(scans.length >= 2)
  assert.equal(scans[0]?.details?.cached, false)
  assert.equal(scans[1]?.details?.cached, true)
  assert.equal(typeof scans[0]?.details?.durationMs, "number")

  const status = events.find(
    (event) => event.message === "tool" && event.details?.tool === "wiki_status",
  )
  assert.equal(status?.details?.pages, 3)
  assert.equal(status?.details?.contentPages, 1)
  assert.equal(status?.details?.sessionID, "ses_1")
  assert.equal(typeof status?.details?.graphCached, "boolean")
  assert.equal(typeof status?.details?.graphMs, "number")

  for (const tool of ["wiki_search", "wiki_context"]) {
    const event = events.find(
      (item) => item.message === "tool" && item.details?.tool === tool,
    )
    assert.equal(typeof event?.details?.graphCached, "boolean")
    assert.equal(typeof event?.details?.graphMs, "number")
  }

  const lint = events.find(
    (event) => event.message === "tool" && event.details?.tool === "wiki_lint",
  )
  assert.equal(lint?.details?.format, "markdown")
  assert.equal(typeof lint?.details?.refs, "number")
  assert.equal(typeof lint?.details?.missingRefs, "number")
  assert.equal(typeof lint?.details?.unverifiedRefs, "number")
  assert.equal(typeof lint?.details?.gitSlow, "number")
  assert.equal(typeof lint?.details?.durationMs, "number")
})

test("wiki_ingest reports file and content counts and warns about orphans", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-12-01", []),
    "log.md": "# Wiki log\n",
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const ingest = createWikiTools({
    wikiDir: root,
    workspace: root,
    displayDir: ".opencode/wiki",
    maxPages: 20,
    role: "isolated",
    writes: "auto",
  }).find((tool) => tool.name === "wiki_ingest")!
  const result = (await ingest.execute(
    {
      page: "concepts/new",
      title: "New",
      summary: "A new page",
      tags: ["t"],
      sourceRefs: [],
      body: "Body.",
    },
    { sessionID: "ses_1" },
  )) as { content: string; metadata?: Record<string, unknown> }

  assert.equal(result.metadata?.pages, 3)
  assert.equal(result.metadata?.contentPages, 1)
  assert.equal(result.metadata?.warnings, 1)
  assert.deepEqual(result.metadata?.warningKinds, { orphan: 1 })
  assert.match(result.content, /3 pages \(1 content\)/)
  assert.match(result.content, /no inbound wiki links/)
})

test("wiki_ingest warningKinds classifies every warning, including orphan alongside missing refs", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-12-01", []),
    "log.md": "# Wiki log\n",
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const ingest = createWikiTools({
    wikiDir: root,
    workspace: root,
    displayDir: ".opencode/wiki",
    maxPages: 20,
    role: "isolated",
    writes: "auto",
  }).find((tool) => tool.name === "wiki_ingest")!
  const result = (await ingest.execute(
    {
      page: "concepts/new",
      title: "New",
      summary: "A new page",
      tags: ["t"],
      sourceRefs: ["workspace:missing.ts"],
      body: "Body.",
    },
    { sessionID: "ses_1" },
  )) as { content: string; metadata?: Record<string, unknown> }

  assert.equal(result.metadata?.warnings, 2)
  assert.deepEqual(result.metadata?.warningKinds, { missingRefs: 1, orphan: 1 })
  const kinds = result.metadata?.warningKinds as Record<string, number>
  assert.equal(
    Object.values(kinds).reduce((sum, count) => sum + count, 0),
    result.metadata?.warnings,
  )
})

test("wiki_ingest linkFrom adds a backlink, clears the orphan warning, and reports backlinks", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-12-01", ["[[concepts/related]]"]),
    "log.md": "# Wiki log\n",
    "concepts/related.md": page("Related", [], "2026-12-01", ["[[concepts/hub]]"]),
    "concepts/hub.md": page("Hub", [], "2026-12-01", ["[[concepts/related]]"]),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const ingest = createWikiTools({
    wikiDir: root,
    workspace: root,
    displayDir: ".opencode/wiki",
    maxPages: 20,
    role: "isolated",
    writes: "auto",
  }).find((tool) => tool.name === "wiki_ingest")!
  const result = (await ingest.execute(
    {
      page: "concepts/new",
      title: "New",
      summary: "A new page",
      tags: ["t"],
      sourceRefs: [],
      body: "Body.",
      linkFrom: ["concepts/related"],
    },
    { sessionID: "ses_1" },
  )) as { content: string; metadata?: Record<string, unknown> }

  assert.equal(result.metadata?.warnings, 0)
  assert.equal(result.metadata?.warningKinds, undefined)
  assert.equal(result.metadata?.orphans, 0)
  assert.equal(result.metadata?.backlinks, 1)
  assert.equal(result.metadata?.backlinksAdded, 1)
  assert.match(result.content, /backlinks: `concepts\/related` \(linked\)/)
  assert.match(
    readFileSync(path.join(root, "concepts", "related.md"), "utf8"),
    /## Related\n\n- \[\[concepts\/new\]\]/,
  )
})

test("wiki_context logs bounded missingPathSamples only with logFindingIds", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-12-01", ["[[concepts/tax]]"]),
    "log.md": "# Wiki log\n",
    "concepts/tax.md": page("Tax", ["workspace:src/tax.ts"], "2026-12-01", []),
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const longPath = `src/${"nested/".repeat(15)}missing-file.ts`

  const run = async (logFindingIds: boolean) => {
    const tools = createWikiTools({
      wikiDir: root,
      workspace: root,
      displayDir: ".opencode/wiki",
      maxPages: 20,
      logFindingIds,
    })
    const context = tools.find((tool) => tool.name === "wiki_context")!
    const result = (await context.execute(
      { query: "tax", paths: ["src/tax.ts", "src/missing-a.ts", "src/missing-b.ts", "src/missing-c.ts", longPath, "src/missing-d.ts"] },
      { sessionID: "ses_1" },
    )) as { metadata?: Record<string, unknown> }
    return result.metadata
  }

  const metadata = await run(true)
  assert.equal(metadata?.missingPaths, 5)
  assert.ok(Array.isArray(metadata?.missingPathSamples))
  const samples = metadata?.missingPathSamples as string[]
  assert.equal(samples.length, 4)
  assert.deepEqual(samples.slice(0, 3), ["src/missing-a.ts", "src/missing-b.ts", "src/missing-c.ts"])
  assert.ok(samples[3]!.length <= 120 && samples[3]!.endsWith("…"))

  const withoutIds = await run(false)
  assert.equal(withoutIds?.missingPaths, 5)
  assert.equal(withoutIds?.missingPathSamples, undefined)
})

test("wiki_lint separates portability from staleness and flags empty refs", async (t) => {
  const root = fixture({
    "index.md": page("Index", [], "2026-11-01", [
      "[[entities/empty]]",
      "[[entities/absolute]]",
      "[[entities/unresolved]]",
    ]),
    "entities/empty.md": page("Empty", [], "2026-11-01", []),
    "entities/absolute.md": page("Absolute", ["placeholder"], "2026-11-01", []),
    "entities/unresolved.md": page("Unresolved", ["nowhere:src/a.ts"], "2026-11-01", []),
    "source.ts": "export const a = 1\n",
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  // The absolute path needs the fixture root, so write the page after creation.
  writeFileSync(
    path.join(root, "entities", "absolute.md"),
    page("Absolute", [path.join(root, "source.ts")], "2026-11-01", []),
  )

  const report = await lintWiki(root, root, { maxPages: 50 })
  assert.deepEqual(report.emptyRefs, ["entities/empty"])
  assert.equal(report.portability.length, 1)
  assert.equal(report.portability[0]?.id, "entities/absolute")
  assert.equal(report.portability[0]?.refs.length, 1)
  assert.equal(
    report.staleness.pages.find((page) => page.id === "entities/absolute")?.refs[0]?.portable,
    false,
  )
  assert.equal(
    report.staleness.pages.find((page) => page.id === "entities/unresolved")?.state,
    "unresolved-refs",
  )

  const text = formatLintReport(report)
  assert.match(text, /Non-portable sourceRefs/)
  assert.match(text, /Content pages with no sourceRefs/)
  assert.match(text, /Unresolved sourceRefs/)
  assert.match(text, /portability warnings/)
})

test("sections ignore fenced headings and summaries skip frontmatter", () => {
  const parsed = parseWikiPage(
    [
      "---",
      "title: Sections",
      "tags: [wiki]",
      "sourceRefs: []",
      "lastReviewed: 2026-12-01",
      "---",
      "# Sections",
      "",
      "First paragraph for the catalog.",
      "",
      "## Details",
      "",
      "```",
      "## Not a heading",
      "```",
      "",
    ].join("\n"),
  )
  assert.equal(parsed.summary, "First paragraph for the catalog.")
  assert.deepEqual(parsed.sections.map((section) => section.heading), ["Sections", "Details"])
  assert.equal(parsed.replacementChars, 0)
})

test("lint reports encoding damage as a finding", async () => {
  const root = fixture({
    "index.md": page("Index", [], "2026-12-01", []),
    "log.md": "# Wiki log\n",
    "concepts/broken.md": `${page("Broken", [], "2026-12-01", [])}\nbad \uFFFD text\n`,
  })
  const report = await lintWiki(root, root, { maxPages: 20 })
  assert.deepEqual(report.encodingIssues, [{ id: "concepts/broken", count: 1 }])
  assert.ok(report.findingCount > 0)
  assert.match(formatLintReport(report), /Encoding damage.*: 1/)
  assert.match(formatLintReport(report), /concepts\/broken/)
})

test("write tools are registered for writers and omitted for readers or writes off", () => {
  const root = fixture({ "index.md": page("Index", [], "2026-12-01", []) })
  const base = { wikiDir: root, workspace: root, displayDir: ".opencode/wiki", maxPages: 20 }
  const writer = createWikiTools({ ...base, role: "isolated", writes: "auto" }).map((tool) => tool.name)
  const reader = createWikiTools({ ...base, role: "reader", writes: "auto" }).map((tool) => tool.name)
  const off = createWikiTools({ ...base, role: "writer", writes: "off" }).map((tool) => tool.name)

  assert.equal(writer.length, 8)
  assert.ok(writer.includes("wiki_ingest"))
  assert.equal(reader.length, 7)
  assert.equal(reader.includes("wiki_ingest"), false)
  assert.equal(off.includes("wiki_ingest"), false)
  assert.ok(off.includes("wiki_search"))
})

test("wiki_status can compare content hashes with the canonical wiki", async () => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wiki-compare-"))
  const local = path.join(base, "worktree", ".opencode", "wiki")
  const canonical = path.join(base, "canonical", ".opencode", "wiki")
  mkdirSync(local, { recursive: true })
  mkdirSync(canonical, { recursive: true })
  writeFileSync(path.join(local, "index.md"), page("Index", [], "2026-12-01", []), "utf-8")
  writeFileSync(path.join(canonical, "index.md"), page("Index", [], "2026-12-01", []), "utf-8")
  writeFileSync(path.join(local, "a.md"), page("A", [], "2026-12-01", []).replace("A", "A local"), "utf-8")
  writeFileSync(path.join(canonical, "a.md"), page("A", [], "2026-12-01", []).replace("A", "A canonical"), "utf-8")

  const tools = createWikiTools({
    wikiDir: local,
    workspace: path.join(base, "worktree"),
    canonicalWikiDir: canonical,
    displayDir: ".opencode/wiki",
    maxPages: 20,
  })
  const status = tools.find((tool) => tool.name === "wiki_status")!
  const result = (await status.execute({ compare: "content" }, { sessionID: "ses_1" })) as { content: string }
  assert.match(result.content, /Content comparison: 0 same \| 0 local-only \| 0 canonical-only \| 1 diverged/)
  assert.match(result.content, /Diverged pages: `a`/)
})
