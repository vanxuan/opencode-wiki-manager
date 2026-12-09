import assert from "node:assert/strict"
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs"
import * as os from "node:os"
import * as path from "node:path"
import { test } from "node:test"
import { createSourceResolver, parseSourceRef } from "../src/wiki/source-refs.js"

test("parseSourceRef separates roots, URLs, drive letters, and line suffixes", () => {
  assert.equal(parseSourceRef("https://example.com/spec.md").kind, "url")
  assert.equal(parseSourceRef("~/notes.md").kind, "home")
  assert.equal(parseSourceRef("C:\\src\\a.ts").kind, "absolute")
  assert.equal(parseSourceRef("/mnt/c/src/a.ts").kind, "absolute")

  const logical = parseSourceRef("workspace:src/a.ts:12-40")
  assert.equal(logical.kind, "logical")
  assert.equal(logical.root, "workspace")
  assert.equal(logical.rel, "src/a.ts")

  const relative = parseSourceRef("src/a.ts:12")
  assert.equal(relative.kind, "relative")
  assert.equal(relative.rel, "src/a.ts")

  // A dot in the prefix is a file extension, not a logical root name.
  const dotted = parseSourceRef("file.ts:12")
  assert.equal(dotted.kind, "relative")
  assert.equal(dotted.rel, "file.ts")
})

test("resolver maps workspace, canonical, explicit, and discovered roots", (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-refs-"))
  const canonical = path.join(base, "canonical")
  const worktree = path.join(base, "worktree")
  const sibling = path.join(base, "opencode-auto-worktrees")
  const explicitDir = path.join(base, "explicit")
  for (const dir of [canonical, worktree, sibling, explicitDir]) mkdirSync(dir, { recursive: true })
  writeFileSync(path.join(canonical, "config.jsonc"), "{}\n")
  writeFileSync(path.join(worktree, "local.ts"), "export const a = 1\n")
  writeFileSync(path.join(sibling, "src.ts"), "export const b = 1\n")
  writeFileSync(path.join(explicitDir, "x.ts"), "export const c = 1\n")
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const resolver = createSourceResolver({
    workspace: worktree,
    canonical,
    roots: { explicit: explicitDir },
  })

  const workspaceRef = resolver.resolve("workspace:local.ts")
  assert.equal(workspaceRef.absPath, path.join(worktree, "local.ts"))
  assert.equal(workspaceRef.root, "workspace")
  assert.equal(workspaceRef.portable, true)

  const canonicalRef = resolver.resolve("canonical:config.jsonc")
  assert.equal(canonicalRef.absPath, path.join(canonical, "config.jsonc"))

  // Short name discovers the sibling through the `opencode-` convention.
  const discovered = resolver.resolve("auto-worktrees:src.ts")
  assert.equal(discovered.absPath, path.join(sibling, "src.ts"))
  assert.equal(discovered.root, "auto-worktrees")
  assert.equal(discovered.unresolved, undefined)

  // The full directory name resolves too.
  const exact = resolver.resolve("opencode-auto-worktrees:src.ts")
  assert.equal(exact.absPath, path.join(sibling, "src.ts"))

  const explicit = resolver.resolve("explicit:x.ts")
  assert.equal(explicit.absPath, path.join(explicitDir, "x.ts"))

  const unknown = resolver.resolve("nowhere:src.ts")
  assert.equal(unknown.absPath, undefined)
  assert.match(unknown.unresolved ?? "", /no source root named "nowhere"/)
  assert.equal(unknown.portable, true)

  const escape = resolver.resolve("workspace:../outside.ts")
  assert.equal(escape.absPath, undefined)
  assert.equal(escape.portable, false)
  assert.match(escape.unresolved ?? "", /escapes/)

  assert.deepEqual(resolver.knownRoots(), ["canonical", "explicit", "workspace"])
})

test("resolver marks absolute refs non-portable and maps legacy tails", (t) => {
  const base = mkdtempSync(path.join(os.tmpdir(), "wiki-manager-legacy-"))
  const canonical = path.join(base, "canonical")
  const sibling = path.join(base, "opencode-wiki-manager")
  mkdirSync(canonical, { recursive: true })
  mkdirSync(path.join(sibling, "src"), { recursive: true })
  writeFileSync(path.join(canonical, "config.jsonc"), "{}\n")
  writeFileSync(path.join(sibling, "src", "index.ts"), "export const a = 1\n")
  t.after(() => rmSync(base, { recursive: true, force: true }))

  const resolver = createSourceResolver({ workspace: canonical, canonical })

  const local = resolver.resolve(path.join(canonical, "config.jsonc"))
  assert.equal(local.absPath, path.join(canonical, "config.jsonc"))
  assert.equal(local.portable, false)
  assert.equal(local.legacy, undefined)

  for (const legacyRef of [
    "/mnt/c/softs/opencode-wiki-manager/src/index.ts",
    "Q:\\legacy\\opencode-wiki-manager\\src\\index.ts",
  ]) {
    const legacy = resolver.resolve(legacyRef)
    assert.equal(legacy.absPath, path.join(sibling, "src", "index.ts"), legacyRef)
    assert.equal(legacy.portable, false)
    assert.equal(legacy.legacy, true)
  }
})
