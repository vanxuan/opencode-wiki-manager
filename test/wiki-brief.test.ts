import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { buildWikiBrief } from "../src/wiki/brief.js"
import { getWikiGraph } from "../src/wiki/graph.js"
import { createSourceResolver } from "../src/wiki/source-refs.js"

function makeWiki(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wiki-brief-"))
  mkdirSync(path.join(dir, "concepts"), { recursive: true })
  writeFileSync(path.join(dir, "index.md"), "# Wiki index\n\n- [[wiki/concepts/checkout]] - Checkout.\n- [[wiki/concepts/discount]] - Discount.\n", "utf8")
  writeFileSync(path.join(dir, "log.md"), "# Wiki log\n", "utf8")
  writeFileSync(
    path.join(dir, "concepts/checkout.md"),
    [
      "---",
      "title: Checkout flow",
      "tags: [wiki]",
      "sourceRefs: [workspace:src/checkout.ts]",
      "lastReviewed: 2026-12-01",
      "---",
      "# Checkout flow",
      "",
      "## Overview",
      "",
      "How the checkout request is assembled.",
      "",
      "## Gotcha: stale totals",
      "",
      "Cached totals can be stale after a discount change.",
      "",
      "## Related",
      "",
      "See [[concepts/discount]].",
      "",
    ].join("\n"),
  )
  writeFileSync(
    path.join(dir, "concepts/discount.md"),
    [
      "---",
      "title: Discount rules",
      "tags: [wiki]",
      "sourceRefs: [workspace:src/discount.ts]",
      "lastReviewed: 2026-11-01",
      "---",
      "# Discount rules",
      "",
      "## Rules",
      "",
      "Discounts are applied before tax.",
      "",
    ].join("\n"),
  )
  return dir
}

function input(dir: string) {
  return {
    graph: getWikiGraph(dir),
    displayDir: ".opencode/wiki",
    workspace: dir,
    resolver: createSourceResolver({ workspace: dir, canonical: dir }),
  }
}

test("a path-first brief returns the page, a gotcha section, and coverage gaps", async () => {
  const dir = makeWiki()
  const brief = await buildWikiBrief({
    ...input(dir),
    paths: ["src/checkout.ts", "src/missing.ts"],
    query: "stale totals",
    budgetTokens: 1500,
  })

  assert.match(brief.text, /Checkout flow/)
  assert.match(brief.text, /Gotcha: stale totals/)
  assert.match(brief.text, /src\/missing\.ts/)
  assert.match(brief.text, /wiki_ingest/)
  assert.deepEqual(brief.missingPaths, ["src/missing.ts"])
})

test("related pages come from graph edges without duplicates", async () => {
  const dir = makeWiki()
  const brief = await buildWikiBrief({ ...input(dir), paths: ["src/checkout.ts"], limit: 1 })
  assert.match(brief.text, /Related:.*concepts\/discount/)
})

test("a brief respects its budget while keeping the header and top title", async () => {
  const dir = makeWiki()
  const brief = await buildWikiBrief({ ...input(dir), query: "checkout discount totals", budgetTokens: 250 })
  assert.match(brief.text, /## Wiki brief/)
  assert.match(brief.text, /Checkout flow/)
  assert.ok(brief.tokens <= 300, `tokens was ${brief.tokens}`)
})

test("freshness none does not add a git freshness line", async () => {
  const dir = makeWiki()
  const brief = await buildWikiBrief({ ...input(dir), paths: ["src/checkout.ts"], freshness: "none" })
  assert.doesNotMatch(brief.text, /Freshness:/)
  assert.equal(brief.freshness, "none")
  assert.equal(brief.freshMs, undefined)
})

test("no match explains capture rather than dumping pages", async () => {
  const dir = makeWiki()
  const brief = await buildWikiBrief({ ...input(dir), query: "quantum entanglement" })
  assert.match(brief.text, /No page matched/)
  assert.doesNotMatch(brief.text, /Discount rules/)
})
