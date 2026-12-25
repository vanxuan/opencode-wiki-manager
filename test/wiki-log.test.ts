import assert from "node:assert/strict"
import { mkdtempSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import * as path from "node:path"
import test from "node:test"
import { logTool } from "../src/tools/write.js"
import type { WikiToolsConfig } from "../src/tools/common.js"

function makeWiki(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "wiki-log-"))
  mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(dir, "log.md"), "# Wiki log\n\n## [2026-12-01] fix | Old fix\n- Fixed one.\n", "utf8")
  return dir
}

async function call(tool: ReturnType<typeof logTool>, input: Record<string, unknown>) {
  return await tool.execute(input, { sessionID: "ses_1" }) as { content: string }
}

function config(dir: string): WikiToolsConfig {
  return {
    wikiDir: dir,
    workspace: dir,
    displayDir: ".opencode/wiki",
    maxPages: 100,
    role: "isolated",
    writes: "auto",
  }
}

test("recent returns the last entries and filters by query or op", async () => {
  const dir = makeWiki()
  const tool = logTool(config(dir))
  const result = await call(tool, { action: "recent" })
  assert.match(result.content, /Old fix/)
  assert.match(result.content, /Fixed one/)

  const filtered = await call(tool, { action: "recent", query: "nothing" })
  assert.match(filtered.content, /No matching log entries/)
})

test("append writes one immutable entry file and recent sees it without touching legacy log.md", async () => {
  const dir = makeWiki()
  const legacyBefore = readFileSync(path.join(dir, "log.md"), "utf8")
  const tool = logTool(config(dir))
  const result = await call(tool, { action: "append", op: "fix", title: "New fix", details: ["Changed two."] })
  assert.match(result.content, /New fix/)
  assert.equal(readFileSync(path.join(dir, "log.md"), "utf8"), legacyBefore)

  const entries = readdirSync(path.join(dir, "log")).filter((name) => name.endsWith(".md"))
  assert.equal(entries.length, 1)
  const entryText = readFileSync(path.join(dir, "log", entries[0]!), "utf8")
  assert.match(entryText, /## \[\d{4}-\d{2}-\d{2}\] fix \| New fix/)
  assert.match(entryText, /- Changed two\./)

  const recent = await call(tool, { action: "recent", limit: 1 })
  assert.match(recent.content, /New fix/)
  assert.doesNotMatch(recent.content, /Old fix/)
})

test("readers can read the log but not append", async () => {
  const dir = makeWiki()
  const tool = logTool({ ...config(dir), role: "reader" })
  const recent = await call(tool, { action: "recent" })
  assert.match(recent.content, /Old fix/)
  const append = await call(tool, { action: "append", title: "Nope" })
  assert.match(append.content, /read-only/)
})

test("append is refused when writes are off", async () => {
  const dir = makeWiki()
  const tool = logTool({ ...config(dir), writes: "off" })
  const append = await call(tool, { action: "append", title: "Nope" })
  assert.match(append.content, /disabled/)
})
