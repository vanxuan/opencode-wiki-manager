import assert from "node:assert/strict"
import { execFileSync } from "node:child_process"
import { mkdirSync, mkdtempSync, rmSync, utimesSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { buildWikiGraph } from "../src/wiki/graph.js"
import {
  GIT_WALK_CACHE_VERSION,
  clearGitCache,
  createGitWalkCache,
  getFileTouchTimestamps,
  gitWalkCacheKey,
  type GitWalkCacheEntry,
} from "../src/wiki/git.js"
import { lintWiki } from "../src/wiki/lint.js"
import { computeStaleness, formatPageStaleness, stalenessCounts } from "../src/wiki/staleness.js"

function git(args: string[], cwd: string, date?: string): void {
  const env: NodeJS.ProcessEnv = { ...process.env }
  if (date) {
    env.GIT_AUTHOR_DATE = date
    env.GIT_COMMITTER_DATE = date
  }
  execFileSync("git", args, {
    cwd,
    stdio: ["ignore", "pipe", "ignore"],
    env,
    windowsHide: true,
    timeout: 15_000,
  })
}

function memoryStorage() {
  const values = new Map<string, unknown>()
  return {
    values,
    async get(key: string): Promise<unknown> {
      return values.get(key)
    },
    async set(key: string, value: unknown): Promise<void> {
      values.set(key, value)
    },
    async remove(key: string): Promise<void> {
      values.delete(key)
    },
  }
}

function pageFile(options: {
  title: string
  refs: string[]
  reviewed?: string
  links?: string[]
}): string {
  const lines = ["---", `title: ${options.title}`, "tags: [t]", `sourceRefs: [${options.refs.join(", ")}]`]
  if (options.reviewed) lines.push(`lastReviewed: ${options.reviewed}`)
  lines.push("---", "", ...(options.links ?? []).map((link) => `- ${link}`))
  return lines.join("\n")
}

interface Fixture {
  root: string
  wikiDir: string
}

function makeRepo(): Fixture | null {
  let root = ""
  try {
    root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-stale-"))
    git(["init"], root)
    git(["config", "user.email", "test@example.invalid"], root)
    git(["config", "user.name", "test"], root)
    git(["config", "commit.gpgsign", "false"], root)
  } catch {
    try {
      if (root) rmSync(root, { recursive: true, force: true })
    } catch {
      // best effort
    }
    return null
  }

  const wikiDir = path.join(root, ".opencode", "wiki")
  mkdirSync(path.join(root, "src"), { recursive: true })
  mkdirSync(path.join(wikiDir, "entities"), { recursive: true })
  writeFileSync(path.join(root, "src", "stale.ts"), "export const a = 1\n")
  writeFileSync(path.join(root, "src", "fresh.ts"), "export const f = 1\n")
  writeFileSync(path.join(root, "src", "dirty.ts"), "export const d = 1\n")
  writeFileSync(path.join(root, "src", "quiet-dirty.ts"), "export const q = 1\n")
  writeFileSync(path.join(root, "AGENTS.md"), "# agents\n")
  mkdirSync(path.join(root, "packages", "foo"), { recursive: true })
  writeFileSync(path.join(root, "packages", "foo", "README.md"), "# package foo\n")

  const links = ["[[entities/stale]]", "[[entities/fresh]]", "[[entities/gone]]", "[[entities/dirty]]", "[[entities/noreview]]"]
  writeFileSync(
    path.join(wikiDir, "index.md"),
    pageFile({ title: "Index", refs: [], reviewed: "2026-11-15", links }),
  )
  writeFileSync(
    path.join(wikiDir, "log.md"),
    pageFile({ title: "Log", refs: [], reviewed: "2026-11-15" }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "stale.md"),
    pageFile({ title: "Stale", refs: ["src/stale.ts"], reviewed: "2025-11-01", links: ["[[entities/fresh]]"] }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "fresh.md"),
    pageFile({ title: "Fresh", refs: ["src/fresh.ts"], reviewed: "2025-05-05", links: ["[[entities/fresh]]"] }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "gone.md"),
    pageFile({ title: "Gone", refs: ["src/gone.ts"], reviewed: "2025-05-05", links: ["[[entities/fresh]]"] }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "dirty.md"),
    pageFile({ title: "Dirty", refs: ["src/dirty.ts"], reviewed: "2025-05-05", links: ["[[entities/fresh]]"] }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "quiet-dirty.md"),
    pageFile({
      title: "Quiet dirty",
      refs: ["src/quiet-dirty.ts"],
      reviewed: "2025-05-05",
      links: ["[[entities/fresh]]"],
    }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "untracked.md"),
    pageFile({
      title: "Untracked",
      refs: ["src/untracked.ts"],
      reviewed: "2025-05-05",
      links: ["[[entities/fresh]]"],
    }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "low.md"),
    pageFile({ title: "Low", refs: ["AGENTS.md"], reviewed: "2020-01-01", links: ["[[entities/fresh]]"] }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "nested-readme.md"),
    pageFile({
      title: "Nested README",
      refs: ["packages/foo/README.md"],
      reviewed: "2020-01-01",
      links: ["[[entities/fresh]]"],
    }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "url.md"),
    pageFile({
      title: "Url",
      refs: ["https://example.com/spec.md"],
      reviewed: "2020-01-01",
      links: ["[[entities/fresh]]"],
    }),
  )
  writeFileSync(
    path.join(wikiDir, "entities", "noreview.md"),
    pageFile({ title: "NoReview", refs: ["src/fresh.ts"], links: ["[[entities/fresh]]"] }),
  )

  git(["add", "."], root)
  git(["commit", "-m", "initial"], root, "2025-05-05T10:00:00Z")
  writeFileSync(path.join(root, "src", "stale.ts"), "export const a = 2\n")
  writeFileSync(path.join(root, "AGENTS.md"), "# agents v2\n")
  writeFileSync(path.join(root, "packages", "foo", "README.md"), "# package foo v2\n")
  git(["add", "src/stale.ts", "AGENTS.md", "packages/foo/README.md"], root)
  git(["commit", "-m", "touch stale + agents"], root, "2026-11-15T10:00:00Z")
  writeFileSync(path.join(root, "src", "dirty.ts"), "export const d = 99\n")
  // Content differs from HEAD, but an old mtime must not trigger a dirty
  // verdict: the working-tree scan is skipped when the ref predates the review.
  writeFileSync(path.join(root, "src", "quiet-dirty.ts"), "export const q = 99\n")
  utimesSync(
    path.join(root, "src", "quiet-dirty.ts"),
    new Date("2020-01-01T00:00:00Z"),
    new Date("2020-01-01T00:00:00Z"),
  )
  // Created after the commit: an untracked ref newer than the review is dirty.
  writeFileSync(path.join(root, "src", "untracked.ts"), "export const u = 1\n")

  return { root, wikiDir }
}

test("staleness walks the repository that owns an external absolute ref", async (t) => {
  const workspace = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-ext-"))
  const external = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-src-ext-"))
  try {
    git(["init"], external)
    git(["config", "user.email", "test@example.invalid"], external)
    git(["config", "user.name", "test"], external)
    git(["config", "commit.gpgsign", "false"], external)

    const source = path.join(external, "src", "external.ts")
    mkdirSync(path.dirname(source), { recursive: true })
    writeFileSync(source, "export const value = 1\n")
    git(["add", "."], external)
    git(["commit", "-m", "external source"], external, "2026-11-15T10:00:00Z")

    const wikiDir = path.join(workspace, ".opencode", "wiki")
    mkdirSync(wikiDir, { recursive: true })
    writeFileSync(
      path.join(wikiDir, "external.md"),
      pageFile({ title: "External", refs: [source], reviewed: "2025-01-01" }),
    )

    const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
    const result = await computeStaleness(graph, workspace, {
      nowMs: Date.parse("2026-11-17T12:00:00Z"),
    })
    assert.equal(result.pages[0]?.state, "stale")
    assert.equal(result.pages[0]?.refs[0]?.state, "changed")
    assert.ok(
      result.pages[0]?.refs[0]?.touchedAt &&
        result.pages[0]!.refs[0]!.touchedAt! >= Date.parse("2026-11-15T00:00:00Z") / 1000,
    )
  } finally {
    rmSync(workspace, { recursive: true, force: true })
    rmSync(external, { recursive: true, force: true })
  }
})

test("staleness uses the nested repository that owns a ref", async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-nested-"))
  const workspace = path.join(base, "workspace")
  const nested = path.join(workspace, "nested")
  const wikiDir = path.join(workspace, ".opencode", "wiki")
  mkdirSync(path.join(nested, "src"), { recursive: true })
  mkdirSync(wikiDir, { recursive: true })
  try {
    for (const repo of [workspace, nested]) {
      git(["init"], repo)
      git(["config", "user.email", "test@example.invalid"], repo)
      git(["config", "user.name", "test"], repo)
      git(["config", "commit.gpgsign", "false"], repo)
    }

    writeFileSync(path.join(nested, "src", "a.ts"), "export const a = 1\n")
    git(["add", "."], nested)
    git(["commit", "-m", "nested source"], nested, "2026-01-01T00:00:00Z")

    writeFileSync(
      path.join(wikiDir, "nested.md"),
      pageFile({ title: "Nested", refs: ["nested/src/a.ts"], reviewed: "2025-01-01" }),
    )

    const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
    const result = await computeStaleness(graph, workspace, {
      nowMs: Date.parse("2026-02-01T00:00:00Z"),
    })
    assert.equal(result.pages[0]?.state, "stale")
    assert.equal(result.pages[0]?.refs[0]?.state, "changed")
  } finally {
    rmSync(base, { recursive: true, force: true })
  }
})

