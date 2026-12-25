import assert from "node:assert/strict"
import { test } from "node:test"
import { DEFAULT_OPTIONS, parseOptions } from "../src/options.js"

test("parseOptions returns defaults for absent or malformed input", () => {
  assert.deepEqual(parseOptions(undefined), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions(null), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions([]), DEFAULT_OPTIONS)
  assert.deepEqual(parseOptions("nope"), DEFAULT_OPTIONS)
})

test("parseOptions keeps valid values", () => {
  const parsed = parseOptions({
    enabled: false,
    directory: "  docs/wiki  ",
    tools: false,
    maxPages: 120,
    systemPrompt: "  Custom protocol.  ",
    role: "reader",
    logLevel: "debug",
    logFile: " /tmp/wiki-manager.log ",
  })

  assert.deepEqual(parsed, {
    enabled: false,
    directory: "docs/wiki",
    tools: false,
    maxPages: 120,
    systemPrompt: "Custom protocol.",
    role: "reader",
    protocol: "minimal",
    writes: "auto",
    contextBudgetTokens: 1500,
    injectSubagents: true,
    injectDigest: true,
    captureNudge: false,
    logLevel: "debug",
    logFindingIds: false,
    logFile: "/tmp/wiki-manager.log",
  })
})

test("parseOptions falls back field by field on invalid values", () => {
  const parsed = parseOptions({
    enabled: "yes",
    directory: "   ",
    tools: 1,
    maxPages: 0,
    systemPrompt: 42,
    role: "sometimes",
    logLevel: "verbose",
    logFile: 5,
  })

  assert.equal(parsed.enabled, DEFAULT_OPTIONS.enabled)
  assert.equal(parsed.directory, DEFAULT_OPTIONS.directory)
  assert.equal(parsed.tools, DEFAULT_OPTIONS.tools)
  assert.equal(parsed.maxPages, DEFAULT_OPTIONS.maxPages)
  assert.equal(parsed.role, DEFAULT_OPTIONS.role)
  assert.equal(parsed.logLevel, DEFAULT_OPTIONS.logLevel)
  assert.equal(parsed.systemPrompt, undefined)
  assert.equal(parsed.logFile, undefined)
})

test("parseOptions accepts every role and bounds maxPages", () => {
  for (const role of ["auto", "writer", "reader", "isolated"] as const) {
    assert.equal(parseOptions({ role }).role, role)
  }
  assert.equal(parseOptions({ maxPages: 10_000 }).maxPages, 10_000)
  assert.equal(parseOptions({ maxPages: 10_001 }).maxPages, DEFAULT_OPTIONS.maxPages)
})

test("parseOptions omits empty optional fields", () => {
  const parsed = parseOptions({ systemPrompt: "  ", logFile: "" })
  assert.equal("systemPrompt" in parsed, false)
  assert.equal("logFile" in parsed, false)
})

test("parseOptions ignores the removed settingsFile option", () => {
  const parsed = parseOptions({ settingsFile: ".opencode/wiki-manager.json" })
  assert.equal("settingsFile" in parsed, false)
})

test("parseOptions validates logical sourceRoots", () => {
  const parsed = parseOptions({
    sourceRoots: {
      workspace: "  .  ",
      "auto-worktrees": "../opencode-auto-worktrees",
      "bad:name": "x",
      "file.ts": "y",
      "": "z",
      empty: "  ",
    },
  })

  assert.deepEqual(parsed.sourceRoots, {
    workspace: ".",
    "auto-worktrees": "../opencode-auto-worktrees",
  })
  assert.equal("sourceRoots" in parseOptions({ sourceRoots: {} }), false)
  assert.equal("sourceRoots" in parseOptions({ sourceRoots: "nope" }), false)
})

test("parseOptions validates protocol, write mode, and context budget", () => {
  const parsed = parseOptions({ protocol: "minimal", writes: "off", contextBudgetTokens: 3000 })
  assert.equal(parsed.protocol, "minimal")
  assert.equal(parsed.writes, "off")
  assert.equal(parsed.contextBudgetTokens, 3000)

  const invalid = parseOptions({ protocol: "tiny", writes: "sometimes", contextBudgetTokens: 50 })
  assert.equal(invalid.protocol, DEFAULT_OPTIONS.protocol)
  assert.equal(invalid.writes, DEFAULT_OPTIONS.writes)
  assert.equal(invalid.contextBudgetTokens, DEFAULT_OPTIONS.contextBudgetTokens)
  assert.equal(parseOptions({ contextBudgetTokens: 8001 }).contextBudgetTokens, DEFAULT_OPTIONS.contextBudgetTokens)
})

test("parseOptions validates protocol, subagent injection, and log bounds", () => {
  const parsed = parseOptions({
    protocol: "compact",
    injectSubagents: false,
    logFindingIds: true,
    logMaxBytes: 4096,
  })
  assert.equal(parsed.protocol, "compact")
  assert.equal(parsed.injectSubagents, false)
  assert.equal(parsed.logFindingIds, true)
  assert.equal(parsed.logMaxBytes, 4096)

  const invalid = parseOptions({
    protocol: "tiny",
    injectSubagents: "no",
    logFindingIds: 1,
    logMaxBytes: 0,
  })
  assert.equal(invalid.protocol, DEFAULT_OPTIONS.protocol)
  assert.equal(invalid.injectSubagents, DEFAULT_OPTIONS.injectSubagents)
  assert.equal(invalid.logFindingIds, DEFAULT_OPTIONS.logFindingIds)
  assert.equal("logMaxBytes" in invalid, false)
})
