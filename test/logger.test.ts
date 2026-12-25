import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileLogger, flushLogs, withContext } from "../src/logger.js"
import type { Logger } from "../src/types.js"
import { withDebug, type WikiToolsConfig } from "../src/tools/common.js"

test("file logger merges context, emits valid JSONL, and rotates", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-logger-"))
  const logFile = path.join(root, "debug.log")
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const logger = withContext(fileLogger("debug", logFile, 600), {
    workspace: "/project",
    role: "shared",
    setupId: "setup-1",
  })
  for (let index = 0; index < 40; index += 1) {
    logger.debug(`line ${index}`, { index, padding: "x".repeat(80) })
  }
  await flushLogs()

  assert.ok(existsSync(logFile))
  assert.ok(existsSync(`${logFile}.1`), "expected a rotated file")

  for (const file of [logFile, `${logFile}.1`]) {
    const raw = readFileSync(file, "utf8").trim()
    assert.ok(raw.length > 0, `${file} was empty`)
    for (const line of raw.split("\n")) {
      const parsed = JSON.parse(line) as Record<string, unknown>
      assert.equal(parsed.workspace, "/project")
      assert.equal(parsed.role, "shared")
      assert.equal(parsed.setupId, "setup-1")
      assert.equal(typeof parsed.pid, "number")
      assert.match(String(parsed.ts), /^\d{4}-\d{2}-\d{2}T/)
    }
  }
})

test("the debug wrapper logs a bounded errorMessage for tool error results", async () => {
  const events: { level: string; message: string; details?: Record<string, unknown> }[] = []
  const logger: Logger = {
    debug: (message, details) => events.push({ level: "debug", message, details }),
    info: (message, details) => events.push({ level: "info", message, details }),
    warn: (message, details) => events.push({ level: "warn", message, details }),
    error: (message, details) => events.push({ level: "error", message, details }),
  }
  const config = { wikiDir: "", workspace: "", displayDir: "", maxPages: 10, logger } as WikiToolsConfig
  const tool = withDebug(config, {
    name: "wiki_ingest",
    description: "Fails softly.",
    input: { type: "object", properties: {} },
    async execute() {
      return {
        content: `Section "Gotchas" does not exist in "concepts/email-repayment-link". ${"x".repeat(400)}`,
        metadata: { error: true, code: "invalid-input" },
      }
    },
  })

  await tool.execute({}, { sessionID: "ses_test" })
  assert.equal(events.length, 1)
  const details = events[0]?.details ?? {}
  assert.equal(details.error, true)
  assert.equal(details.code, "invalid-input")
  assert.match(String(details.errorMessage), /Section "Gotchas" does not exist/)
  assert.ok(String(details.errorMessage).length <= 180)
})

test("the debug wrapper reports thrown tool failures as warnings", async () => {
  const events: { level: string; message: string; details?: Record<string, unknown> }[] = []
  const logger: Logger = {
    debug: (message, details) => events.push({ level: "debug", message, details }),
    info: (message, details) => events.push({ level: "info", message, details }),
    warn: (message, details) => events.push({ level: "warn", message, details }),
    error: (message, details) => events.push({ level: "error", message, details }),
  }
  const config = { wikiDir: "", workspace: "", displayDir: "", maxPages: 10, logger } as WikiToolsConfig
  const tool = withDebug(config, {
    name: "boom",
    description: "Fails on purpose.",
    input: { type: "object", properties: {} },
    async execute() {
      throw new Error("kaboom")
    },
  })

  await assert.rejects(tool.execute({}, { sessionID: "ses_test" }), /kaboom/)
  assert.equal(events.length, 1)
  assert.equal(events[0]?.level, "warn")
  assert.equal(events[0]?.message, "tool failed")
  assert.match(String(events[0]?.details?.error), /kaboom/)
})
