import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { getWikiGraph } from "../src/wiki/graph.js"
import { createSourceResolver } from "../src/wiki/source-refs.js"
import { searchWiki, tokenizeWikiText } from "../src/wiki/search.js"

function makeWiki(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wiki-search-"))
  mkdirSync(path.join(dir, "concepts"), { recursive: true })
  mkdirSync(path.join(dir, "entities"), { recursive: true })
  const page = (relative: string, content: string) => writeFileSync(path.join(dir, relative), content, "utf8")
  page("index.md", "# Wiki index\n\n- [[wiki/concepts/checkout]] - Checkout.\n- [[wiki/concepts/lint]] - Lint.\n")
  page("log.md", "# Wiki log\n\n## [2026-12-01] note | Checkout change\n")
  page(
    "concepts/checkout.md",
    [
      "---",
      "title: Checkout flow",
      "tags: [wiki, checkout]",
      "sourceRefs: [workspace:src/checkout.ts]",
      "lastReviewed: 2026-12-01",
      "---",
      "# Checkout flow",
      "",
      "## Overview",
      "",
      "The checkout request is assembled here.",
      "",
      "## Gotcha: stale totals",
      "",
      "Cached totals can be stale after a discount change.",
      "",
    ].join("\n"),
  )
  page(
    "concepts/lint.md",
    [
      "---",
      "title: Lint guide",
      "tags: [wiki, tooling]",
      "sourceRefs: [workspace:src/wiki/lint.ts]",
      "lastReviewed: 2026-11-20",
      "---",
      "# Lint guide",
      "",
      "## Details",
      "",
      "Run the deterministic health report.",
      "",
    ].join("\n"),
  )
  page(
    "concepts/notes.md",
    [
      "---",
      "title: Notes",
      "tags: [wiki]",
      "sourceRefs: [workspace:src/notes.ts]",
      "lastReviewed: 2026-09-01",
      "---",
      "# Notes",
      "",
      "## Details",
      "",
      "A uniquenote checkout detail appears only in this body.",
      "",
    ].join("\n"),
  )
  page(
    "entities/checkout.md",
    [
      "---",
      "title: Checkout entity",
      "tags: [wiki, entity]",
      "sourceRefs: [workspace:src/checkout-model.ts]",
      "lastReviewed: 2026-10-01",
      "---",
      "# Checkout entity",
      "",
      "## Fields",
      "",
      "A checkout has totals and discounts.",
      "",
    ].join("\n"),
  )
  return dir
}

function context(dir: string) {
  return {
    resolver: createSourceResolver({ workspace: dir, canonical: dir }),
    workspace: dir,
  }
}

test("tokenizer splits camelCase and drops stopwords", () => {
  assert.deepEqual(tokenizeWikiText("The checkoutModel and stale totals"), ["checkout", "model", "stale", "totals"])
})

test("a title match outranks a body-only match", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { query: "checkout" }, context(dir))
  assert.equal(result.hits[0]?.page, "concepts/checkout")
  const notes = result.hits.find((hit) => hit.page === "concepts/notes")
  assert.ok(notes)
  assert.ok(result.hits[0]!.score > notes.score)
})

test("an exact source path outranks an unrelated prose match", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { query: "checkout", paths: ["src/wiki/lint.ts"] }, context(dir))
  assert.equal(result.hits[0]?.page, "concepts/lint")
  assert.ok(result.hits[0]!.why.some((why) => why.includes("source path")))
})

test("tags are an AND filter and add a tag reason", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { tags: ["wiki", "tooling"] }, context(dir))
  assert.deepEqual(result.hits.map((hit) => hit.page), ["concepts/lint"])
  assert.ok(result.hits[0]!.why.some((why) => why.includes("tag wiki+tooling")))
})

test("index.md and log.md are never content results", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { query: "checkout" }, context(dir))
  assert.equal(result.hits.some((hit) => hit.page === "index" || hit.page === "log"), false)
})

test("catalog mode lists content pages and is stable", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { limit: 2 }, context(dir))
  assert.equal(result.catalog, true)
  assert.equal(result.hits.length, 2)
  assert.equal(new Set(result.hits.map((hit) => hit.page)).size, 2)
  assert.ok(result.hits.every((hit) => hit.why.includes("catalog")))
})

test("a hit includes a bounded snippet, refs, review date, and revision", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { query: "discount" }, context(dir))
  const hit = result.hits[0]!
  assert.ok(hit.snippet.length <= 300)
  assert.ok(hit.sourceRefs.length > 0)
  assert.match(hit.lastReviewed ?? "", /^\d{4}-\d{2}-\d{2}$/)
  assert.match(hit.rev, /^[0-9a-f]{12}$/)
})

test("a page revision changes when content changes", () => {
  const dir = makeWiki()
  const first = searchWiki(getWikiGraph(dir), { query: "uniquenote" }, context(dir)).hits[0]!.rev
  writeFileSync(path.join(dir, "concepts/notes.md"), readFileSync(path.join(dir, "concepts/notes.md"), "utf8") + "\nMore.\n", "utf8")
  const second = searchWiki(getWikiGraph(dir), { query: "uniquenote" }, context(dir)).hits[0]!.rev
  assert.notEqual(first, second)
})
