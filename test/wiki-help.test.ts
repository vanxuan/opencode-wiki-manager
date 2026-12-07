import assert from "node:assert/strict"
import test from "node:test"
import { buildWikiHelp } from "../src/wiki/help.js"
import { buildWikiSystemPrompt } from "../src/wiki/prompt.js"

const input = {
  displayDir: ".opencode/wiki",
  role: "isolated" as const,
  tools: true,
  roots: [],
  protocol: "minimal" as const,
}

test("overview names the recall, capture, and health loop", () => {
  const text = buildWikiHelp("overview", input)
  assert.match(text, /wiki_context/)
  assert.match(text, /wiki_ingest/)
  assert.match(text, /wiki_lint/)
})

test("protocol returns the full seed/lint workflow", () => {
  const text = buildWikiHelp("protocol", input)
  assert.match(text, /Seed/)
  assert.match(text, /Lint/)
  assert.ok(text.length > buildWikiHelp("overview", input).length)
})

test("search and ingest topics explain fields and safety", () => {
  assert.match(buildWikiHelp("search", input), /sourceRefs/)
  const ingest = buildWikiHelp("ingest", input)
  assert.match(ingest, /sourceRefs/)
  assert.match(ingest, /expectedRev/)
  assert.match(ingest, /dryRun/)
})

test("worktree and roles topics explain drift and write policy", () => {
  assert.match(buildWikiHelp("worktree", input), /compare/)
  assert.match(buildWikiHelp("roles", input), /reader/)
})

test("the minimal prompt is small and agent-first", () => {
  const text = buildWikiSystemPrompt(input)
  assert.ok(text.length <= 1200, `minimal prompt was ${text.length} chars`)
  assert.match(text, /wiki_context/)
  assert.match(text, /wiki_ingest/)
  assert.match(text, /wiki_help/)
})

test("the full prompt keeps the detailed workflow", () => {
  const text = buildWikiSystemPrompt({ ...input, protocol: "full" })
  assert.match(text, /Seed/)
  assert.match(text, /Lint/)
  assert.ok(text.length > buildWikiSystemPrompt(input).length)
})