test("directory sourceRefs follow commits under the directory", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-dirref-"))
  const wikiDir = path.join(root, ".opencode", "wiki")
  mkdirSync(path.join(root, "src"), { recursive: true })
  mkdirSync(wikiDir, { recursive: true })
  try {
    git(["init"], root)
    git(["config", "user.email", "test@example.invalid"], root)
    git(["config", "user.name", "test"], root)
    git(["config", "commit.gpgsign", "false"], root)
  } catch {
    rmSync(root, { recursive: true, force: true })
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1\n")
  writeFileSync(
    path.join(wikiDir, "page.md"),
    pageFile({ title: "Directory", refs: [".", "src"], reviewed: "2025-01-01" }),
  )
  git(["add", "."], root)
  git(["commit", "-m", "initial"], root, "2025-05-05T10:00:00Z")
  writeFileSync(path.join(root, "src", "a.ts"), "export const a = 2\n")
  git(["add", "src/a.ts"], root)
  git(["commit", "-m", "change src"], root, "2026-11-15T10:00:00Z")

  const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
  const result = await computeStaleness(graph, root, {
    nowMs: Date.parse("2026-11-17T12:00:00Z"),
  })
  const page = result.pages[0]

  assert.equal(page?.state, "stale")
  assert.deepEqual(
    page?.refs.map((ref) => [ref.ref, ref.state, ref.datedBy]),
    [
      [".", "changed", "git"],
      ["src", "changed", "git"],
    ],
  )
  assert.ok(
    page?.refs.every(
      (ref) => ref.touchedAt && ref.touchedAt >= Date.parse("2026-11-15T00:00:00Z") / 1000,
    ),
  )
})

