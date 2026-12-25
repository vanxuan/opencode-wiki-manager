import assert from "node:assert/strict"
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs"
import { tmpdir } from "node:os"
import { join } from "node:path"
import { test } from "node:test"
import plugin, { PLUGIN_VERSION, resolveWikiRole } from "../src/index.js"
import type {
  CommandDefinition,
  PluginContext,
  SessionContextInput,
  SessionPromptRequest,
  ToolInfo,
} from "../src/context.js"

interface Harness {
  ctx: PluginContext
  readonly tools: ToolInfo[]
  readonly commands: CommandDefinition[]
  readonly promptCalls: SessionPromptRequest[]
  contextHook?: (input: SessionContextInput) => Promise<void> | void
  sessionHookDisposed: number
  toolTransformDisposed: boolean
  commandTransformDisposed: boolean
}

function harness(
  input: {
    directory?: string
    canonical?: string
    options?: Record<string, unknown>
    getSession?: (input: { sessionID: string }) => Promise<{ parentID?: string } | undefined>
  } = {},
): Harness {
  const directory = input.directory ?? "/project"
  const canonical = input.canonical ?? "/project"
  const tools: ToolInfo[] = []
  const commands: CommandDefinition[] = []
  const promptCalls: SessionPromptRequest[] = []

  const h: Harness = {
    ctx: undefined as unknown as PluginContext,
    tools,
    commands,
    promptCalls,
    sessionHookDisposed: 0,
    toolTransformDisposed: false,
    commandTransformDisposed: false,
  }

  const ctx: PluginContext = {
    options: { logLevel: "silent", ...input.options },
    location: {
      directory,
      project: { id: "proj_1", canonical },
    },
    session: {
      async prompt(request) {
        promptCalls.push(request)
      },
      ...(input.getSession ? { get: input.getSession } : {}),
      async hook(name, callback) {
        assert.equal(name, "context")
        h.contextHook = callback
        return {
          async dispose() {
            h.sessionHookDisposed += 1
          },
        }
      },
    },
    tool: {
      async transform(callback) {
        callback({
          add(tool) {
            tools.push(tool)
          },
        })
        return {
          async dispose() {
            h.toolTransformDisposed = true
          },
        }
      },
    },
    command: {
      async transform(callback) {
        callback({
          add(definition) {
            commands.push(definition)
          },
        })
        return {
          async dispose() {
            h.commandTransformDisposed = true
          },
        }
      },
    },
  }

  h.ctx = ctx
  return h
}

async function setup(h: Harness): Promise<(() => Promise<void> | void) | void> {
  const run = plugin.setup as unknown as (
    ctx: PluginContext,
  ) => Promise<(() => Promise<void> | void) | void>
  return run(h.ctx)
}

