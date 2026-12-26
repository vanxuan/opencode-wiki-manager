import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { createWikiTools } from "../src/wiki-tools.js"
import { buildWikiBrief } from "../src/wiki/brief.js"
import { buildWikiDigest } from "../src/wiki/digest.js"
import { buildWikiGraph, getWikiGraph } from "../src/wiki/graph.js"
import { buildWikiHelp } from "../src/wiki/help.js"
import { formatLintReport, lintWiki } from "../src/wiki/lint.js"
import { readLogEntries } from "../src/wiki/log.js"
import { parseFrontmatter, parseWikiPage } from "../src/wiki/page-parse.js"
import {
  buildWikiCommandInstructions,
  buildWikiSystemPrompt,
} from "../src/wiki/prompt.js"
import { searchWiki } from "../src/wiki/search.js"
import { createSourceResolver } from "../src/wiki/source-refs.js"
import { formatWikiStatus, inspectWiki } from "../src/wiki/status.js"
import { deleteWikiPage, WikiWriteError, writeWikiPage } from "../src/wiki/write.js"
import { logTool } from "../src/tools/write.js"

function tempDir(prefix: string): string {
  return mkdtempSync(path.join(tmpdir(), prefix))
}

function makeWiki(extra: Record<string, string> = {}): string {
  const dir = tempDir("wiki-040-")
  for (const [relative, content] of Object.entries(extra)) {
    const target = path.join(dir, relative)
    mkdirSync(path.dirname(target), { recursive: true })
    writeFileSync(target, content, "utf8")
  }
  return dir
}

function read(dir: string, relative: string): string {
  return readFileSync(path.join(dir, relative), "utf8")
}

function logFiles(dir: string): string[] {
  const logDir = path.join(dir, "log")
  if (!existsSync(logDir)) return []
  return readdirSync(logDir).filter((name) => name.endsWith(".md")).sort()
}

function toolByName(items: ReturnType<typeof createWikiTools>, name: string) {
  const tool = items.find((candidate) => candidate.name === name)
  assert.ok(tool, `missing tool ${name}`)
  return tool
}

function toolConfig(wikiDir: string, overrides: Record<string, unknown> = {}) {
  return {
    wikiDir,
    workspace: wikiDir,
    canonical: wikiDir,
    displayDir: ".opencode/wiki",
    maxPages: 100,
    role: "isolated" as const,
    writes: "auto" as const,
    ...overrides,
  }
}

function git(cwd: string, args: string[]): { status: number | null; stdout: string; stderr: string } {
  return spawnSync("git", args, { cwd, encoding: "utf8" })
}

function initGitRepo(root: string): boolean {
  const init = git(root, ["init", "-q"])
  if (init.status !== 0) return false
  git(root, ["config", "user.email", "test@example.com"])
  git(root, ["config", "user.name", "Test"])
  return true
}

