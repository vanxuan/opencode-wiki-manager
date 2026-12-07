import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { compareWikiContent, pageSetDrift } from "../src/wiki/sync.js"

function page(dir: string, id: string, body: string): void {
  const target = path.join(dir, `${id}.md`)
  mkdirSync(path.dirname(target), { recursive: true })
  writeFileSync(
    target,
    `---\ntitle: ${id}\ntags: [wiki]\nsourceRefs: []\nlastReviewed: 2026-12-01\n---\n# ${id}\n\n${body}\n`,
    "utf8",
  )
}

function makeWiki(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wiki-sync-"))
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "index.md"), "# Wiki index\n", "utf8")
  writeFileSync(path.join(dir, "log.md"), "# Wiki log\n", "utf8")
  return dir
}

test("content comparison reports same, diverged, and one-sided pages", () => {
  const local = makeWiki()
  const canonical = makeWiki()
  page(local, "concepts/same", "Same.")
  page(canonical, "concepts/same", "Same.")
  page(local, "concepts/changed", "Local.")
  page(canonical, "concepts/changed", "Canonical.")
  page(local, "concepts/local", "Only local.")
  page(canonical, "concepts/canonical", "Only canonical.")

  const result = compareWikiContent(local, canonical)
  assert.equal(result.enabled, true)
  assert.equal(result.same, 1)
  assert.deepEqual(result.diverged, ["concepts/changed"])
  assert.deepEqual(result.localOnly, ["concepts/local"])
  assert.deepEqual(result.canonicalOnly, ["concepts/canonical"])
})

test("content comparison is disabled for the canonical checkout", () => {
  const dir = makeWiki()
  page(dir, "concepts/a", "A.")
  const result = compareWikiContent(dir, dir)
  assert.equal(result.enabled, false)
  assert.equal(result.reason, "The current checkout is canonical.")
})

test("page-set drift counts only content pages", () => {
  const local = makeWiki()
  const canonical = makeWiki()
  page(local, "concepts/a", "A.")
  page(canonical, "concepts/a", "A.")
  page(canonical, "concepts/b", "B.")
  assert.deepEqual(pageSetDrift(local, canonical), { localOnly: 0, canonicalOnly: 1 })
  assert.equal(pageSetDrift(local, local), undefined)
})
