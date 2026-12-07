import assert from "node:assert/strict"
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { fileLogger, flushLogs, withContext } from "../src/logger.js"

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