test("directory refs ignore dirty files older than the review cutoff", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-dirref-cutoff-"))
  const wikiDir = path.join(root, ".opencode", "wiki")
  mkdirSync(path.join(root, "src"), { recursive: true })
  mkdirSync(wikiDir, { recursive: true })
  try {
    git(["init"], root)
    git(["config", "user.email", "test@example.invalid"], root)
    git(["config", "user.name", "test"], root)
    git(["config", "commit.gpgsign", "false"], root)
  } catch {
    rmSync(root, { recursive: true, force: true })
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(root, { recursive: true, force: true }))

  writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1\n")
  writeFileSync(
    path.join(wikiDir, "page.md"),
    pageFile({ title: "Cutoff", refs: ["src"], reviewed: "2025-01-01" }),
  )
  git(["add", "."], root)
  git(["commit", "-m", "initial"], root, "2024-05-05T10:00:00Z")

  const oldDirty = path.join(root, "src", "old.tmp")
  writeFileSync(oldDirty, "old\n")
  utimesSync(oldDirty, new Date("2024-06-01T00:00:00Z"), new Date("2024-06-01T00:00:00Z"))
  const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
  const before = await computeStaleness(graph, root, {
    nowMs: Date.parse("2026-11-17T12:00:00Z"),
  })
  assert.equal(before.pages[0]?.state, "fresh")

  writeFileSync(path.join(root, "src", "new.tmp"), "new\n")
  const after = await computeStaleness(graph, root, {
    nowMs: Date.parse("2026-11-17T12:00:00Z"),
  })
  assert.equal(after.pages[0]?.state, "stale")
  assert.equal(after.pages[0]?.refs[0]?.state, "dirty")
})

