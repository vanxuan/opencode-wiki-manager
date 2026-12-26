import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { parseWikiPage } from "../src/wiki/page-parse.js"
import { createLogEntryFile, readLogEntries, renderLogEntry } from "../src/wiki/log.js"
import { createSourceResolver } from "../src/wiki/source-refs.js"
import {
  pageRevision,
  validatePageId,
  WikiWriteError,
  writeWikiPage,
} from "../src/wiki/write.js"

function makeWiki(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wiki-write-"))
  mkdirSync(path.join(dir, "concepts"), { recursive: true })
  writeFileSync(
    path.join(dir, "index.md"),
    [
      "---",
      "title: Wiki index",
      "tags: [index]",
      "sourceRefs: []",
      "lastReviewed: 2026-01-01",
      "---",
      "# Wiki index",
      "",
      "## Concepts",
      "",
      "- [[wiki/concepts/existing]] - Existing page.",
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(path.join(dir, "log.md"), "# Wiki log\n", "utf8")
  writeFileSync(
    path.join(dir, "concepts/existing.md"),
    [
      "---",
      "title: Existing",
      "tags: [wiki]",
      "sourceRefs: [workspace:src/existing.ts]",
      "lastReviewed: 2026-01-02",
      "---",
      "# Existing",
      "",
      "Body.",
      "",
    ].join("\n"),
    "utf8",
  )
  return dir
}

const read = (dir: string, relative: string) => readFileSync(path.join(dir, relative), "utf8")

test("writeWikiPage creates a typed record and an immutable log entry without touching shared files", () => {
  const dir = makeWiki()
  const beforeIndex = read(dir, "index.md")
  const beforeLog = read(dir, "log.md")
  const result = writeWikiPage({
    wikiDir: dir,
    page: "concepts/new",
    title: "New page",
    summary: "A new concept.",
    tags: ["wiki", "test"],
    sourceRefs: ["workspace:src/new.ts"],
    body: "## Context\n\nSee [[concepts/existing]].",
    knownPages: new Set(["concepts/existing"]),
    today: "2026-12-07",
  })

  assert.equal(result.action, "created")
  assert.equal(result.kind, "knowledge")
  assert.equal(result.summary, "A new concept.")
  assert.equal(result.log, "recorded")
  assert.ok(result.logEntry?.startsWith("log/"))
  const page = read(dir, "concepts/new.md")
  assert.match(page, /^---\ntitle: "?New page"?\nkind: knowledge\nsummary: "A new concept\."\ntags: \[wiki, test\]/m)
  assert.match(page, /sourceRefs: \["workspace:src\/new.ts"\]/)
  assert.match(page, /lastReviewed: 2026-12-07/)
  assert.match(page, /^# New page/m)
  assert.equal(read(dir, "index.md"), beforeIndex)
  assert.equal(read(dir, "log.md"), beforeLog)
  assert.match(read(dir, result.logEntry!), /## \[2026-12-07\] ingest \| New page/)
  assert.equal(readLogEntries(dir).at(-1)?.title, "New page")
})

test("page write survives an unwritable log directory and reports logWriteFailed", () => {
  const dir = makeWiki()
  // A regular file at <wiki>/log makes the immutable log entry unwritable.
  writeFileSync(path.join(dir, "log"), "not a directory", "utf8")
  const result = writeWikiPage({
    wikiDir: dir,
    page: "concepts/no-log",
    title: "No log",
    summary: "Saves the page despite a log failure.",
    sourceRefs: [],
    body: "Body.",
    knownPages: new Set(["concepts/existing"]),
    today: "2026-12-07",
  })

  assert.equal(result.action, "created")
  assert.equal(result.log, "skipped")
  assert.equal(result.logEntry, undefined)
  assert.equal(result.warningKinds.logWriteFailed, 1)
  assert.ok(result.warnings.some((warning) => /could not be written/.test(warning)))
  assert.match(read(dir, "concepts/no-log.md"), /# No log/)
})

test("updating a page preserves omitted metadata and the review date", () => {
  const dir = makeWiki()
  const result = writeWikiPage({
    wikiDir: dir,
    page: "concepts/existing",
    body: "## New body\n\nMore.",
    today: "2026-12-07",
  })

  assert.equal(result.action, "updated")
  const page = read(dir, "concepts/existing.md")
  assert.match(page, /title: Existing/)
  assert.match(page, /tags: \[wiki\]/)
  assert.match(page, /lastReviewed: 2026-01-02/)
  assert.match(page, /## New body/)
})

test("reviewed true and an explicit date update lastReviewed", () => {
  const dir = makeWiki()
  writeWikiPage({ wikiDir: dir, page: "concepts/existing", body: "Reviewed.", reviewed: true, today: "2026-12-07" })
  assert.match(read(dir, "concepts/existing.md"), /lastReviewed: 2026-12-07/)

  writeWikiPage({ wikiDir: dir, page: "concepts/existing", body: "Dated.", reviewed: "2026-11-30", today: "2026-12-07" })
  assert.match(read(dir, "concepts/existing.md"), /lastReviewed: 2026-11-30/)
})

test("expectedRev mismatch writes nothing", () => {
  const dir = makeWiki()
  const before = read(dir, "concepts/existing.md")
  const beforeIndex = read(dir, "index.md")
  assert.throws(
    () => writeWikiPage({ wikiDir: dir, page: "concepts/existing", body: "Conflict.", expectedRev: "000000000000" }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "conflict",
  )
  assert.equal(read(dir, "concepts/existing.md"), before)
  assert.equal(read(dir, "index.md"), beforeIndex)
  assert.equal(readLogEntries(dir).length, 0)
})

test("expectedRev accepts the current revision", () => {
  const dir = makeWiki()
  const rev = pageRevision(read(dir, "concepts/existing.md"))
  const result = writeWikiPage({ wikiDir: dir, page: "concepts/existing", body: "Updated.", expectedRev: rev })
  assert.equal(result.action, "updated")
})

test("dryRun validates without writing", () => {
  const dir = makeWiki()
  const before = read(dir, "index.md")
  const result = writeWikiPage({
    wikiDir: dir,
    page: "concepts/dry",
    title: "Dry",
    body: "Dry run.",
    dryRun: true,
  })
  assert.equal(result.dryRun, true)
  assert.equal(result.action, "created")
  assert.equal(read(dir, "index.md"), before)
  assert.equal(readLogEntries(dir).length, 0)
  assert.throws(() => read(dir, "concepts/dry.md"))
})

test("invalid ids, absolute refs, encoding damage, and dangling links are rejected", () => {
  const dir = makeWiki()
  assert.throws(() => validatePageId("../escape"), WikiWriteError)
  assert.throws(() => validatePageId("index"), WikiWriteError)
  assert.throws(() => validatePageId("log"), WikiWriteError)
  assert.throws(
    () => writeWikiPage({ wikiDir: dir, page: "concepts/bad", title: "Bad", sourceRefs: ["C:\\tmp\\x.ts"], body: "x" }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "unsafe-ref",
  )
  assert.throws(
    () => writeWikiPage({ wikiDir: dir, page: "concepts/bad", title: "Bad", body: "broken \uFFFD", knownPages: new Set() }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "encoding",
  )
  assert.throws(
    () => writeWikiPage({ wikiDir: dir, page: "concepts/bad", title: "Bad", body: "[[concepts/missing]]", knownPages: new Set() }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "dangling-link",
  )
})

test("a logical sourceRef that escapes its root is rejected", () => {
  const dir = makeWiki()
  const workspace = mkdtempSync(path.join(tmpdir(), "wiki-write-root-"))
  const resolver = createSourceResolver({ workspace, canonical: workspace })
  assert.throws(
    () =>
      writeWikiPage({
        wikiDir: dir,
        page: "concepts/escape",
        title: "Escape",
        sourceRefs: ["workspace:../outside.ts"],
        body: "Escaping ref.",
        resolver,
      }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "unsafe-ref",
  )
})

test("missing sourceRefs suggest a nearby existing path or logical root", () => {
  const dir = makeWiki()
  const base = mkdtempSync(path.join(tmpdir(), "wiki-write-suggest-"))
  const workspace = path.join(base, "workspace")
  mkdirSync(path.join(workspace, "src", "app"), { recursive: true })
  writeFileSync(path.join(workspace, "src", "app", "page.tsx"), "export default 1\n")
  mkdirSync(path.join(base, "magento", "app", "code", "Acme"), { recursive: true })
  writeFileSync(path.join(base, "magento", "app", "code", "Acme", "X.php"), "<?php\n")
  const resolver = createSourceResolver({ workspace, canonical: workspace })
  const result = writeWikiPage({
    wikiDir: dir,
    page: "concepts/suggest",
    title: "Suggest",
    sourceRefs: [
      "workspace:web/src/app/page.tsx",
      "web/src/app/page.tsx:12-14",
      "magento/app/code/Acme/X.php",
      "workspace:bff/internal/missing.go",
    ],
    body: "Body.",
    resolver,
    knownPages: new Set(),
  })

  assert.equal(result.action, "created")
  assert.ok(result.warnings.some(
    (warning) => warning.includes('"workspace:web/src/app/page.tsx"')
      && warning.includes('Did you mean "workspace:src/app/page.tsx"?'),
  ))
  assert.ok(result.warnings.some(
    (warning) => warning.includes('"web/src/app/page.tsx:12-14"')
      && warning.includes('Did you mean "workspace:src/app/page.tsx:12-14"?'),
  ))
  assert.ok(result.warnings.some(
    (warning) => warning.includes('"magento/app/code/Acme/X.php"')
      && warning.includes('Did you mean "magento:app/code/Acme/X.php"?'),
  ))
  assert.ok(result.warnings.some(
    (warning) => warning.includes('"workspace:bff/internal/missing.go"')
      && warning.includes("does not exist yet.")
      && !warning.includes("Did you mean"),
  ))
})

test("allowDangling records a warning instead of failing", () => {
  const dir = makeWiki()
  const result = writeWikiPage({
    wikiDir: dir,
    page: "concepts/bad",
    title: "Bad",
    body: "[[concepts/missing]]",
    allowDangling: true,
    knownPages: new Set(),
  })
  assert.equal(result.action, "created")
  assert.ok(result.warnings.some((warning) => warning.includes("concepts/missing")))
  assert.equal(result.warningKinds.danglingLinks, 1)
  assert.equal(
    Object.values(result.warningKinds).reduce((sum, count) => sum + count, 0),
    result.warnings.length,
  )
})

test("append mode keeps existing content", () => {
  const dir = makeWiki()
  writeWikiPage({ wikiDir: dir, page: "concepts/existing", body: "## Added\n\nMore.", mode: "append" })
  const page = read(dir, "concepts/existing.md")
  assert.match(page, /Body\./)
  assert.match(page, /## Added/)
})

test("linkFrom adds a backlink under ## Related and preserves frontmatter", () => {
  const dir = makeWiki()
  const before = read(dir, "concepts/existing.md")
  const result = writeWikiPage({
    wikiDir: dir,
    page: "concepts/linked",
    title: "Linked",
    tags: ["wiki"],
    sourceRefs: [],
    body: "Body.",
    linkFrom: ["concepts/existing"],
    today: "2026-12-23",
  })
  assert.equal(result.action, "created")
  assert.deepEqual(result.backlinks, [{ page: "concepts/existing", action: "linked" }])
  const related = read(dir, "concepts/existing.md")
  assert.match(related, /\n## Related\n\n- \[\[concepts\/linked\]\]\n$/)
  assert.ok(related.startsWith(before.slice(0, before.indexOf("# Existing"))))
  assert.match(related, /lastReviewed: 2026-01-02/)
})

test("linkFrom appends to an existing ## Related section and skips existing links", () => {
  const dir = makeWiki()
  const source = path.join(dir, "concepts", "existing.md")
  writeFileSync(
    source,
    `${read(dir, "concepts/existing.md").trimEnd()}\n\n## Related\n\n- [[concepts/other]]\n\n## Notes\n\nText.\n`,
    "utf8",
  )
  writeWikiPage({ wikiDir: dir, page: "concepts/other", title: "Other", body: "Body." })
  const first = writeWikiPage({
    wikiDir: dir,
    page: "concepts/linked",
    title: "Linked",
    body: "Body.",
    linkFrom: ["concepts/existing", "concepts/existing"],
  })
  assert.equal(first.backlinks.length, 1)
  const linked = read(dir, "concepts/existing.md")
  assert.match(linked, /## Related\n\n- \[\[concepts\/other\]\]\n- \[\[concepts\/linked\]\]\n\n## Notes/)
  assert.equal(linked.match(/\[\[concepts\/linked\]\]/g)?.length, 1)

  const again = writeWikiPage({
    wikiDir: dir,
    page: "concepts/linked",
    body: "Updated.",
    linkFrom: ["concepts/existing"],
  })
  assert.deepEqual(again.backlinks, [{ page: "concepts/existing", action: "already-linked" }])
  assert.equal(read(dir, "concepts/existing.md"), linked)
})

test("linkFrom validates target pages atomically and dryRun writes nothing", () => {
  const dir = makeWiki()
  const beforeExisting = read(dir, "concepts/existing.md")
  const beforeIndex = read(dir, "index.md")
  assert.throws(
    () => writeWikiPage({ wikiDir: dir, page: "concepts/new", title: "New", body: "Body.", linkFrom: ["concepts/missing"] }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "not-found",
  )
  assert.throws(() => read(dir, "concepts/new.md"))
  assert.equal(read(dir, "concepts/existing.md"), beforeExisting)
  assert.equal(read(dir, "index.md"), beforeIndex)

  assert.throws(
    () => writeWikiPage({ wikiDir: dir, page: "concepts/new", title: "New", body: "Body.", linkFrom: ["concepts/new"] }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "invalid-input",
  )
  assert.throws(
    () =>
      writeWikiPage({
        wikiDir: dir,
        page: "concepts/new",
        title: "New",
        body: "Body.",
        linkFrom: ["a", "b", "c", "d", "e", "f"],
      }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "invalid-input",
  )

  const dry = writeWikiPage({
    wikiDir: dir,
    page: "concepts/new",
    title: "New",
    body: "Body.",
    linkFrom: ["concepts/existing"],
    dryRun: true,
  })
  assert.equal(dry.dryRun, true)
  assert.deepEqual(dry.backlinks, [{ page: "concepts/existing", action: "linked" }])
  assert.equal(read(dir, "concepts/existing.md"), beforeExisting)
  assert.equal(read(dir, "index.md"), beforeIndex)
  assert.throws(() => read(dir, "concepts/new.md"))
})

test("linkFrom backlinks on an unchanged record are logged and repeated links are not", () => {
  const dir = makeWiki()
  writeWikiPage({
    wikiDir: dir,
    page: "concepts/target",
    title: "Target",
    summary: "Target summary.",
    body: "Target body.",
    today: "2026-12-23",
  })
  writeWikiPage({
    wikiDir: dir,
    page: "concepts/source",
    title: "Source",
    summary: "Source summary.",
    body: "Source body.",
    today: "2026-12-23",
  })
  const logsBefore = readLogEntries(dir).length

  const linked = writeWikiPage({
    wikiDir: dir,
    page: "concepts/target",
    mode: "update",
    linkFrom: ["concepts/source"],
    today: "2026-12-23",
  })
  assert.equal(linked.action, "unchanged")
  assert.equal(linked.log, "recorded")
  assert.ok(linked.logEntry)
  assert.deepEqual(linked.backlinks, [{ page: "concepts/source", action: "linked" }])
  assert.match(read(dir, "concepts/source.md"), /## Related\n\n- \[\[concepts\/target\]\]\n$/)
  assert.equal(readLogEntries(dir).length, logsBefore + 1)

  const again = writeWikiPage({
    wikiDir: dir,
    page: "concepts/target",
    mode: "update",
    linkFrom: ["concepts/source"],
    today: "2026-12-23",
  })
  assert.equal(again.action, "unchanged")
  assert.equal(again.log, "skipped")
  assert.equal(again.logEntry, undefined)
  assert.deepEqual(again.backlinks, [{ page: "concepts/source", action: "already-linked" }])
  assert.equal(readLogEntries(dir).length, logsBefore + 1)
})

test("writeWikiPage leaves legacy duplicate index entries untouched and warns about nothing", () => {
  const dir = makeWiki()
  const indexPath = path.join(dir, "index.md")
  writeFileSync(
    indexPath,
    `${read(dir, "index.md")}- [[wiki/concepts/existing]] - A stale duplicate.\n`,
    "utf8",
  )
  const before = read(dir, "index.md")
  const result = writeWikiPage({
    wikiDir: dir,
    page: "concepts/existing",
    body: "Body.",
    summary: "Existing page.",
    today: "2026-12-07",
  })
  assert.equal(result.warningKinds.duplicateIndexEntries, undefined)
  assert.equal(read(dir, "index.md"), before)
  assert.equal(before.match(/\[\[wiki\/concepts\/existing\]\]/g)?.length, 2)
})

test("renderLogEntry and createLogEntryFile produce one immutable heading with bullets", () => {
  const output = renderLogEntry({
    date: "2026-12-07",
    op: "fix",
    title: "A fix",
    details: ["First.", "Second."],
  })
  assert.match(output, /^## \[2026-12-07\] fix \| A fix\n/)
  assert.match(output, /- First\./)
  assert.match(output, /- Second\./)

  const dir = makeWiki()
  const file = createLogEntryFile(dir, {
    date: "2026-12-07",
    op: "fix",
    title: "A fix",
    details: ["First."],
    at: new Date("2026-12-07T10:11:12.000Z"),
  })
  assert.match(file.relativePath, /^log\/2026-12-07T10-11-12-000Z-fix-a-fix-[a-z0-9]+\.md$/)
  assert.equal(file.path, path.join(dir, ...file.relativePath.split("/")))
})

test("written pages parse with the expected frontmatter and no encoding damage", () => {
  const dir = makeWiki()
  writeWikiPage({ wikiDir: dir, page: "concepts/parsed", title: "Parsed", body: "Text." })
  const parsed = parseWikiPage(read(dir, "concepts/parsed.md"))
  assert.equal(parsed.frontmatter.title, "Parsed")
  assert.equal(parsed.replacementChars, 0)
  assert.ok(parsed.sections.some((section) => section.heading === "Parsed"))
})