// AC-1: records carry a kind (knowledge|skill|instruction) and a durable summary.
test("records persist kind and summary in frontmatter and expose them on the graph", () => {
  const dir = makeWiki()
  try {
    const created = writeWikiPage({
      wikiDir: dir,
      page: "skills/deploy-service",
      kind: "skill",
      title: "Deploy the service",
      summary: "Runbook for deploying the service safely.",
      tags: ["deploy", "runbook"],
      sourceRefs: [],
      body: "## Steps\n\n1. Build.\n2. Deploy.",
      today: "2026-12-25",
      knownPages: new Set(),
    })
    assert.equal(created.action, "created")
    assert.equal(created.kind, "skill")
    assert.equal(created.summary, "Runbook for deploying the service safely.")
    const content = read(dir, "skills/deploy-service.md")
    assert.match(content, /^kind: skill$/m)
    assert.match(content, /^summary: "Runbook for deploying the service safely\."$/m)
    const parsed = parseWikiPage(content)
    assert.equal(parsed.frontmatter.kind, "skill")
    assert.equal(parsed.frontmatter.summary, "Runbook for deploying the service safely.")

    // Default kind is knowledge and a missing summary is derived and persisted.
    const defaulted = writeWikiPage({
      wikiDir: dir,
      page: "concepts/default-kind",
      title: "Default kind",
      sourceRefs: [],
      body: "## Overview\n\nA durable fact for the team.",
      today: "2026-12-25",
      knownPages: new Set(),
    })
    assert.equal(defaulted.kind, "knowledge")
    assert.equal(defaulted.summary, "A durable fact for the team.")
    assert.match(read(dir, "concepts/default-kind.md"), /^kind: knowledge$/m)
    assert.match(read(dir, "concepts/default-kind.md"), /^summary: "A durable fact for the team\."$/m)

    const graph = buildWikiGraph(dir)
    const skill = graph.pages.get("skills/deploy-service")
    assert.equal(skill?.kind, "skill")
    assert.equal(skill?.summary, "Runbook for deploying the service safely.")
    assert.equal(skill?.cataloged, true)
    assert.ok(!graph.uncataloged.includes("skills/deploy-service"))
    assert.ok(!graph.uncataloged.includes("concepts/default-kind"))

    assert.throws(
      () =>
        writeWikiPage({
          wikiDir: dir,
          page: "concepts/bad-kind",
          kind: "rumor",
          title: "Bad",
          body: "Body.",
          knownPages: new Set(),
        }),
      (error: unknown) => error instanceof WikiWriteError && error.code === "invalid-input",
    )

    // An invalid kind in a hand-edited page is a frontmatter issue.
    const fm = parseFrontmatter(
      ["---", "title: X", "kind: rumor", "tags: []", "sourceRefs: []", "lastReviewed: 2026-12-25", "---"].join("\n"),
    )
    assert.ok(fm.issues.some((issue) => issue.key === "kind"))
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AC-2: teammates can discover records by kind, and the digest/status surface them.
test("search, brief, digest, and status discover typed records", async () => {
  const dir = makeWiki()
  try {
    writeWikiPage({
      wikiDir: dir,
      page: "concepts/stock-rules",
      kind: "knowledge",
      title: "Stock rules",
      summary: "How stock reservation works.",
      tags: ["stock"],
      sourceRefs: [],
      body: "## Overview\n\nReservations are held for 15 minutes.",
      today: "2026-12-25",
      knownPages: new Set(),
    })
    writeWikiPage({
      wikiDir: dir,
      page: "skills/stock-check",
      kind: "skill",
      title: "Check stock",
      summary: "Runbook for verifying stock.",
      tags: ["stock"],
      sourceRefs: [],
      body: "## Steps\n\nCall the stock endpoint and compare reservations.",
      today: "2026-12-25",
      knownPages: new Set(),
    })
    writeWikiPage({
      wikiDir: dir,
      page: "instructions/no-force-push",
      kind: "instruction",
      title: "Never force-push shared branches",
      summary: "Protect shared history.",
      tags: ["git"],
      sourceRefs: [],
      body: "## Rule\n\nDo not force-push shared branches.",
      today: "2026-12-25",
      knownPages: new Set(),
    })
    const graph = getWikiGraph(dir)

    const skills = searchWiki(graph, { kind: "skill" })
    assert.equal(skills.hits.length, 1)
    assert.equal(skills.hits[0]?.page, "skills/stock-check")
    assert.equal(skills.hits[0]?.kind, "skill")

    const mixed = searchWiki(graph, { query: "stock", kind: "knowledge" })
    assert.deepEqual(mixed.hits.map((hit) => hit.page), ["concepts/stock-rules"])

    const brief = await buildWikiBrief({
      graph,
      displayDir: ".opencode/wiki",
      workspace: dir,
      resolver: createSourceResolver({ workspace: dir, canonical: dir }),
      query: "force push shared branches",
      kind: "instruction",
      freshness: "none",
    })
    assert.equal(brief.hits[0]?.page, "instructions/no-force-push")
    assert.match(brief.text, /kind: instruction/)

    const digest = buildWikiDigest({ graph })
    assert.match(digest, /knowledge 1/)
    assert.match(digest, /skill 1/)
    assert.match(digest, /instruction 1/)
    assert.match(digest, /skills\/stock-check/)
    assert.match(digest, /instructions\/no-force-push/)

    const status = inspectWiki(dir)
    assert.deepEqual(status.recordKinds, { knowledge: 1, skill: 1, instruction: 1 })
    const statusText = formatWikiStatus(status, ".opencode/wiki")
    assert.match(statusText, /Records by kind: knowledge 1, skill 1, instruction 1/)

    const tools = createWikiTools(toolConfig(dir))
    const context = { sessionID: "ses_1" }
    const contextResult = (await toolByName(tools, "wiki_context").execute(
      { query: "stock", kind: "skill", freshness: "none" },
      context,
    )) as { content: string; metadata?: Record<string, unknown> }
    assert.match(contextResult.content, /skills\/stock-check/)
    assert.doesNotMatch(contextResult.content, /concepts\/stock-rules/)
    assert.equal(contextResult.metadata?.kind, "skill")

    const searchResult = (await toolByName(tools, "wiki_search").execute(
      { kind: "instruction" },
      context,
    )) as { content: string; metadata?: Record<string, unknown> }
    assert.match(searchResult.content, /instructions\/no-force-push/)
    assert.match(searchResult.content, /kind: instruction/)

    const statusResult = (await toolByName(tools, "wiki_status").execute(
      {},
      context,
    )) as { metadata?: Record<string, unknown> }
    assert.deepEqual(statusResult.metadata?.recordKinds, { knowledge: 1, skill: 1, instruction: 1 })
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AC-3: explicit update mode preserves omitted fields; delete is revision-aware and safe.
test("records support update and delete with revision checks and inbound warnings", () => {
  const dir = makeWiki()
  try {
    const created = writeWikiPage({
      wikiDir: dir,
      page: "instructions/review-rules",
      kind: "instruction",
      title: "Review rules",
      summary: "Old summary.",
      tags: ["review"],
      sourceRefs: [],
      body: "## Rule\n\nAlways review generated code.",
      today: "2026-12-25",
      knownPages: new Set(),
    })

    // Metadata-only update preserves title, kind, body, and the review date.
    const updated = writeWikiPage({
      wikiDir: dir,
      page: "instructions/review-rules",
      mode: "update",
      summary: "New summary.",
      expectedRev: created.rev,
      today: "2026-12-26",
      knownPages: new Set(),
    })
    assert.equal(updated.action, "updated")
    assert.equal(updated.summary, "New summary.")
    const updatedContent = read(dir, "instructions/review-rules.md")
    assert.match(updatedContent, /^title: "?Review rules"?$/m)
    assert.match(updatedContent, /^kind: instruction$/m)
    assert.match(updatedContent, /^summary: "New summary\."$/m)
    assert.match(updatedContent, /lastReviewed: 2026-12-25/m)
    assert.match(updatedContent, /Always review generated code\./)

    assert.throws(
      () => writeWikiPage({ wikiDir: dir, page: "instructions/missing", mode: "update", title: "X" }),
      (error: unknown) => error instanceof WikiWriteError && error.code === "not-found",
    )
    assert.throws(
      () => writeWikiPage({ wikiDir: dir, page: "instructions/review-rules", mode: "create", title: "X", body: "Y" }),
      (error: unknown) => error instanceof WikiWriteError && error.code === "exists",
    )
    assert.throws(
      () =>
        writeWikiPage({
          wikiDir: dir,
          page: "instructions/review-rules",
          mode: "update",
          summary: "Conflict.",
          expectedRev: "000000000000",
        }),
      (error: unknown) => error instanceof WikiWriteError && error.code === "conflict",
    )

    // An inbound link warns on delete but does not mutate the linking page.
    const linking = writeWikiPage({
      wikiDir: dir,
      page: "skills/review-runbook",
      kind: "skill",
      title: "Review runbook",
      sourceRefs: [],
      body: "## Steps\n\nFollow [[instructions/review-rules]].",
      today: "2026-12-25",
      knownPages: new Set(["instructions/review-rules"]),
    })
    assert.equal(linking.kind, "skill")

    const dry = deleteWikiPage({
      wikiDir: dir,
      page: "instructions/review-rules",
      expectedRev: updated.rev,
      dryRun: true,
    })
    assert.equal(dry.action, "would-delete")
    assert.ok(existsSync(path.join(dir, "instructions", "review-rules.md")))
    assert.deepEqual(dry.inboundLinks, ["skills/review-runbook"])
    assert.equal(dry.warningKinds.danglingInbound, 1)

    assert.throws(
      () => deleteWikiPage({ wikiDir: dir, page: "instructions/review-rules", expectedRev: "000000000000" }),
      (error: unknown) => error instanceof WikiWriteError && error.code === "conflict",
    )
    assert.throws(
      () => deleteWikiPage({ wikiDir: dir, page: "instructions/missing" }),
      (error: unknown) => error instanceof WikiWriteError && error.code === "not-found",
    )

    const beforeFiles = logFiles(dir).length
    const deleted = deleteWikiPage({
      wikiDir: dir,
      page: "instructions/review-rules",
      expectedRev: updated.rev,
      today: "2026-12-26",
    })
    assert.equal(deleted.action, "deleted")
    assert.equal(deleted.page, "instructions/review-rules")
    assert.equal(existsSync(path.join(dir, "instructions", "review-rules.md")), false)
    assert.ok(deleted.inboundLinks.includes("skills/review-runbook"))
    assert.equal(logFiles(dir).length, beforeFiles + 1)
    assert.match(read(dir, "skills/review-runbook.md"), /\[\[instructions\/review-rules\]\]/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AC-3 tool layer: CRUD tools are exposed to writers only.
test("wiki_ingest persists kind and wiki_delete removes records through the tool layer", async () => {
  const dir = makeWiki()
  try {
    const writerTools = createWikiTools(toolConfig(dir))
    const names = writerTools.map((tool) => tool.name)
    assert.ok(names.includes("wiki_ingest"))
    assert.ok(names.includes("wiki_delete"))
    const readerNames = createWikiTools(toolConfig(dir, { role: "reader" })).map((tool) => tool.name)
    const offNames = createWikiTools(toolConfig(dir, { writes: "off" })).map((tool) => tool.name)
    assert.equal(readerNames.includes("wiki_delete"), false)
    assert.equal(readerNames.includes("wiki_ingest"), false)
    assert.equal(offNames.includes("wiki_delete"), false)
    assert.equal(offNames.includes("wiki_ingest"), false)
    assert.ok(readerNames.includes("wiki_search"))

    const ingest = toolByName(writerTools, "wiki_ingest")
    const remove = toolByName(writerTools, "wiki_delete")
    const context = { sessionID: "ses_1" }
    const created = (await ingest.execute(
      {
        page: "instructions/ship-checklist",
        kind: "instruction",
        title: "Ship checklist",
        summary: "Steps required before shipping.",
        sourceRefs: [],
        body: "## Checklist\n\n- Run tests.",
      },
      context,
    )) as { content: string; metadata?: Record<string, unknown> }
    assert.equal(created.metadata?.kind, "instruction")
    assert.equal(created.metadata?.action, "created")
    assert.match(read(dir, "instructions/ship-checklist.md"), /^kind: instruction$/m)
    assert.match(read(dir, "instructions/ship-checklist.md"), /^summary: "Steps required before shipping\."$/m)

    const removed = (await remove.execute(
      { page: "instructions/ship-checklist", expectedRev: created.metadata?.rev },
      context,
    )) as { content: string; metadata?: Record<string, unknown> }
    assert.equal(removed.metadata?.action, "deleted")
    assert.equal(existsSync(path.join(dir, "instructions", "ship-checklist.md")), false)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AC-4: legacy index.md/log.md are never rewritten; catalog is derived from records.
test("writes and deletes leave legacy index.md and log.md untouched", () => {
  const legacyIndex = "# Wiki index\n\n- [[concepts/existing]] - Existing page.\n"
  const legacyLog = "# Wiki log\n\n## [2026-01-01] seed | initial\n"
  const dir = makeWiki({
    "index.md": legacyIndex,
    "log.md": legacyLog,
    "concepts/existing.md": [
      "---",
      "title: Existing",
      "tags: [wiki]",
      "sourceRefs: []",
      "lastReviewed: 2026-01-02",
      "---",
      "# Existing",
      "",
      "Existing body.",
      "",
    ].join("\n"),
  })
  try {
    const created = writeWikiPage({
      wikiDir: dir,
      page: "skills/new-skill",
      kind: "skill",
      title: "New skill",
      summary: "A new skill.",
      sourceRefs: [],
      body: "Do the thing.",
      today: "2026-12-25",
      knownPages: new Set(["concepts/existing"]),
    })
    assert.equal(created.log, "recorded")
    assert.ok(created.logEntry?.startsWith("log/"))
    assert.equal(read(dir, "index.md"), legacyIndex)
    assert.equal(read(dir, "log.md"), legacyLog)

    const updated = writeWikiPage({
      wikiDir: dir,
      page: "concepts/existing",
      kind: "knowledge",
      summary: "Existing page.",
      sourceRefs: [],
      body: "Updated body.",
      today: "2026-12-25",
      knownPages: new Set(["concepts/existing"]),
    })
    assert.equal(updated.action, "updated")
    assert.equal(read(dir, "index.md"), legacyIndex)
    assert.equal(read(dir, "log.md"), legacyLog)

    // Updating the legacy page writes its self-catalog metadata into frontmatter.
    const graph = buildWikiGraph(dir)
    assert.equal(graph.pages.get("concepts/existing")?.kind, "knowledge")
    assert.equal(graph.pages.get("concepts/existing")?.summary, "Existing page.")
    assert.ok(!graph.uncataloged.includes("concepts/existing"))
    assert.ok(!graph.uncataloged.includes("skills/new-skill"))

    // Deleting a page linked by the legacy index does not create index health findings.
    const deleted = deleteWikiPage({ wikiDir: dir, page: "concepts/existing", today: "2026-12-26" })
    assert.equal(deleted.action, "deleted")
    assert.equal(read(dir, "index.md"), legacyIndex)
    assert.equal(read(dir, "log.md"), legacyLog)
    const after = buildWikiGraph(dir)
    assert.equal(after.dangling.length, 0)
    assert.equal(after.pages.get("index")?.outbound.length, 0)
    assert.equal(after.pages.get("log")?.outbound.length, 0)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AC-5: log entries are immutable single-entry files under log/.
test("log entries are standalone files and combine with the legacy log for reads", async () => {
  const legacyLog = "# Wiki log\n\n## [2026-12-01] fix | Old fix\n- Fixed one.\n"
  const today = new Date().toISOString().slice(0, 10)
  const dir = makeWiki({ "log.md": legacyLog })
  try {
    const first = writeWikiPage({
      wikiDir: dir,
      page: "knowledge/a",
      kind: "knowledge",
      title: "Alpha finding",
      summary: "Alpha.",
      sourceRefs: [],
      body: "Body.",
      today,
      log: { op: "ingest", details: ["Captured alpha."] },
      knownPages: new Set(),
    })
    assert.equal(first.log, "recorded")
    assert.equal(logFiles(dir).length, 1)
    assert.equal(read(dir, "log.md"), legacyLog)
    assert.match(read(dir, first.logEntry!), new RegExp(`## \\[${today}\\] ingest \\| Alpha finding`))
    assert.match(read(dir, first.logEntry!), /- Captured alpha\./)

    const skipped = writeWikiPage({
      wikiDir: dir,
      page: "knowledge/b",
      title: "Beta finding",
      sourceRefs: [],
      body: "Body.",
      log: false,
      knownPages: new Set(),
    })
    assert.equal(skipped.log, "skipped")
    assert.equal(logFiles(dir).length, 1)

    const appendTool = logTool(toolConfig(dir))
    const appended = (await appendTool.execute(
      { action: "append", op: "note", title: "Team sync", details: ["Shared with the team."] },
      { sessionID: "ses_1" },
    )) as { content: string; metadata?: Record<string, unknown> }
    assert.match(appended.content, /Team sync/)
    assert.equal(logFiles(dir).length, 2)
    assert.equal(read(dir, "log.md"), legacyLog)

    // Re-appending an identical block is a new immutable entry, never an edit.
    await appendTool.execute(
      { action: "append", op: "note", title: "Team sync", details: ["Shared with the team."] },
      { sessionID: "ses_1" },
    )
    assert.equal(logFiles(dir).length, 3)
    assert.equal(read(dir, "log.md"), legacyLog)

    const entries = readLogEntries(dir)
    assert.ok(entries.some((entry) => entry.title === "Old fix"))
    assert.ok(entries.some((entry) => entry.title === "Alpha finding"))
    assert.ok(entries.some((entry) => entry.title === "Team sync"))
    // Oldest legacy entry sorts before new entry files.
    const oldIndex = entries.findIndex((entry) => entry.title === "Old fix")
    const alphaIndex = entries.findIndex((entry) => entry.title === "Alpha finding")
    assert.ok(oldIndex >= 0 && alphaIndex > oldIndex)

    const recent = (await appendTool.execute({ action: "recent", limit: 2 }, { sessionID: "ses_1" })) as {
      content: string
    }
    assert.match(recent.content, /Team sync/)
    assert.doesNotMatch(recent.content, /Old fix/)

    // Log files are excluded from the content graph and status counts.
    const graph = getWikiGraph(dir)
    assert.equal([...graph.pages.values()].filter((page) => page.isContent).length, 2)
    assert.equal(graph.pages.has("log/anything"), false)

    const status = inspectWiki(dir)
    assert.equal(status.recordKinds.knowledge, 2)
    assert.equal(status.logEntries, 3)
    assert.equal(status.latestLogEntry, `## [${today}] note | Team sync`)
    assert.match(
      formatWikiStatus(status, ".opencode/wiki"),
      new RegExp(`Latest log: \`## \\[${today}\\] note \\| Team sync\``),
    )

    const digest = buildWikiDigest({ graph })
    assert.match(digest, /Team sync/)
    assert.match(digest, /Alpha finding/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})

// AC-6: two branches that each add records and log entries merge without conflicts.
test("git merge of two branches with new records and log entries has no conflicts", (t) => {
  const repo = tempDir("wiki-040-merge-")
  t.after(() => rmSync(repo, { recursive: true, force: true }))
  if (!initGitRepo(repo)) {
    t.skip("git is not available")
    return
  }
  const wiki = path.join(repo, ".opencode", "wiki")
  mkdirSync(wiki, { recursive: true })
  const legacyIndex = "# Wiki index\n\n"
  const legacyLog = "# Wiki log\n\n## [2026-12-01] seed | base\n"
  writeFileSync(path.join(wiki, "index.md"), legacyIndex, "utf8")
  writeFileSync(path.join(wiki, "log.md"), legacyLog, "utf8")
  writeWikiPage({
    wikiDir: wiki,
    page: "concepts/base",
    kind: "knowledge",
    title: "Base",
    summary: "Base record.",
    sourceRefs: [],
    body: "Base body.",
    today: "2026-12-01",
    knownPages: new Set(),
  })
  git(repo, ["add", "."])
  const baseCommit = git(repo, ["commit", "-q", "-m", "base wiki"])
  assert.equal(baseCommit.status, 0, baseCommit.stderr)

  const baseBranch = git(repo, ["branch", "--show-current"]).stdout.trim() || "master"
  git(repo, ["checkout", "-q", "-b", "branch-a"])
  writeWikiPage({
    wikiDir: wiki,
    page: "knowledge/alpha-lesson",
    kind: "knowledge",
    title: "Alpha lesson",
    summary: "What branch A learned.",
    sourceRefs: [],
    body: "Alpha body.",
    today: "2026-12-25",
    log: { op: "ingest", details: ["Branch A shared a lesson."] },
    knownPages: new Set(["concepts/base"]),
  })
  git(repo, ["add", "."])
  assert.equal(git(repo, ["commit", "-q", "-m", "branch a wiki"]).status, 0)

  git(repo, ["checkout", "-q", baseBranch])
  git(repo, ["checkout", "-q", "-b", "branch-b"])
  writeWikiPage({
    wikiDir: wiki,
    page: "skills/beta-runbook",
    kind: "skill",
    title: "Beta runbook",
    summary: "What branch B learned.",
    sourceRefs: [],
    body: "Beta body.",
    today: "2026-12-25",
    log: { op: "ingest", details: ["Branch B shared a runbook."] },
    knownPages: new Set(["concepts/base"]),
  })
  git(repo, ["add", "."])
  assert.equal(git(repo, ["commit", "-q", "-m", "branch b wiki"]).status, 0)

  const merged = git(repo, ["merge", "--no-edit", "branch-a"])
  assert.equal(merged.status, 0, `merge failed: ${merged.stdout}\n${merged.stderr}`)
  assert.doesNotMatch(merged.stdout + merged.stderr, /CONFLICT/i)
  assert.equal(read(wiki, "index.md"), legacyIndex)
  assert.equal(read(wiki, "log.md"), legacyLog)
  assert.ok(existsSync(path.join(wiki, "knowledge", "alpha-lesson.md")))
  assert.ok(existsSync(path.join(wiki, "skills", "beta-runbook.md")))
  const logs = logFiles(wiki)
  assert.equal(logs.length, 3, `expected base + 2 entries, got ${logs.join(", ")}`)
  const titles = readLogEntries(wiki).map((entry) => entry.title)
  assert.ok(titles.includes("Alpha lesson"))
  assert.ok(titles.includes("Beta runbook"))
  for (const file of ["index.md", "log.md"]) {
    assert.doesNotMatch(read(wiki, file), /^(<{7}|={7}|>{7})/m)
  }
  const status = git(repo, ["status", "--porcelain"])
  assert.equal(status.stdout.trim(), "")
})

// AC-7: prompts, help, and command instructions explain sharing typed records and merge-safe storage.
test("guidance covers typed team sharing, CRUD, and merge-safe storage", () => {
  const base = {
    displayDir: ".opencode/wiki",
    tools: true,
    role: "isolated" as const,
    roots: [],
  }
  const minimal = buildWikiSystemPrompt({ ...base, protocol: "minimal" })
  assert.ok(minimal.length <= 1200, `minimal prompt was ${minimal.length} chars`)
  assert.match(minimal, /knowledge/i)
  assert.match(minimal, /skill/i)
  assert.match(minimal, /instruction/i)
  assert.match(minimal, /wiki_delete/)
  assert.match(minimal, /merge|conflict/i)

  const ingestHelp = buildWikiHelp("ingest", { ...base, protocol: "minimal" })
  assert.match(ingestHelp, /knowledge/)
  assert.match(ingestHelp, /skill/)
  assert.match(ingestHelp, /instruction/)
  assert.match(ingestHelp, /wiki_delete/)
  assert.match(ingestHelp, /create/i)
  assert.match(ingestHelp, /update/i)
  assert.match(ingestHelp, /delete/i)
  assert.match(ingestHelp, /index\.md|log\.md/)
  assert.match(ingestHelp, /never|not/i)

  const full = buildWikiSystemPrompt({ ...base, protocol: "full" })
  assert.match(full, /kind/)
  assert.match(full, /knowledge/)
  assert.match(full, /skill/)
  assert.match(full, /instruction/)
  assert.doesNotMatch(full, /Update `index\.md` for any new page/)
  assert.doesNotMatch(full, /Append to `log\.md`/)

  const seed = buildWikiCommandInstructions({
    action: "seed",
    displayDir: ".opencode/wiki",
    tools: true,
    role: "isolated",
  })
  assert.doesNotMatch(seed, /Create or update `index\.md`/)
  assert.doesNotMatch(seed, /Create or update `index\.md` and `log\.md`/)
  assert.match(seed, /kind/)
  assert.doesNotMatch(seed, /append to `log\.md`/i)

  const review = buildWikiCommandInstructions({
    action: "review",
    page: "concepts/a",
    displayDir: ".opencode/wiki",
    tools: true,
    role: "isolated",
  })
  assert.doesNotMatch(review, /entry to `log\.md`/)
  assert.match(review, /wiki_log|wiki_ingest/)

  const lint = buildWikiCommandInstructions({
    action: "lint",
    displayDir: ".opencode/wiki",
    tools: true,
    role: "writer",
  })
  assert.match(lint, /Append a short summary/)
  assert.doesNotMatch(lint, /append.*to `log\.md`/i)
})

// AC-8: legacy wikis keep working; lint reads self-cataloged records without index/log findings.
test("legacy catalog fallback and self-cataloged records keep lint clean", async () => {
  const dir = makeWiki({
    "index.md": "# Wiki index\n\n- [[concepts/legacy]] - Legacy summary from index.\n",
    "log.md": "# Wiki log\n\n## [2026-12-01] seed | initial\n",
    "concepts/legacy.md": [
      "---",
      "title: Legacy",
      "tags: [wiki]",
      "sourceRefs: []",
      "lastReviewed: 2026-12-25",
      "---",
      "# Legacy",
      "",
      "Legacy body.",
      "",
    ].join("\n"),
  })
  try {
    const legacyGraph = buildWikiGraph(dir)
    assert.equal(legacyGraph.pages.get("concepts/legacy")?.summary, "Legacy summary from index.")
    assert.equal(legacyGraph.pages.get("concepts/legacy")?.kind, "knowledge")

    writeWikiPage({
      wikiDir: dir,
      page: "skills/new",
      kind: "skill",
      title: "New",
      summary: "New summary.",
      sourceRefs: [],
      body: "New body.",
      today: "2026-12-25",
      knownPages: new Set(["concepts/legacy"]),
    })
    const report = await lintWiki(dir, dir, { maxPages: 50 })
    assert.equal(report.uncataloged.length, 0)
    assert.equal(report.dangling.length, 0)
    assert.ok(!report.frontmatterIssues.some((issue) => issue.id === "skills/new"))
    const text = formatLintReport(report)
    assert.doesNotMatch(text, /Duplicate index entries/)
    assert.doesNotMatch(text, /index\.md entries with no file/)
    assert.match(text, /Records by kind: knowledge 1, skill 1, instruction 0/)
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }
})