test("dirty detection handles non-ASCII paths", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-unicoderef-"))
  const wikiDir = path.join(root, ".opencode", "wiki")
  mkdirSync(wikiDir, { recursive: true })
  try {
    git(["init"], root)
    git(["config", "user.email", "test@example.invalid"], root)
    git(["config", "user.name", "test"], root)
    git(["config", "commit.gpgsign", "false"], root)
  } catch {
    rmSync(root, { recursive: true, force: true })
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const source = path.join(root, "café.ts")
  writeFileSync(source, "export const a = 1\n")
  writeFileSync(
    path.join(wikiDir, "page.md"),
    pageFile({ title: "Unicode", refs: ["café.ts", "naïve.ts"], reviewed: "2025-01-01" }),
  )
  git(["add", "."], root)
  git(["commit", "-m", "initial"], root, "2024-05-05T10:00:00Z")
  writeFileSync(source, "export const a = 2\n")
  // Untracked non-ASCII paths exercise `ls-files` separately from `diff-index`.
  writeFileSync(path.join(root, "naïve.ts"), "export const b = 1\n")

  const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
  const result = await computeStaleness(graph, root, {
    nowMs: Date.parse("2026-11-17T12:00:00Z"),
  })
  const page = result.pages[0]

  assert.equal(page?.state, "stale")
  assert.deepEqual(
    page?.refs.map((ref) => [ref.ref, ref.state]),
    [
      ["café.ts", "dirty"],
      ["naïve.ts", "dirty"],
    ],
  )
})

