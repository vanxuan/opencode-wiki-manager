import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import { silentLogger } from "../src/logger.js"
import { readProjectSettings, resolveProjectOptions } from "../src/settings.js"
import type { Logger } from "../src/types.js"

function captureLogger(): {
  logger: Logger
  events: { message: string; details?: Record<string, unknown> }[]
  errors: { message: string; details?: Record<string, unknown> }[]
} {
  const events: { message: string; details?: Record<string, unknown> }[] = []
  const errors: { message: string; details?: Record<string, unknown> }[] = []
  return {
    events,
    errors,
    logger: {
      debug(message, details) {
        events.push({ message, ...(details ? { details } : {}) })
      },
      info() {},
      warn() {},
      error(message, details) {
        errors.push({ message, ...(details ? { details } : {}) })
      },
    },
  }
}

function fixture(settings?: string): string {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-settings-"))
  if (settings !== undefined) {
    const dir = join(root, ".opencode")
    mkdirSync(dir, { recursive: true })
    writeFileSync(join(dir, "wiki-manager.json"), settings)
  }
  return root
}

test("inline options apply when the canonical settings file is absent", async (t) => {
  const root = fixture()
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions(
    { logLevel: "debug", tools: false, maxPages: 100 },
    root,
    silentLogger,
  )

  assert.equal(options.logLevel, "debug")
  assert.equal(options.tools, false)
  assert.equal(options.maxPages, 100)
  assert.equal("settingsFile" in options, false)
})

test("settings are read from .opencode in the canonical checkout and layered over inline options", async (t) => {
  const root = fixture(
    JSON.stringify({
      directory: "docs/wiki",
      tools: false,
      role: "reader",
    }),
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions(
    { logLevel: "debug", maxPages: 100 },
    root,
    silentLogger,
  )

  assert.equal(options.directory, "docs/wiki")
  assert.equal(options.tools, false)
  assert.equal(options.role, "reader")
  assert.equal(options.maxPages, 100)
  assert.equal(options.logLevel, "debug")
})

test("a valid settings file emits a debug summary", async (t) => {
  const root = fixture(JSON.stringify({ directory: "docs/wiki", maxPages: 100 }))
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const { logger, events } = captureLogger()
  const options = await resolveProjectOptions({}, root, logger)

  assert.equal(options.directory, "docs/wiki")
  const loaded = events.find((event) => event.message === "project settings loaded")
  assert.equal(loaded?.details?.path, join(root, ".opencode", "wiki-manager.json"))
  assert.deepEqual(loaded?.details?.keys, ["directory", "maxPages"])
})

test("an invalid settings file is logged and ignored", async (t) => {
  for (const contents of ["{ not json", '"nope"']) {
    const root = fixture(contents)
    t.after(() => rmSync(root, { recursive: true, force: true }))

    const options = await resolveProjectOptions({ logLevel: "debug" }, root, silentLogger)

    assert.equal(options.logLevel, "debug")
  }
})

test("a malformed settings file reports the path and parse error", async (t) => {
  const root = fixture("{ not json")
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const { logger, errors } = captureLogger()
  const options = await resolveProjectOptions({ logLevel: "debug" }, root, logger)

  assert.equal(options.logLevel, "debug")
  assert.equal(errors.length, 1)
  assert.equal(errors[0]?.message, "project settings ignored")
  assert.equal(errors[0]?.details?.path, join(root, ".opencode", "wiki-manager.json"))
  assert.match(String(errors[0]?.details?.error), /invalid JSON/i)
})

test("readProjectSettings exposes the parsed value or the failure", async (t) => {
  const validRoot = fixture(JSON.stringify({ logLevel: "info", tools: false }))
  const invalidRoot = fixture("[]")
  t.after(() => {
    rmSync(validRoot, { recursive: true, force: true })
    rmSync(invalidRoot, { recursive: true, force: true })
  })

  const valid = await readProjectSettings(validRoot)
  assert.equal(valid.path, join(validRoot, ".opencode", "wiki-manager.json"))
  assert.deepEqual(valid.value, { logLevel: "info", tools: false })
  assert.equal(valid.error, undefined)

  const invalid = await readProjectSettings(invalidRoot)
  assert.equal(invalid.value, undefined)
  assert.match(invalid.error ?? "", /JSON object/)
})

test("a sibling local settings file is ignored", async (t) => {
  const root = fixture(
    JSON.stringify({
      directory: "docs/wiki",
      tools: false,
      role: "reader",
      maxPages: 100,
    }),
  )
  writeFileSync(
    join(root, ".opencode", "wiki-manager.local.json"),
    JSON.stringify({
      tools: true,
      role: "writer",
      maxPages: 200,
    }),
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const options = await resolveProjectOptions(
    {
      directory: "inline/wiki",
      maxPages: 50,
    },
    root,
    silentLogger,
  )

  assert.equal(options.directory, "docs/wiki")
  assert.equal(options.tools, false)
  assert.equal(options.role, "reader")
  assert.equal(options.maxPages, 100)
})