async function waitForLog(
  file: string,
  predicate: (lines: Record<string, unknown>[]) => boolean,
): Promise<Record<string, unknown>[]> {
  let lines: Record<string, unknown>[] = []
  for (let attempt = 0; attempt < 100; attempt += 1) {
    if (existsSync(file)) {
      const raw = readFileSync(file, "utf-8")
      const parsed: Record<string, unknown>[] = []
      for (const line of raw.split("\n")) {
        if (!line) continue
        try {
          parsed.push(JSON.parse(line) as Record<string, unknown>)
        } catch {
          // A line can be mid-write; retry on the next pass.
        }
      }
      if (parsed.length > 0) {
        lines = parsed
        if (predicate(lines)) return lines
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
  return lines
}

test("plugin id is wiki-manager", () => {
  assert.equal(plugin.id, "wiki-manager")
})

test("a settings file from the canonical checkout overrides inline options", async () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-index-"))
  mkdirSync(join(root, ".opencode"), { recursive: true })
  writeFileSync(
    join(root, ".opencode", "wiki-manager.json"),
    JSON.stringify({ tools: false, role: "reader", logLevel: "silent" }),
  )

  const h = harness({
    directory: root,
    canonical: root,
    options: {
      tools: true,
    },
  })
  const cleanup = await setup(h)

  try {
    assert.equal(h.tools.length, 0)
    assert.equal(typeof h.contextHook, "function")
    assert.equal(h.commands.length, 1)

    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await h.contextHook?.(context)
    assert.match(context.system[0]?.text ?? "", /This session is \*\*read-only\*\*/)
  } finally {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test("a worktree reads the canonical per-member settings", async () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-index-"))
  const worktree = mkdtempSync(join(tmpdir(), "wiki-manager-worktree-"))
  mkdirSync(join(root, ".opencode"), { recursive: true })
  writeFileSync(
    join(root, ".opencode", "wiki-manager.json"),
    JSON.stringify({ tools: false, role: "reader", logLevel: "silent" }),
  )

  const h = harness({
    directory: worktree,
    canonical: root,
    options: {},
  })
  const cleanup = await setup(h)

  try {
    assert.equal(h.tools.length, 0)
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await h.contextHook?.(context)
    assert.match(context.system[0]?.text ?? "", /This session is \*\*read-only\*\*/)
  } finally {
    await cleanup?.()
    rmSync(worktree, { recursive: true, force: true })
    rmSync(root, { recursive: true, force: true })
  }
})

test("a missing settings file falls back to inline options", async () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-index-"))
  const h = harness({
    directory: root,
    canonical: root,
    options: { tools: false },
  })
  const cleanup = await setup(h)

  try {
    assert.equal(typeof cleanup, "function")
    assert.equal(h.tools.length, 0)
    assert.equal(h.commands.length, 1)
    assert.equal(typeof h.contextHook, "function")
  } finally {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test("resolveWikiRole uses a shared policy in the canonical checkout", () => {
  assert.equal(resolveWikiRole("auto", true), "shared")
  assert.equal(resolveWikiRole("auto", false), "isolated")
  assert.equal(resolveWikiRole("writer", false), "writer")
  assert.equal(resolveWikiRole("auto", true, true), "external")
  assert.equal(resolveWikiRole("auto", false, true), "external")
  assert.equal(resolveWikiRole("isolated", false, true), "external")
  assert.equal(resolveWikiRole("reader", false, true), "reader")
  assert.equal(resolveWikiRole("writer", false, true), "writer")
})

test("canonical setup registers the shared protocol, tools, and /wiki command", async () => {
  const h = harness()
  const cleanup = await setup(h)

  assert.equal(typeof cleanup, "function")
  assert.deepEqual(
    h.tools.map((tool) => tool.name),
    ["wiki_status", "wiki_graph", "wiki_lint", "wiki_search", "wiki_context", "wiki_log", "wiki_help", "wiki_ingest"],
  )
  assert.equal(h.commands.length, 1)
  assert.equal(h.commands[0]?.name, "wiki")

  const context: SessionContextInput = { sessionID: "ses_1", system: [] }
  await h.contextHook?.(context)
  assert.match(context.system[0]?.text ?? "", /Project wiki/)
  assert.match(context.system[0]?.text ?? "", /shared-checkout access/)
  assert.match(context.system[0]?.text ?? "", /`writer` tool/)
  assert.match(context.system[0]?.text ?? "", /Reserved roots:/)
  assert.match(context.system[0]?.text ?? "", /`canonical`/)

  await h.commands[0]?.execute({
    sessionID: "ses_1",
    prompt: { text: "status" },
    delivery: "queue",
  })
  assert.equal(h.promptCalls.length, 1)
  assert.match(h.promptCalls[0]?.text ?? "", /No wiki at `\.opencode\/wiki`/)
  assert.doesNotMatch(h.promptCalls[0]?.text ?? "", /cannot edit it/)

  await cleanup?.()
  assert.equal(h.sessionHookDisposed, 1)
  assert.equal(h.toolTransformDisposed, true)
  assert.equal(h.commandTransformDisposed, true)
})

test("debug logging records setup, context, and command summaries", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-log-"))
  const logFile = join(root, "debug.log")
  const h = harness({
    directory: root,
    canonical: root,
    options: { tools: false, logLevel: "debug", logFile },
  })
  const cleanup = await setup(h)
  t.after(async () => {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  })

  const context: SessionContextInput = { sessionID: "ses_1", system: [] }
  await h.contextHook?.(context)
  await h.contextHook?.(context)
  const other: SessionContextInput = { sessionID: "ses_2", system: [] }
  await h.contextHook?.(other)
  await h.commands[0]?.execute({
    sessionID: "ses_1",
    prompt: { text: "status" },
    delivery: "queue",
  })

  let lines: Record<string, unknown>[] = []
  for (let attempt = 0; attempt < 50; attempt += 1) {
    if (existsSync(logFile)) {
      const raw = readFileSync(logFile, "utf-8").trim()
      if (raw.includes('"message":"command"')) {
        const parsed = raw
          .split("\n")
          .filter((line) => line.length > 0)
          .map((line) => JSON.parse(line) as Record<string, unknown>)
        if (parsed.filter((line) => line.message === "context hook").length >= 2) {
          lines = parsed
          break
        }
      }
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }

  assert.ok(lines.some((line) => line.message === "resolved" && line.role === "shared"))
  const contextLines = lines.filter((line) => line.message === "context hook")
  assert.equal(contextLines.length, 2)
  assert.deepEqual(
    contextLines.map((line) => line.sessionID).sort(),
    ["ses_1", "ses_2"],
  )
  assert.ok(contextLines.every((line) => line.promptChars === contextLines[0]?.promptChars))
  assert.ok(lines.some((line) => line.message === "command" && line.action === "status"))
})

test("settings that configure logging are reported by the effective logger", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-settings-log-"))
  mkdirSync(join(root, ".opencode"), { recursive: true })
  const logFile = join(root, "debug.log")
  const settingsPath = join(root, ".opencode", "wiki-manager.json")
  writeFileSync(
    settingsPath,
    JSON.stringify({
      tools: false,
      logLevel: "debug",
      logFile,
      logMaxBytes: 5 * 1024 * 1024,
      logFindingIds: true,
    }),
  )

  const h = harness({ directory: root, canonical: root, options: {} })
  const cleanup = await setup(h)
  t.after(async () => {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  })

  const lines = await waitForLog(logFile, (all) =>
    all.some((line) => line.message === "resolved"),
  )
  const loaded = lines.find((line) => line.message === "project settings loaded")
  assert.ok(loaded)
  assert.equal(loaded.path, settingsPath)
  assert.ok(Array.isArray(loaded.keys))
  assert.ok(loaded.keys.includes("logFile"))
  assert.ok(loaded.keys.includes("logLevel"))

  const resolved = lines.find((line) => line.message === "resolved")
  assert.equal(resolved?.version, PLUGIN_VERSION)
  assert.deepEqual(resolved?.settings, { path: settingsPath, loaded: true })
})

test("a malformed settings file error reaches an inline-configured log file", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-settings-error-"))
  mkdirSync(join(root, ".opencode"), { recursive: true })
  const logFile = join(root, "debug.log")
  const settingsPath = join(root, ".opencode", "wiki-manager.json")
  writeFileSync(settingsPath, "{ not json")

  const h = harness({
    directory: root,
    canonical: root,
    options: { logLevel: "debug", logFile },
  })
  const cleanup = await setup(h)
  t.after(async () => {
    await cleanup?.()
    rmSync(root, { recursive: true, force: true })
  })

  const lines = await waitForLog(logFile, (all) =>
    all.some((line) => line.message === "project settings ignored"),
  )
  const error = lines.find((line) => line.message === "project settings ignored")
  assert.ok(error)
  assert.equal(error.path, settingsPath)
  assert.match(String(error.error), /invalid JSON/i)
})

test("cleanup logs a disabled event with registration count and lifetime", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-disabled-"))
  const logFile = join(root, "debug.log")
  const h = harness({
    directory: root,
    canonical: root,
    options: { logLevel: "debug", logFile },
  })
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const cleanup = await setup(h)
  await cleanup?.()

  const lines = await waitForLog(logFile, (all) =>
    all.some((line) => line.message === "disabled"),
  )
  const enabled = lines.find((line) => line.message === "enabled")
  const disabled = lines.find((line) => line.message === "disabled")
  assert.equal(enabled?.version, PLUGIN_VERSION)
  assert.equal(enabled?.isCanonical, true)
  assert.equal(typeof enabled?.durationMs, "number")
  assert.equal(typeof enabled?.setupId, "string")
  assert.equal(disabled?.version, PLUGIN_VERSION)
  assert.equal(disabled?.setupId, enabled?.setupId)
  assert.equal(disabled?.registrations, 10)
  assert.equal(typeof disabled?.lifetimeMs, "number")
  assert.equal(disabled?.reason, undefined)
})

test("a worktree gets the isolated policy and no writer-tool instruction", async () => {
  const h = harness({ directory: "/worktrees/x", canonical: "/project" })
  const cleanup = await setup(h)

  try {
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await h.contextHook?.(context)
    assert.match(context.system[0]?.text ?? "", /isolated Git worktree/)
    assert.match(context.system[0]?.text ?? "", /no `writer` tool/)
    assert.doesNotMatch(context.system[0]?.text ?? "", /call it with `action: "status"`/)

    await h.commands[0]?.execute({
      sessionID: "ses_1",
      prompt: { text: "seed" },
      delivery: "queue",
    })
    assert.match(h.promptCalls[0]?.text ?? "", /commit changes in the worktree/)
  } finally {
    await cleanup?.()
  }
})

test("an external wiki uses the shared external policy in a worktree", async () => {
  const h = harness({
    directory: "/worktrees/wiki-external",
    canonical: "/project",
    options: { directory: "/external/wiki" },
  })
  const cleanup = await setup(h)

  try {
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await h.contextHook?.(context)
    const text = context.system[0]?.text ?? ""
    assert.match(text, /shared external wiki/)
    assert.match(text, /is \*\*not isolated\*\*/)
    assert.match(text, /no one-writer lock/)
    assert.match(text, /external[\\/]wiki/)
    assert.doesNotMatch(text, /isolated Git worktree/)
    assert.doesNotMatch(text, /commit changes in the worktree/)

    await h.commands[0]?.execute({
      sessionID: "ses_1",
      prompt: { text: "seed" },
      delivery: "queue",
    })
    assert.match(h.promptCalls[0]?.text ?? "", /do not commit the external wiki/)
    assert.doesNotMatch(h.promptCalls[0]?.text ?? "", /commit changes in the worktree/)
  } finally {
    await cleanup?.()
  }
})

test("an explicit reader role stays read-only everywhere", async () => {
  const h = harness({ options: { role: "reader" } })
  const cleanup = await setup(h)

  try {
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await h.contextHook?.(context)
    assert.match(context.system[0]?.text ?? "", /This session is \*\*read-only\*\*/)
    assert.match(context.system[0]?.text ?? "", /call the `writer` tool/)

    await h.commands[0]?.execute({
      sessionID: "ses_1",
      prompt: { text: "seed" },
      delivery: "queue",
    })
    assert.match(h.promptCalls[0]?.text ?? "", /cannot edit it/)
    assert.match(h.promptCalls[0]?.text ?? "", /call the `writer` tool/)
  } finally {
    await cleanup?.()
  }
})

test("tools can be disabled without losing the protocol and command", async () => {
  const h = harness({ options: { tools: false } })
  const cleanup = await setup(h)

  try {
    assert.equal(h.tools.length, 0)
    assert.equal(typeof h.contextHook, "function")
    assert.equal(h.commands.length, 1)

    await h.commands[0]?.execute({
      sessionID: "ses_1",
      prompt: { text: "lint" },
      delivery: "queue",
    })
    assert.equal(h.promptCalls.length, 1)
    assert.match(h.promptCalls[0]?.text ?? "", /No wiki at `.*\.opencode[\\/]wiki`/)
  } finally {
    await cleanup?.()
  }
})

test("the prompt is compact for a missing wiki and for compact protocol sessions", async () => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-prompt-"))
  const wikiDir = join(root, ".opencode", "wiki")
  mkdirSync(wikiDir, { recursive: true })

  const compact = harness({ directory: root, canonical: root, options: { protocol: "compact" } })
  const compactCleanup = await setup(compact)
  try {
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await compact.contextHook?.(context)
    const text = context.system[0]?.text ?? ""
    assert.match(text, /Project wiki/)
    assert.doesNotMatch(text, /### Seed/)
    assert.ok(text.length < 2500, `compact prompt was ${text.length} chars`)
  } finally {
    await compactCleanup?.()
  }

  rmSync(wikiDir, { recursive: true, force: true })
  const missing = harness({ directory: root, canonical: root })
  const missingCleanup = await setup(missing)
  try {
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await missing.contextHook?.(context)
    const text = context.system[0]?.text ?? ""
    assert.match(text, /No project wiki exists/)
    assert.match(text, /Reserved roots:/)
    assert.ok(text.length < 1500, `missing prompt was ${text.length} chars`)
  } finally {
    await missingCleanup?.()
    rmSync(root, { recursive: true, force: true })
  }
})

test("injectSubagents: false skips child sessions when the host exposes parentID", async () => {
  const h = harness({
    options: { injectSubagents: false },
    getSession: async ({ sessionID }) =>
      sessionID === "ses_child" ? { parentID: "ses_root" } : undefined,
  })
  const cleanup = await setup(h)

  try {
    const child: SessionContextInput = { sessionID: "ses_child", system: [] }
    await h.contextHook?.(child)
    assert.equal(child.system.length, 0)

    const root: SessionContextInput = { sessionID: "ses_root", system: [] }
    await h.contextHook?.(root)
    assert.equal(root.system.length, 1)

    await h.contextHook?.(child)
    assert.equal(child.system.length, 0)
  } finally {
    await cleanup?.()
  }
})

test("a custom system prompt keeps the access rules", async () => {
  const h = harness({ options: { systemPrompt: "Custom protocol." } })
  const cleanup = await setup(h)

  try {
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await h.contextHook?.(context)
    assert.match(context.system[0]?.text ?? "", /^Custom protocol\./)
    assert.match(context.system[0]?.text ?? "", /shared-checkout access/)
  } finally {
    await cleanup?.()
  }
})

test("setup skips when disabled or the wiki directory would scan a checkout", async () => {
  const disabled = harness({ options: { enabled: false } })
  assert.equal(await setup(disabled), undefined)
  assert.equal(disabled.tools.length, 0)
  assert.equal(disabled.commands.length, 0)

  const unsafe = harness({ options: { directory: "." } })
  assert.equal(await setup(unsafe), undefined)
  assert.equal(unsafe.tools.length, 0)
  assert.equal(unsafe.commands.length, 0)
  assert.equal(unsafe.contextHook, undefined)

  const canonicalRoot = harness({
    directory: "/worktrees/wiki-check",
    canonical: "/project",
    options: { directory: "/project" },
  })
  assert.equal(await setup(canonicalRoot), undefined)
  assert.equal(canonicalRoot.tools.length, 0)
  assert.equal(canonicalRoot.commands.length, 0)
  assert.equal(canonicalRoot.contextHook, undefined)
})