test("staleness compares sourceRefs with git history and the working tree", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const graph = buildWikiGraph(fixture.wikiDir, { maxPages: 100 })
  const result = await computeStaleness(graph, fixture.root, {
    nowMs: Date.parse("2026-11-17T12:00:00Z"),
  })
  const byId = new Map(result.pages.map((page) => [page.id, page]))

  assert.equal(byId.get("entities/stale")?.state, "stale")
  assert.equal(byId.get("entities/stale")?.refs[0]?.state, "changed")

  // Day-granular: a review on the commit day counts as reviewed.
  assert.equal(byId.get("entities/fresh")?.state, "fresh")
  assert.equal(byId.get("entities/dirty")?.state, "stale")
  assert.equal(byId.get("entities/dirty")?.refs[0]?.state, "dirty")
  assert.ok(
    formatPageStaleness(byId.get("entities/dirty")!).some((line) =>
      line.includes("(uncommitted change)"),
    ),
  )
  assert.equal(byId.get("entities/quiet-dirty")?.state, "fresh")
  assert.equal(byId.get("entities/untracked")?.state, "stale")
  assert.equal(byId.get("entities/untracked")?.refs[0]?.state, "dirty")
  assert.equal(byId.get("entities/gone")?.state, "missing-refs")
  assert.equal(byId.get("entities/low")?.state, "fresh")
  assert.equal(byId.get("entities/low")?.refs[0]?.state, "low-signal")
  assert.equal(byId.get("entities/nested-readme")?.state, "stale")
  assert.equal(byId.get("entities/nested-readme")?.refs[0]?.state, "changed")
  assert.equal(byId.get("entities/url")?.refs[0]?.state, "unchecked")
  assert.equal(byId.get("entities/noreview")?.state, "unknown")

  const counts = stalenessCounts(result)
  assert.equal(counts.stale, 4)
  assert.equal(counts["missing-refs"], 1)
  assert.equal(counts.unknown, 1)

  const report = await lintWiki(fixture.wikiDir, fixture.root, { maxPages: 100, maxCommits: 500 })
  assert.equal(report.exists, true)
  assert.equal(report.pageCount, 12)
  assert.equal(report.contentPages, 10)
  assert.deepEqual(
    report.staleness.pages
      .filter((page) => page.state === "stale")
      .map((page) => page.id),
    ["entities/dirty", "entities/nested-readme", "entities/stale", "entities/untracked"],
  )
  assert.ok(report.findingCount >= 3)
})

test("refs outside git compare file mtime to lastReviewed", async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-mtime-"))
  const canonical = path.join(base, "canonical")
  const sibling = path.join(base, "opencode-lib")
  const wikiDir = path.join(canonical, ".opencode", "wiki")
  mkdirSync(wikiDir, { recursive: true })
  mkdirSync(sibling, { recursive: true })

  const changed = path.join(sibling, "changed.ts")
  const fresh = path.join(sibling, "fresh.ts")
  writeFileSync(changed, "export const a = 1\n")
  writeFileSync(fresh, "export const b = 1\n")
  utimesSync(changed, new Date("2021-01-01T00:00:00Z"), new Date("2021-01-01T00:00:00Z"))
  utimesSync(fresh, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"))

  writeFileSync(
    path.join(wikiDir, "changed.md"),
    pageFile({ title: "Changed", refs: ["lib:changed.ts"], reviewed: "2020-06-01" }),
  )
  writeFileSync(
    path.join(wikiDir, "fresh.md"),
    pageFile({ title: "Fresh", refs: ["lib:fresh.ts"], reviewed: "2020-06-01" }),
  )
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
  const result = await computeStaleness(graph, canonical, { canonical })
  const byId = new Map(result.pages.map((page) => [page.id, page]))

  assert.equal(byId.get("changed")?.state, "stale")
  assert.equal(byId.get("changed")?.refs[0]?.state, "changed")
  assert.equal(byId.get("fresh")?.state, "fresh")
  assert.ok(result.notes.some((note) => /outside git.*mtime/.test(note)))
})

test("unknown logical roots report unresolved instead of missing", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-unresolved-"))
  const wikiDir = path.join(root, ".opencode", "wiki")
  mkdirSync(wikiDir, { recursive: true })
  writeFileSync(
    path.join(wikiDir, "page.md"),
    pageFile({ title: "Unresolved", refs: ["nowhere:src/a.ts"], reviewed: "2026-01-01" }),
  )
  t.after(() => rmSync(root, { recursive: true, force: true }))

  const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
  const result = await computeStaleness(graph, root, { canonical: root })
  const page = result.pages[0]

  assert.equal(page?.state, "unresolved-refs")
  assert.equal(page?.refs[0]?.state, "unresolved")
  assert.equal(page?.refs[0]?.portable, true)
  assert.equal(stalenessCounts(result)["missing-refs"], 0)
  assert.equal(stalenessCounts(result)["unresolved-refs"], 1)
})

