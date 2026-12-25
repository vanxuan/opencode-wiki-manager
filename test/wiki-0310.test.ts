import assert from "node:assert/strict"
import { spawnSync } from "node:child_process"
import { mkdtempSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { buildWikiBrief } from "../src/wiki/brief.js"
import { getWikiGraph } from "../src/wiki/graph.js"
import { createSourceResolver } from "../src/wiki/source-refs.js"
import { tokenizeWikiText } from "../src/wiki/search.js"
import { WikiWriteError, writeWikiPage } from "../src/wiki/write.js"

function makeWorkspace(): { base: string; workspace: string; wiki: string } {
  const base = mkdtempSync(path.join(tmpdir(), "wiki-0310-"))
  const workspace = path.join(base, "workspace")
  const wiki = path.join(workspace, ".opencode", "wiki")
  mkdirSync(path.join(wiki, "concepts"), { recursive: true })
  mkdirSync(path.join(workspace, "src"), { recursive: true })
  mkdirSync(path.join(base, "ecom-bff"), { recursive: true })
  mkdirSync(path.join(base, "magento", "app"), { recursive: true })
  writeFileSync(path.join(workspace, "src", "checkout.ts"), "export const checkout = 1\n")
  writeFileSync(path.join(base, "ecom-bff", "main.go"), "package main\n")
  writeFileSync(path.join(base, "magento", "app", "X.php"), "<?php\n")
  writeFileSync(path.join(wiki, "index.md"), "# Wiki index\n", "utf8")
  writeFileSync(path.join(wiki, "log.md"), "# Wiki log\n", "utf8")
  writeFileSync(
    path.join(wiki, "concepts", "checkout.md"),
    [
      "---",
      'title: "Checkout flow"',
      "tags: [checkout, payment]",
      'sourceRefs: ["workspace:src/checkout.ts"]',
      "lastReviewed: 2026-12-01",
      "---",
      "# Checkout flow",
      "",
      "## Rules",
      "",
      "Discounts apply before tax.",
      "",
      "## Notes",
      "",
      "Existing note.",
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(
    path.join(wiki, "concepts", "discount.md"),
    [
      "---",
      'title: "Discount rules"',
      "tags: [checkout, discount]",
      'sourceRefs: ["workspace:src/checkout.ts"]',
      "lastReviewed: 2026-12-01",
      "---",
      "# Discount rules",
      "",
      "Discounts are applied before tax.",
      "",
    ].join("\n"),
    "utf8",
  )
  return { base, workspace, wiki }
}

test("source roots list and suggest sibling checkouts", () => {
  const { base, workspace } = makeWorkspace()
  const resolver = createSourceResolver({ workspace, canonical: workspace })
  const roots = resolver.listRoots()
  assert.ok(roots.some((root) => root.name === "workspace" && root.dir === workspace))
  assert.ok(roots.some((root) => root.name === "ecom-bff" && root.source === "discovered"))
  assert.ok(roots.some((root) => root.name === "magento" && root.source === "discovered"))
  const suggested = resolver.suggestRoot("bff")
  const bff = suggested.find((item) => item.name === "ecom-bff")
  assert.ok(bff && bff.relative.replace(/\\/g, "/").endsWith("ecom-bff"))
  void base
})

test("missing logical root warning names a sibling checkout and strict mode rejects it", () => {
  const { base, workspace, wiki } = makeWorkspace()
  const resolver = createSourceResolver({ workspace, canonical: workspace })
  const result = writeWikiPage({
    wikiDir: wiki,
    page: "concepts/payment",
    title: "Payment link",
    sourceRefs: ["bff:main.go"],
    body: "Body.",
    resolver,
    knownPages: new Set(["concepts/checkout"]),
  })
  assert.equal(result.action, "created")
  assert.equal(result.warningKinds.unresolvedRoots, 1)
  const warning = result.warnings.find((line) => line.includes("bff:main.go")) ?? ""
  assert.match(warning, /root that is not available/)
  assert.match(warning, /Sibling checkout ".*ecom-bff" exists/)
  assert.match(warning, /sourceRoots\.bff/)
  assert.throws(
    () =>
      writeWikiPage({
        wikiDir: wiki,
        page: "concepts/payment2",
        title: "Payment link two",
        sourceRefs: ["bff:main.go"],
        body: "Body.",
        resolver,
        strictSourceRefs: true,
        knownPages: new Set(),
      }),
    (error: unknown) => error instanceof WikiWriteError && error.code === "missing-ref",
  )
  void base
})

test("strict sourceRefs rejects missing paths and warningKinds counts them", () => {
  const { workspace, wiki } = makeWorkspace()
  const resolver = createSourceResolver({ workspace, canonical: workspace })
  const result = writeWikiPage({
    wikiDir: wiki,
    page: "concepts/payment3",
    title: "Payment link three",
    sourceRefs: ["workspace:web/src/checkout.ts", "workspace:src/new-file.ts"],
    body: "Body.",
    resolver,
    knownPages: new Set(),
  })
  assert.equal(result.warningKinds.missingRefs, 2)
  assert.ok(result.warnings.some((line) => line.includes('Did you mean "workspace:src/checkout.ts"?')))
  assert.throws(
    () =>
      writeWikiPage({
        wikiDir: wiki,
        page: "concepts/payment3",
        title: "Payment link three",
        sourceRefs: ["workspace:web/src/checkout.ts"],
        body: "Body.",
        resolver,
        strictSourceRefs: true,
        knownPages: new Set(),
      }),
    /Strict sourceRefs/,
  )
})

test("appendTo inserts into the named section and duplicate append is unchanged", () => {
  const { workspace, wiki } = makeWorkspace()
  const first = writeWikiPage({
    wikiDir: wiki,
    page: "concepts/checkout",
    mode: "append",
    appendTo: "## Rules",
    body: "New rule: free shipping over 500k.",
    knownPages: new Set(["concepts/discount"]),
  })
  assert.equal(first.action, "appended")
  const content = readFileSync(path.join(wiki, "concepts", "checkout.md"), "utf8")
  assert.match(content, /Discounts apply before tax\.\n\nNew rule: free shipping over 500k\.\n\n## Notes/)
  assert.doesNotMatch(content, /Existing note\.[\s\S]*New rule/)
  const indexBefore = readFileSync(path.join(wiki, "index.md"), "utf8")
  const logBefore = readFileSync(path.join(wiki, "log.md"), "utf8")
  const duplicate = writeWikiPage({
    wikiDir: wiki,
    page: "concepts/checkout",
    mode: "append",
    appendTo: "## Rules",
    body: "New rule: free shipping over 500k.",
    knownPages: new Set(["concepts/discount"]),
  })
  assert.equal(duplicate.action, "unchanged")
  assert.equal(duplicate.warningKinds.duplicateAppend, 1)
  assert.equal(readFileSync(path.join(wiki, "index.md"), "utf8"), indexBefore)
  assert.equal(readFileSync(path.join(wiki, "log.md"), "utf8"), logBefore)
  assert.throws(
    () =>
      writeWikiPage({
        wikiDir: wiki,
        page: "concepts/checkout",
        mode: "append",
        appendTo: "## Missing",
        body: "x",
        knownPages: new Set(),
      }),
    (error: unknown) =>
      error instanceof WikiWriteError &&
      error.code === "invalid-input" &&
      /does not exist/.test(error.message) &&
      /Available sections: # Checkout flow, ## Rules, ## Notes/.test(error.message),
  )
  void workspace
})

test("ingest returns suggestedLinks from shared refs and tags", () => {
  const { workspace, wiki } = makeWorkspace()
  const result = writeWikiPage({
    wikiDir: wiki,
    page: "concepts/refunds",
    title: "Checkout refund flow",
    tags: ["checkout"],
    sourceRefs: ["workspace:src/checkout.ts"],
    body: "Body.",
    resolver: createSourceResolver({ workspace, canonical: workspace }),
    knownPages: new Set(["concepts/checkout", "concepts/discount"]),
  })
  const pages = result.suggestedLinks.map((link) => link.page)
  assert.ok(pages.includes("concepts/checkout"))
  assert.ok(pages.includes("concepts/discount"))
  assert.ok(result.suggestedLinks[0]!.why.length > 0)
  assert.equal(result.suggestedLinks.some((link) => link.page === "concepts/refunds"), false)
  assert.match(result.suggestedLinks.map((link) => link.why.join(" ")).join(" "), /shares sourceRef/)
})

test("brief falls back to path-term search for a missing path and shows shared-ref pages", async () => {
  const { workspace, wiki } = makeWorkspace()
  writeFileSync(
    path.join(wiki, "concepts", "tax.md"),
    [
      "---",
      'title: "Tax calculation"',
      "tags: [tax]",
      'sourceRefs: ["workspace:src/tax.ts"]',
      "lastReviewed: 2026-12-01",
      "---",
      "# Tax calculation",
      "",
      "Tax is computed per line item.",
      "",
    ].join("\n"),
    "utf8",
  )
  const brief = await buildWikiBrief({
    graph: getWikiGraph(wiki),
    displayDir: ".opencode/wiki",
    workspace,
    resolver: createSourceResolver({ workspace, canonical: workspace }),
    paths: ["src/tax-calculation.ts", "src/checkout.ts"],
    limit: 3,
    budgetTokens: 1500,
  })
  assert.ok(brief.missingPaths.includes("src/tax-calculation.ts"))
  assert.ok(brief.fallbackHits > 0, "expected fallback hits from path terms")
  assert.equal(brief.hits.length, 3)
  assert.match(brief.text, /Closest pages by path terms:.*concepts\/tax|Related by shared sourceRef:.*concepts\/discount.*workspace:src\/checkout\.ts/)
})

test("brief does not add fallback hits past the limit when initial hits already fill it", async () => {
  const { workspace, wiki } = makeWorkspace()
  writeFileSync(
    path.join(wiki, "concepts", "region.md"),
    [
      "---",
      'title: "Region stock"',
      "tags: [stock]",
      'sourceRefs: ["workspace:src/checkout.ts"]',
      "lastReviewed: 2026-12-01",
      "---",
      "# Region stock",
      "",
      "Region stock verification uses the cart quantity.",
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(
    path.join(wiki, "concepts", "supplier.md"),
    [
      "---",
      'title: "Supplier stock source"',
      "tags: [supplier]",
      'sourceRefs: ["workspace:src/supplier.ts"]',
      "lastReviewed: 2026-12-01",
      "---",
      "# Supplier stock source",
      "",
      "A missing supplier stock source reports quantity.",
      "",
    ].join("\n"),
    "utf8",
  )
  const brief = await buildWikiBrief({
    graph: getWikiGraph(wiki),
    displayDir: ".opencode/wiki",
    workspace,
    resolver: createSourceResolver({ workspace, canonical: workspace }),
    paths: ["src/missing-stock.ts"],
    query: "region stock verification cart",
    limit: 1,
    budgetTokens: 1500,
  })
  assert.equal(brief.hits.length, 1)
  assert.equal(brief.fallbackHits, 0)
  assert.doesNotMatch(brief.text, /missing path fallback/)
})

test("search tokenize folds Vietnamese diacritics", () => {
  assert.deepEqual(tokenizeWikiText("Trạng thái thanh toán đã đổi"), ["trang", "thai", "thanh", "toan", "da", "doi"])
  assert.deepEqual(tokenizeWikiText("Giống nhau, trừ điểm"), ["giong", "nhau", "tru", "diem"])
  assert.deepEqual(tokenizeWikiText("trang thai"), tokenizeWikiText("trạng thái"))
})

function git(cwd: string, args: string[]): string {
  const result = spawnSync("git", args, { cwd, encoding: "utf8" })
  if (result.status !== 0) throw new Error(`git ${args.join(" ")} failed: ${result.stderr}`)
  return result.stdout
}

test("lint suggests missing refs, unresolved roots, and reports git renames", async () => {
  const { base, workspace, wiki } = makeWorkspace()
  const repo = path.join(base, "own-repo")
  mkdirSync(path.join(repo, "src"), { recursive: true })
  writeFileSync(path.join(repo, "src", "old.ts"), "export const old = 1\n")
  git(repo, ["init", "-q"])
  git(repo, ["config", "user.email", "test@example.com"])
  git(repo, ["config", "user.name", "Test"])
  git(repo, ["add", "src/old.ts"])
  git(repo, ["commit", "-q", "-m", "add old"])
  git(repo, ["mv", "src/old.ts", "src/new.ts"])
  git(repo, ["commit", "-q", "-m", "rename old to new"])
  writeFileSync(
    path.join(wiki, "concepts", "renamed.md"),
    [
      "---",
      'title: "Renamed ref"',
      "tags: [test]",
      'sourceRefs: ["own-repo:src/old.ts", "workspace:web/src/checkout.ts"]',
      "lastReviewed: 2026-12-01",
      "---",
      "# Renamed ref",
      "",
      "Links to [[concepts/checkout]] and [[concepts/discount]].",
      "",
    ].join("\n"),
    "utf8",
  )
  writeFileSync(
    path.join(wiki, "concepts", "root.md"),
    [
      "---",
      'title: "Root test"',
      "tags: [test]",
      'sourceRefs: ["bff:main.go"]',
      "lastReviewed: 2026-12-01",
      "---",
      "# Root test",
      "",
      "Links to [[concepts/checkout]] and [[concepts/discount]].",
      "",
    ].join("\n"),
    "utf8",
  )
  const { lintWiki, formatLintReport } = await import("../src/wiki/lint.js")
  const report = await lintWiki(wiki, workspace, {
    canonical: workspace,
    sourceRoots: { "own-repo": repo },
  })
  const allRefs = report.staleness.pages.flatMap((page) => page.refs)
  const missingCheckout = allRefs.find((ref) => ref.ref === "workspace:web/src/checkout.ts")
  assert.equal(missingCheckout?.state, "missing")
  assert.equal(missingCheckout?.suggestion, "workspace:src/checkout.ts")
  const renamed = allRefs.find((ref) => ref.ref === "own-repo:src/old.ts")
  assert.equal(renamed?.state, "missing")
  assert.equal(renamed?.renamedTo, "own-repo:src/new.ts")
  const unresolved = allRefs.find((ref) => ref.ref === "bff:main.go")
  assert.equal(unresolved?.state, "unresolved")
  assert.match(unresolved?.suggestion ?? "", /Sibling checkout ".*ecom-bff" exists/)
  assert.ok(report.nearDuplicates.some((group) => group.includes("concepts/checkout") && group.includes("concepts/discount")))
  const text = formatLintReport(report)
  assert.match(text, /renamed to own-repo:src\/new\.ts/)
  assert.match(text, /workspace:src\/checkout\.ts/)
  assert.match(text, /Sibling checkout ".*ecom-bff" exists/)
  assert.match(text, /Near-duplicate pages/)
  const focused = await lintWiki(wiki, workspace, { canonical: workspace, sourceRoots: { "own-repo": repo }, page: "concepts/checkout" })
  assert.match(formatLintReport(focused), /This is a focused lint, not a full-wiki result/)
})
