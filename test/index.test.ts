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
  SessionIdleInput,
  SessionPromptRequest,
  ToolExecuteAfterInput,
  ToolInfo,
} from "../src/context.js"

interface SyntheticCall {
  sessionID: string
  text: string
  description?: string
  delivery?: string
}

// Test harness hooks are invoked with arbitrary structural inputs.
// eslint-disable-next-line @typescript-eslint/no-explicit-any
type HookCallback = (input: any) => Promise<void> | void

interface StorageLike {
  get(key: string): Promise<unknown>
  set(key: string, value: unknown): Promise<void>
}

interface Harness {
  ctx: PluginContext
  readonly tools: ToolInfo[]
  readonly commands: CommandDefinition[]
  readonly promptCalls: SessionPromptRequest[]
  readonly syntheticCalls: SyntheticCall[]
  readonly hooks: Record<string, HookCallback>
  readonly toolHooks: Record<string, HookCallback>
  readonly storageValues: Map<string, unknown>
  contextHook?: (input: SessionContextInput) => Promise<void> | void
  sessionHookDisposed: number
  toolHookDisposed: number
  toolTransformDisposed: boolean
  commandTransformDisposed: boolean
}

function harness(
  input: {
    directory?: string
    canonical?: string
    options?: Record<string, unknown>
    getSession?: (input: { sessionID: string }) => Promise<{ parentID?: string } | undefined>
    omitToolHook?: boolean
    rejectIdleHook?: boolean
  } = {},
): Harness {
  const directory = input.directory ?? "/project"
  const canonical = input.canonical ?? "/project"
  const tools: ToolInfo[] = []
  const commands: CommandDefinition[] = []
  const promptCalls: SessionPromptRequest[] = []
  const syntheticCalls: SyntheticCall[] = []
  const hooks: Record<string, HookCallback> = {}
  const toolHooks: Record<string, HookCallback> = {}
  const storageValues = new Map<string, unknown>()
  const storage: StorageLike = {
    async get(key) {
      return storageValues.get(key)
    },
    async set(key, value) {
      storageValues.set(key, JSON.parse(JSON.stringify(value)) as unknown)
    },
  }

  const h: Harness = {
    ctx: undefined as unknown as PluginContext,
    tools,
    commands,
    promptCalls,
    syntheticCalls,
    hooks,
    toolHooks,
    storageValues,
    sessionHookDisposed: 0,
    toolHookDisposed: 0,
    toolTransformDisposed: false,
    commandTransformDisposed: false,
  }

  const ctx = {
    options: { logLevel: "silent", ...input.options },
    storage,
    location: {
      directory,
      project: { id: "proj_1", canonical },
    },
    session: {
      async prompt(request: SessionPromptRequest) {
        promptCalls.push(request)
      },
      async synthetic(request: SyntheticCall) {
        syntheticCalls.push(request)
      },
      ...(input.getSession ? { get: input.getSession } : {}),
      async hook(name: string, callback: HookCallback) {
        if (name !== "context" && input.rejectIdleHook) {
          throw new Error(`unsupported session hook: ${name}`)
        }
        hooks[name] = callback
        if (name === "context") {
          h.contextHook = callback as unknown as (event: SessionContextInput) => Promise<void> | void
        }
        return {
          async dispose() {
            h.sessionHookDisposed += 1
          },
        }
      },
    },
    tool: {
      ...(input.omitToolHook
        ? {}
        : {
            async hook(name: string, callback: HookCallback) {
              toolHooks[name] = callback
              return {
                async dispose() {
                  h.toolHookDisposed += 1
                },
              }
            },
          }),
      async transform(callback: (editor: { add(tool: ToolInfo): void }) => void) {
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
      async transform(callback: (editor: { add(definition: CommandDefinition): void }) => void) {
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
  } as unknown as PluginContext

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
    ["wiki_status", "wiki_graph", "wiki_lint", "wiki_search", "wiki_context", "wiki_log", "wiki_help", "wiki_ingest", "wiki_delete"],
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
  assert.equal(disabled?.registrations, 11)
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

test("context hook injects an always-on wiki digest and injectDigest: false omits it", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-digest-"))
  const wiki = join(root, ".opencode", "wiki")
  mkdirSync(join(wiki, "concepts"), { recursive: true })
  writeFileSync(join(wiki, "index.md"), "# Wiki index\n\n- [[concepts/a]] - Alpha page.\n", "utf8")
  writeFileSync(
    join(wiki, "log.md"),
    "# Wiki log\n\n## [2026-12-25] feat | digest test heading\n",
    "utf8",
  )
  writeFileSync(
    join(wiki, "concepts", "a.md"),
    "---\ntitle: Alpha\ntags: [wiki]\nsourceRefs: []\nlastReviewed: 2026-12-25\n---\n# Alpha\n\nBody.\n",
    "utf8",
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const on = harness({ directory: root, canonical: root, options: { tools: false } })
  const onCleanup = await setup(on)
  try {
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await on.contextHook?.(context)
    const text = context.system[0]?.text ?? ""
    assert.match(text, /## Wiki digest/)
    assert.match(text, /1 content page/)
    assert.match(text, /digest test heading/)
    assert.match(text, /concepts\/a/)
    const second: SessionContextInput = { sessionID: "ses_1", system: [] }
    await on.contextHook?.(second)
    assert.equal(second.system[0]?.text, text, "digest must be stable within a setup")
  } finally {
    await onCleanup?.()
  }

  const off = harness({
    directory: root,
    canonical: root,
    options: { tools: false, injectDigest: false },
  })
  const offCleanup = await setup(off)
  try {
    const context: SessionContextInput = { sessionID: "ses_1", system: [] }
    await off.contextHook?.(context)
    assert.doesNotMatch(context.system[0]?.text ?? "", /## Wiki digest/)
  } finally {
    await offCleanup?.()
  }
})

test("capture nudge admits one synthetic reminder after edits without wiki_ingest", async () => {
  const h = harness({ options: { captureNudge: true } })
  const cleanup = await setup(h)

  const after = h.toolHooks["execute.after"]
  const idle = h.hooks["experimental.idle"]
  assert.equal(typeof after, "function")
  assert.equal(typeof idle, "function")
  if (!after || !idle) return

  await after({ tool: "edit", sessionID: "ses_edit", status: "completed", input: {} })
  await idle({ sessionID: "ses_edit", background: [] })
  assert.equal(h.syntheticCalls.length, 1)
  assert.equal(h.syntheticCalls[0]?.sessionID, "ses_edit")
  assert.match(h.syntheticCalls[0]?.text ?? "", /wiki_ingest/)
  assert.match(h.syntheticCalls[0]?.text ?? "", /sourceRefs/)

  // A second idle does not repeat the nudge.
  await idle({ sessionID: "ses_edit", background: [] })
  assert.equal(h.syntheticCalls.length, 1)

  // A completed wiki_ingest suppresses the nudge.
  await after({ tool: "edit", sessionID: "ses_captured", status: "completed", input: {} })
  await after({
    tool: "wiki_ingest",
    sessionID: "ses_captured",
    status: "completed",
    result: { metadata: { page: "concepts/x" } },
  })
  await idle({ sessionID: "ses_captured", background: [] })
  assert.equal(h.syntheticCalls.length, 1)

  // Sessions without edits are not nudged.
  await idle({ sessionID: "ses_readonly", background: [] })
  assert.equal(h.syntheticCalls.length, 1)

  // Pending background work defers the nudge without consuming it.
  await after({ tool: "shell", sessionID: "ses_busy", status: "completed", input: {} })
  await idle({ sessionID: "ses_busy", background: [{ kind: "shell" }] })
  assert.equal(h.syntheticCalls.length, 1)
  await idle({ sessionID: "ses_busy", background: [] })
  assert.equal(h.syntheticCalls.length, 2)
  assert.equal(h.syntheticCalls[1]?.sessionID, "ses_busy")

  // Failed edits do not count as work.
  await after({ tool: "edit", sessionID: "ses_failed", status: "error", error: { message: "no" } })
  await idle({ sessionID: "ses_failed", background: [] })
  assert.equal(h.syntheticCalls.length, 2)

  await cleanup?.()
  assert.equal(h.sessionHookDisposed, 2, "context and idle hooks are disposed")
  assert.equal(h.toolHookDisposed, 1)
})

test("captureNudge is off by default and setup tolerates hosts without the hooks", async () => {
  const plain = harness({ options: {} })
  const plainCleanup = await setup(plain)
  assert.equal(plain.hooks["experimental.idle"], undefined)
  assert.equal(plain.toolHooks["execute.after"], undefined)
  await plainCleanup?.()

  const unsupported = harness({
    options: { captureNudge: true },
    omitToolHook: true,
    rejectIdleHook: true,
  })
  const cleanup = await setup(unsupported)
  assert.equal(typeof cleanup, "function")
  await cleanup?.()
})

test("/wiki sync computes content drift and submits merge guidance", async () => {
  const base = mkdtempSync(join(tmpdir(), "wiki-manager-sync-"))
  const localRoot = join(base, "worktree")
  const canonicalRoot = join(base, "canonical")
  const make = (root: string, bodyB: string) => {
    const wiki = join(root, ".opencode", "wiki")
    mkdirSync(join(wiki, "concepts"), { recursive: true })
    writeFileSync(join(wiki, "index.md"), "# Wiki index\n", "utf8")
    writeFileSync(join(wiki, "log.md"), "# Wiki log\n", "utf8")
    writeFileSync(
      join(wiki, "concepts", "a.md"),
      "---\ntitle: A\ntags: [wiki]\nsourceRefs: []\nlastReviewed: 2026-12-25\n---\n# A\n\nSame.\n",
      "utf8",
    )
    writeFileSync(
      join(wiki, "concepts", "b.md"),
      `---\ntitle: B\ntags: [wiki]\nsourceRefs: []\nlastReviewed: 2026-12-25\n---\n# B\n\n${bodyB}\n`,
      "utf8",
    )
  }
  make(localRoot, "Local version.")
  make(canonicalRoot, "Canonical version.")

  const h = harness({ directory: localRoot, canonical: canonicalRoot, options: { tools: false } })
  const cleanup = await setup(h)
  try {
    await h.commands[0]?.execute({
      sessionID: "ses_1",
      prompt: { text: "sync" },
      delivery: "queue",
    })
    assert.equal(h.promptCalls.length, 1)
    const text = h.promptCalls[0]?.text ?? ""
    assert.match(text, /1 same \| 0 local-only \| 0 canonical-only \| 1 diverged/)
    assert.match(text, /git add \.opencode\/wiki/)
    assert.match(text, /cherry-pick/)
    assert.match(text, /wiki_lint/)
  } finally {
    await cleanup?.()
    rmSync(base, { recursive: true, force: true })
  }
})

test("wiki_context coverage gaps reach plugin storage and wiki_status reports them", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "wiki-manager-coverage-"))
  const wiki = join(root, ".opencode", "wiki")
  mkdirSync(join(wiki, "concepts"), { recursive: true })
  writeFileSync(join(wiki, "index.md"), "# Wiki index\n", "utf8")
  writeFileSync(join(wiki, "log.md"), "# Wiki log\n", "utf8")
  writeFileSync(
    join(wiki, "concepts", "a.md"),
    "---\ntitle: A\ntags: [wiki]\nsourceRefs: []\nlastReviewed: 2026-12-25\n---\n# A\n\nAlpha.\n",
    "utf8",
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const h = harness({
    directory: root,
    canonical: root,
    options: { role: "isolated", tools: true, writes: "auto" },
  })
  const cleanup = await setup(h)
  try {
    const contextTool = h.tools.find((tool) => tool.name === "wiki_context")
    const statusTool = h.tools.find((tool) => tool.name === "wiki_status")
    assert.ok(contextTool && statusTool)
    if (!contextTool || !statusTool) return
    await contextTool.execute({ paths: ["src/uncovered.ts"], query: "alpha" }, { sessionID: "ses_1" })
    const status = (await statusTool.execute({}, { sessionID: "ses_1" })) as {
      content: string
      metadata?: Record<string, unknown>
    }
    assert.equal(status.metadata?.coverageBacklog, 1)
    assert.match(status.content, /Coverage backlog/)
    assert.match(status.content, /src\/uncovered\.ts/)
    assert.ok(h.storageValues.size > 0, "coverage backlog should persist in plugin storage")
  } finally {
    await cleanup?.()
  }
})