test("git history failure marks refs unverified instead of fresh", async (t) => {
  const root = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-unverified-"))
  const wikiDir = path.join(root, ".opencode", "wiki")
  mkdirSync(path.join(root, "src"), { recursive: true })
  mkdirSync(wikiDir, { recursive: true })
  try {
    git(["init"], root)
    git(["config", "user.email", "test@example.invalid"], root)
    git(["config", "user.name", "test"], root)
    git(["config", "commit.gpgsign", "false"], root)
  } catch {
    rmSync(root, { recursive: true, force: true })
    t.skip("git unavailable")
    return
  }

  // A repo with no commits: rev-parse --show-toplevel works, git log fails.
  writeFileSync(path.join(root, "src", "a.ts"), "export const a = 1\n")
  writeFileSync(
    path.join(wikiDir, "page.md"),
    pageFile({ title: "Page", refs: ["src/a.ts"], reviewed: "2025-01-01" }),
  )

  const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
  const result = await computeStaleness(graph, root, {
    nowMs: Date.parse("2026-11-17T12:00:00Z"),
  })
  const page = result.pages[0]

  assert.equal(page?.state, "unverified-refs")
  assert.equal(page?.refs[0]?.state, "unverified")
  assert.equal(result.git.failed, 1)
  assert.equal(result.git.repos[0]?.failed, true)
  assert.ok(result.notes.some((note) => /marked unverified/.test(note)))
})

test("a second staleness pass reuses the bounded commit walk", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const graph = buildWikiGraph(fixture.wikiDir, { maxPages: 100 })
  const first = await computeStaleness(graph, fixture.root, {
    nowMs: Date.parse("2026-11-17T12:00:00Z"),
  })
  const second = await computeStaleness(graph, fixture.root, {
    nowMs: Date.parse("2026-11-17T12:00:00Z"),
  })

  assert.equal(first.git.cached, 0)
  assert.ok(second.git.cached >= 1)
  assert.deepEqual(
    second.pages.map((page) => [page.id, page.state]),
    first.pages.map((page) => [page.id, page.state]),
  )
})

test("a durable history cache survives an in-memory cache clear", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const storage = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)

  const first = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })
  assert.equal(first.ok, true)
  assert.equal(first.cached, false)
  assert.ok(storage.values.size >= 2)

  clearGitCache()
  const second = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })
  assert.equal(second.ok, true)
  assert.equal(second.cached, true)
  assert.equal(second.commitCount, first.commitCount)
  assert.deepEqual([...second.timestamps], [...first.timestamps])
})

test("a durable history cache ignores an expired entry", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const storage = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)
  const first = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })
  assert.equal(first.cached, false)

  const key = gitWalkCacheKey(fixture.root)
  const entry = storage.values.get(key) as GitWalkCacheEntry
  storage.values.set(key, { ...entry, at: Date.now() - 13 * 60 * 60_000 })
  clearGitCache()
  const second = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })

  assert.equal(second.cached, false)
  assert.equal(second.ok, true)
})

test("a HEAD-matched durable history cache survives the old 10-minute window", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const storage = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)
  const first = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })
  assert.equal(first.cached, false)

  const key = gitWalkCacheKey(fixture.root)
  const entry = storage.values.get(key) as GitWalkCacheEntry
  storage.values.set(key, { ...entry, at: Date.now() - 30 * 60_000 })
  clearGitCache()
  const second = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })

  assert.equal(second.cached, true)
  assert.equal(second.ok, true)
  assert.equal(second.commitCount, first.commitCount)
})

test("a durable history cache ignores malformed storage", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const storage = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)
  storage.values.set(gitWalkCacheKey(fixture.root), {
    version: GIT_WALK_CACHE_VERSION,
    head: "HEAD",
    timestamps: [["src/stale.ts", "not-a-number"]],
  })

  const result = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })
  assert.equal(result.ok, true)
  assert.equal(result.cached, false)
  assert.equal(storage.values.has(gitWalkCacheKey(fixture.root)), true)
})

