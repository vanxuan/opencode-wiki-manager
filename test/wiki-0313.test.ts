import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { getWikiGraph } from "../src/wiki/graph.js"
import { createSourceResolver } from "../src/wiki/source-refs.js"
import { searchWiki } from "../src/wiki/search.js"

function page(
  dir: string,
  relative: string,
  title: string,
  body: string,
  sourceRefs: string[] = [],
  tags: string[] = [],
): void {
  const refs = sourceRefs.length > 0 ? sourceRefs.map((ref) => `"${ref}"`).join(", ") : ""
  const content = [
    "---",
    `title: "${title}"`,
    `tags: [${tags.join(", ")}]`,
    `sourceRefs: [${refs}]`,
    "lastReviewed: 2026-12-01",
    "---",
    `# ${title}`,
    "",
    body,
    "",
  ].join("\n")
  writeFileSync(path.join(dir, relative), content, "utf8")
}

function makeWiki(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wiki-search-0313-"))
  mkdirSync(path.join(dir, "concepts"), { recursive: true })
  writeFileSync(path.join(dir, "index.md"), "# Wiki index\n", "utf8")
  writeFileSync(path.join(dir, "log.md"), "# Wiki log\n", "utf8")
  page(dir, "concepts/cookie.md", "Cookie consent config", "## Overview\n\nCookie banner reads consent from the store config.", ["workspace:src/cookie.ts"], ["cookie", "consent"])
  page(dir, "concepts/cookie-only.md", "Cookie region", "## Overview\n\nCookie handling for the selected region.", ["workspace:src/region.ts"], ["region"])
  page(dir, "concepts/only-consent.md", "Consent audit", "## Overview\n\nThe audit records user consent history.", ["workspace:src/audit.ts"], ["audit"])
  page(dir, "concepts/wishlist.md", "Wishlist service", "## Overview\n\nWishlist service calls the BFF.", ["workspace:bff/internal/app/wishlist/service.go"])
  page(dir, "concepts/orders.md", "Orders service", "## Overview\n\nOrders service calls Magento.", ["workspace:web/src/orders/service.go"])
  page(dir, "concepts/billing.md", "Billing service", "## Overview\n\nBilling service posts invoices.", ["workspace:web/src/billing/service.go"])
  page(dir, "concepts/unique.md", "Unique widget", "## Overview\n\nOnly one page has this widget.", ["workspace:web/src/other/UniqueWidget.tsx"])
  page(dir, "concepts/payment-a.md", "Payment A", "## Overview\n\nPayment notes.", ["workspace:src/payment-a.ts"])
  page(dir, "concepts/payment-b.md", "Payment B", "## Overview\n\nPayment notes.", ["workspace:src/payment-b.ts"])
  page(
    dir,
    "concepts/needle.md",
    "Needle guide",
    [
      "## Long common section",
      "",
      Array.from({ length: 60 }, () => "payment").join(" "),
      "",
      "## Rare section",
      "",
      `${"payment ".repeat(45)}zzraretoken final note.`,
      "",
    ].join("\n"),
    ["workspace:src/needle.ts"],
    ["needle"],
  )
  page(dir, "concepts/dup-a.md", "Shared checkout", "## Overview\n\nShared checkout alpha flow.", ["workspace:src/shared.ts"])
  page(dir, "concepts/dup-b.md", "Shared checkout", "## Overview\n\nShared checkout beta flow.", ["workspace:src/shared.ts"])
  page(dir, "concepts/ticket.md", "Other widget", "## Overview\n\nThis mentions SWA-214 only.", ["workspace:src/ticket.ts"])
  return dir
}

function context(dir: string) {
  return {
    resolver: createSourceResolver({ workspace: dir, canonical: dir }),
    workspace: dir,
  }
}

test("multi-term search drops pages with too little query coverage", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { query: "cookie consent" }, context(dir))
  assert.deepEqual(result.hits.map((hit) => hit.page), ["concepts/cookie"])
  assert.ok(result.hits[0]!.why.some((why) => why.includes("term cookie consent (2/2)")))

  const ticket = searchWiki(graph, { query: "SWA-999" }, context(dir))
  assert.equal(ticket.hits.length, 0)
})

test("weak lexical tail matches are removed relative to the best match", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { query: "needle rare payment" }, context(dir))
  assert.equal(result.hits[0]?.page, "concepts/needle")
  assert.equal(result.hits.some((hit) => hit.page === "concepts/payment-a"), false)
})

test("multi-segment paths match suffixes instead of generic basenames", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)

  const suffix = searchWiki(
    graph,
    { paths: ["internal/app/wishlist/service.go"] },
    { resolver: context(dir).resolver, workspace: dir },
  )
  assert.deepEqual(suffix.hits.map((hit) => hit.page), ["concepts/wishlist"])
  assert.ok(suffix.hits[0]!.why.some((why) => why.includes("source path suffix")))

  // A unique basename still works when the directory prefix differs.
  const unique = searchWiki(
    graph,
    { paths: ["src/other-place/UniqueWidget.tsx"] },
    context(dir),
  )
  assert.deepEqual(unique.hits.map((hit) => hit.page), ["concepts/unique"])
  assert.ok(unique.hits[0]!.why.some((why) => why.includes("source basename")))
})

test("rare query terms choose the section and anchor the snippet", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { query: "payment zzraretoken" }, context(dir))
  const hit = result.hits.find((item) => item.page === "concepts/needle")
  assert.ok(hit)
  assert.equal(hit.section, "Rare section")
  assert.match(hit.snippet, /zzraretoken/)
  assert.ok(hit.snippet.length <= 300)
})

test("near-duplicate sourceRef pages are diversified below their first owner", () => {
  const dir = makeWiki()
  const graph = getWikiGraph(dir)
  const result = searchWiki(graph, { query: "shared checkout" }, context(dir))
  assert.equal(result.hits[0]?.page, "concepts/dup-a")
  const duplicate = result.hits.find((hit) => hit.page === "concepts/dup-b")
  assert.ok(duplicate)
  assert.ok(duplicate.why.some((why) => why.includes("near-duplicate sourceRefs of concepts/dup-a")))
})