test("a new commit invalidates the durable history cache", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const storage = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)
  const first = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })
  assert.equal(first.cached, false)

  writeFileSync(path.join(fixture.root, "src", "newer.ts"), "export const n = 1\n")
  git(["add", "src/newer.ts"], fixture.root)
  git(["commit", "-m", "newer"], fixture.root, "2026-12-01T10:00:00Z")
  clearGitCache()
  const second = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })

  assert.equal(second.ok, true)
  assert.equal(second.cached, false)
  assert.equal(second.timestamps.has("src/newer.ts"), true)
})

test("the durable cache index stays bounded", async () => {
  const storage = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)
  const entry = (at: number): GitWalkCacheEntry => ({
    version: GIT_WALK_CACHE_VERSION,
    head: "head",
    sinceIso: "2025-01-01",
    maxCommits: 500,
    at,
    commitCount: 0,
    truncated: false,
    slow: false,
    timestamps: [],
  })

  for (let index = 0; index < 40; index += 1) {
    await cache.set(`git-walk.v1.test-${index}`, entry(Date.now()))
  }

  assert.equal(storage.values.size, 33)
  assert.equal((storage.values.get("git-walk.v1.index") as unknown[]).length, 32)
})

test("a staleness pass reuses the durable walk after a reload", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const storage = memoryStorage()
  const gitCache = createGitWalkCache(storage)
  assert.ok(gitCache)
  const graph = buildWikiGraph(fixture.wikiDir, { maxPages: 100 })
  const nowMs = Date.parse("2026-11-17T12:00:00Z")
  const first = await computeStaleness(graph, fixture.root, { nowMs, gitCache })
  assert.equal(first.git.cached, 0)

  clearGitCache()
  const second = await computeStaleness(graph, fixture.root, { nowMs, gitCache })

  assert.ok(second.git.cached >= 1)
  assert.deepEqual(
    second.pages.map((page) => [page.id, page.state]),
    first.pages.map((page) => [page.id, page.state]),
  )
})

test("lintWiki passes the durable cache to staleness", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))

  const storage = memoryStorage()
  const gitCache = createGitWalkCache(storage)
  assert.ok(gitCache)
  const first = await lintWiki(fixture.wikiDir, fixture.root, { gitCache })
  assert.equal(first.staleness.git.cached, 0)

  clearGitCache()
  const second = await lintWiki(fixture.wikiDir, fixture.root, { gitCache })

  assert.ok(second.staleness.git.cached >= 1)
  assert.equal(second.staleness.git.repos[0]?.cached, true)
})

test("a cached walk from an earlier window covers a later focus window", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))
  clearGitCache()

  const storage = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)
  const wide = await getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache })
  assert.equal(wide.ok, true)
  assert.equal(wide.cached, false)

  const narrow = await getFileTouchTimestamps(fixture.root, "2025-06-01", 500, { cache })
  assert.equal(narrow.ok, true)
  assert.equal(narrow.cached, true)
  assert.equal(narrow.commitCount, wide.commitCount)
  assert.deepEqual([...narrow.timestamps], [...wide.timestamps])

  clearGitCache()
  const durable = await getFileTouchTimestamps(fixture.root, "2025-06-01", 500, { cache })
  assert.equal(durable.ok, true)
  assert.equal(durable.cached, true)
  assert.equal(durable.commitCount, wide.commitCount)
})

test("a stale durable cache keeps the wider walk when a narrower one writes", async () => {
  const storage = memoryStorage()
  const cache = createGitWalkCache(storage)
  assert.ok(cache)
  const entry = (sinceIso: string, maxCommits: number): GitWalkCacheEntry => ({
    version: GIT_WALK_CACHE_VERSION,
    head: "head",
    sinceIso,
    maxCommits,
    at: Date.now(),
    commitCount: 3,
    truncated: false,
    slow: false,
    timestamps: [],
  })
  const key = "git-walk.v1.wider-test"

  await cache.set(key, entry("2025-01-01", 500))
  await cache.set(key, entry("2025-06-01", 500))
  const kept = await cache.get(key)
  assert.equal(kept?.sinceIso, "2025-01-01")

  await cache.set(key, entry("2025-06-01", 100))
  const replaced = await cache.get(key)
  assert.equal(replaced?.sinceIso, "2025-06-01")
  assert.equal(replaced?.maxCommits, 100)
})

test("parallel history walks coalesce into one git invocation", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))
  clearGitCache()

  const base = memoryStorage()
  const writes: string[] = []
  const storage = {
    ...base,
    async set(key: string, value: unknown): Promise<void> {
      writes.push(key)
      await base.set(key, value)
    },
  }
  const cache = createGitWalkCache(storage)
  assert.ok(cache)

  const [first, second] = await Promise.all([
    getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache }),
    getFileTouchTimestamps(fixture.root, "2025-01-01", 500, { cache }),
  ])
  assert.equal(first.ok, true)
  assert.equal(second.ok, true)
  assert.deepEqual([...first.timestamps], [...second.timestamps])
  assert.equal([first, second].filter((result) => result.cached).length, 1)
  assert.equal(writes.filter((key) => key === gitWalkCacheKey(fixture.root)).length, 1)
})

test("sequential focused lints with different review windows reuse the walk", async (t) => {
  const fixture = makeRepo()
  if (!fixture) {
    t.skip("git unavailable")
    return
  }
  t.after(() => rmSync(fixture.root, { recursive: true, force: true }))
  clearGitCache()

  const older = await lintWiki(fixture.wikiDir, fixture.root, { page: "entities/fresh" })
  assert.equal(older.staleness.git.cached, 0)
  const newer = await lintWiki(fixture.wikiDir, fixture.root, { page: "entities/stale" })
  assert.ok(newer.staleness.git.cached >= 1)
  assert.equal(newer.staleness.git.repos[0]?.cached, true)

  clearGitCache()
  const narrowFirst = await lintWiki(fixture.wikiDir, fixture.root, { page: "entities/stale" })
  assert.equal(narrowFirst.staleness.git.cached, 0)
  const wideSecond = await lintWiki(fixture.wikiDir, fixture.root, { page: "entities/fresh" })
  assert.equal(wideSecond.staleness.git.cached, 0)
  const narrowAgain = await lintWiki(fixture.wikiDir, fixture.root, { page: "entities/stale" })
  assert.ok(narrowAgain.staleness.git.cached >= 1)
})

test("explicit sourceRoots resolve logical refs outside discovery", async (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-roots-"))
  const canonical = path.join(base, "canonical")
  const lib = path.join(base, "somewhere", "lib")
  const wikiDir = path.join(canonical, ".opencode", "wiki")
  mkdirSync(wikiDir, { recursive: true })
  mkdirSync(lib, { recursive: true })
  const source = path.join(lib, "a.ts")
  writeFileSync(source, "export const a = 1\n")
  utimesSync(source, new Date("2020-01-01T00:00:00Z"), new Date("2020-01-01T00:00:00Z"))
  writeFileSync(
    path.join(wikiDir, "page.md"),
    pageFile({ title: "Explicit", refs: ["lib:a.ts"], reviewed: "2020-06-01" }),
  )
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const graph = buildWikiGraph(wikiDir, { maxPages: 20 })
  const result = await computeStaleness(graph, canonical, {
    canonical,
    sourceRoots: { lib },
  })
  const ref = result.pages[0]?.refs[0]

  assert.equal(ref?.state, "fresh")
  assert.equal(ref?.root, "lib")
  assert.equal(result.pages[0]?.state, "fresh")
})
