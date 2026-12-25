/**
 * Wiki protocol text injected into the model context, plus the instructions a
 * `/wiki` command submits. Kept separate from tool wiring so the wording can
 * be tested and overridden without touching host integration.
 */
import type { WikiLintReport } from "./lint.js"
import { formatLintReport } from "./lint.js"
import type { WikiStatusReport } from "./status.js"
import { formatWikiStatus } from "./status.js"

/** Which `/wiki` action a prompt asks for. */
export type WikiAction = "status" | "lint" | "review" | "seed" | "find" | "context" | "help" | "sync"

/** Resolve a `/wiki` argument to an action. Unknown or empty means status. */
export function parseWikiAction(text: string): WikiAction {
  const trimmed = text.trim()
  const withoutCommand = trimmed.replace(/^\/wiki\b/i, "").trim()
  const word = withoutCommand.split(/\s+/)[0]?.toLowerCase()
  if (
    word === "lint" ||
    word === "review" ||
    word === "seed" ||
    word === "find" ||
    word === "context" ||
    word === "help" ||
    word === "sync"
  ) {
    return word
  }
  return "status"
}

/** Extract the query/topic after `/wiki find|context|help`. */
export function parseWikiQueryArgument(text: string): string | undefined {
  const withoutCommand = text.trim().replace(/^\/wiki\b/i, "").trim()
  const parts = withoutCommand.split(/\s+/).filter(Boolean)
  if (parts.length < 2) return undefined
  return parts.slice(1).join(" ").replace(/^["']|["']$/g, "")
}

/** Extract the page argument from `/wiki review <page>` (or `review <page>`). */
export function parseWikiPageArgument(text: string): string | undefined {
  const withoutCommand = text.trim().replace(/^\/wiki\b/i, "").trim()
  const parts = withoutCommand.split(/\s+/).filter(Boolean)
  if (parts.length < 2) return undefined
  return parts[1]?.replace(/^["']|["']$/g, "")
}

/**
 * How wiki writes are governed in the current checkout:
 * - `writer` / `reader` describe an explicit policy.
 * - `isolated` runs in a session worktree, where there is no `writer` tool.
 * - `shared` is the neutral canonical-checkout policy: another plugin may or
 *   may not be guarding writes, so the model checks before editing.
 * - `external` is a wiki outside the checkout. It is shared across worktrees,
 *   so checkout isolation and worktree commits do not apply to it.
 */
export type WikiRole = "writer" | "reader" | "isolated" | "shared" | "external"

type WriteMode = "edit" | "read" | "conditional"

function writeMode(role: WikiRole): WriteMode {
  if (role === "writer" || role === "isolated" || role === "external") return "edit"
  if (role === "reader") return "read"
  return "conditional"
}

/** Inputs that shape the injected system prompt. */
export interface WikiPromptInput {
  /** Wiki root as configured, relative to the workspace when possible. */
  displayDir: string
  /** Whether `wiki_status`, `wiki_graph`, and `wiki_lint` are registered. */
  tools: boolean
  /** Write policy for this checkout. */
  role: WikiRole
  /** Logical root names known to the resolver (`workspace`, `canonical`, explicit). */
  roots?: readonly string[]
  /** Optional replacement protocol from plugin options. */
  custom?: string
  /** False when the wiki directory does not exist yet; injects a compact notice. */
  wikiExists?: boolean
  /** `minimal` is the agent loop, `compact` trims detail, `full` has seed/lint guidance. */
  protocol?: "full" | "compact" | "minimal"
}

const ACCESS_RULES = (role: WikiRole): string => {
  if (role === "writer") {
    return [
      "## writer access",
      "",
      "This session is the **writer** for this checkout, so you may create, update, and delete wiki records.",
      "Every record is a self-contained markdown file; never hand-edit legacy `index.md` or `log.md` (the catalog is derived and log entries are separate files).",
    ].join("\n")
  }
  if (role === "external") {
    return [
      "## shared external wiki",
      "",
      "This wiki is **outside the current checkout** and is shared by every session and worktree on this machine. This session is **not isolated** for wiki writes, even when it runs in a Git worktree.",
      "There is no one-writer lock for the external directory. If a `writer` tool is available, call it with `action: \"status\"` before editing and claim it when you are not the writer; that lock covers canonical sessions only and does not coordinate other worktrees.",
      "In a worktree there is no `writer` tool. Edit only when the user asked for wiki changes, re-read a record immediately before changing it, keep edits small, and never run `git` to commit the external wiki.",
      "If another session may be editing the same records, report durable findings instead of overwriting its work.",
      "Records are self-contained markdown files; never hand-edit legacy `index.md` or `log.md` (the catalog is derived and log entries are separate files).",
    ].join("\n")
  }
  if (role === "isolated") {
    return [
      "## worktree access",
      "",
      "This session runs in an **isolated Git worktree**. Create, update, and delete records here and commit them like any change. There is no one-writer lock and no `writer` tool in a worktree.",
      "Records and per-entry logs are self-contained files; never edit legacy `index.md` or `log.md`.",
    ].join("\n")
  }
  if (role === "shared") {
    return [
      "## shared-checkout access",
      "",
      "This plugin does not know whether another plugin is guarding writes in this checkout.",
      "If a `writer` tool is available, call it with `action: \"status\"` before editing. When this session is not the writer, call `action: \"claim\"` first if the user asked you to maintain the wiki.",
      "If no `writer` tool is available, there is no one-writer lock here; you may edit the wiki directly.",
      "Access is enforced by the tool guard, not by this plugin.",
    ].join("\n")
  }
  return [
    "## read-only access",
    "",
    "This session is **read-only** for this checkout. You may read the wiki and call the read-only wiki tools, but you must not create, update, or delete wiki records or run mutating commands.",
    "If the user explicitly asks this session to maintain the wiki, call the `writer` tool with `action: \"claim\"` first, then proceed.",
  ].join("\n")
}

/**
 * Build the built-in wiki protocol. The configured directory is substituted
 * everywhere; nothing assumes `.opencode/wiki`.
 */
function builtinProtocol(input: WikiPromptInput): string {
  const dir = input.displayDir
  const mode = writeMode(input.role)
  const tools = input.tools
    ? "Use `wiki_context` for a task brief, `wiki_search` for a focused lookup (query, paths, tags, or kind), `wiki_ingest` to create/update a typed record, `wiki_delete` to remove obsolete records, `wiki_log` for history, `wiki_help` for detail, `wiki_status` for layout, `wiki_graph` for links, and `wiki_lint` for the deterministic health report (including git staleness). Never grep the wiki for `[[links]]`."
    : "Wiki tools are disabled for this plugin instance. Read the wiki files directly and report what you find."

  const ownsLayer =
    input.role === "external"
      ? "This layer is shared across checkouts; edit it carefully and never assume it is private."
      : mode === "edit"
        ? "You own this layer."
        : mode === "read"
          ? "The writer owns this layer; you read it."
          : "You may edit this layer only when this session holds the writer role."

  const fileBack =
    input.role === "external"
      ? "5. If the answer produced valuable analysis, re-read the target record first because another session may have changed it, then share it back as a typed record."
      : mode === "edit"
        ? "5. If the answer produced valuable analysis, share it back as a typed record."
        : mode === "read"
          ? "5. If the answer produced valuable analysis, report it so the writer can share it as a typed record."
          : "5. If the answer produced valuable analysis, share it back as a typed record when this session holds the writer role; otherwise report it so the writer can."

  const lintFix =
    input.role === "external"
      ? "Fix what you can, record a summary with `wiki_log`, and re-lint. Re-read a record immediately before editing it because the external wiki is shared."
      : mode === "edit"
        ? "Fix what you can, record a summary with `wiki_log`, and re-lint."
        : mode === "read"
          ? "Report the findings without editing the wiki."
          : "If this session holds the writer role, fix what you can, record a summary with `wiki_log`, and re-lint; otherwise report the findings without editing."

  const principle =
    input.role === "external"
      ? "- You write and maintain the wiki, but it is shared across checkouts: re-read before editing and keep changes small."
      : mode === "edit"
        ? "- You write and maintain all wiki records; never ask the user to write them."
        : mode === "read"
          ? "- The writer maintains all wiki records; report durable findings instead of editing."
          : "- When this session holds the writer role, you write and maintain the wiki; otherwise report durable findings instead of editing."

  return [
    "## Project wiki",
    "",
    `This checkout keeps a persistent, interlinked team knowledge base at \`${dir}\`. Treat it as durable memory: after each job, capture what teammates should reuse as focused typed records.`,
    "",
    "### Three layers",
    "",
    "- **Raw sources**: code, docs, READMEs. These are immutable; read them directly with the available read and search tools.",
    `- **Wiki**: self-contained markdown records under \`${dir}\`. ${ownsLayer}`,
    "- **Schema**: this protocol.",
    "",
    "### Layout",
    "",
    `- Each record is one markdown file under \`${dir}/\`: \`concepts/\` (facts, decisions, gotchas), \`entities/\` (modules, services, components), \`skills/\` (runbooks and procedures), \`instructions/\` (rules and constraints), and \`sources/\` (external articles, specs, discussions).`,
    "- **Derived catalog**: every record carries its own `kind` and `summary`; search, briefs, and status derive the catalog from record frontmatter. Legacy `index.md` is read-only and never rewritten.",
    "- **Immutable history**: every log entry is a separate file under `log/` (one per write/job). Legacy `log.md` is read-only and never rewritten, so branches merge without index/log conflicts.",
    "",
    "### Record frontmatter",
    "",
    "Every content record starts with:",
    "",
    "```",
    "---",
    "title: <record title>",
    "kind: knowledge | skill | instruction",
    "summary: <one-line catalog summary>",
    "tags: [relevant tags]",
    "sourceRefs: [file paths or URLs this record synthesizes]",
    "lastReviewed: YYYY-MM-DD",
    "---",
    "```",
    "",
    "Kinds: **knowledge** = what we know (facts, decisions, invariants, gotchas); **skill** = how to do it (repeatable procedures, runbooks); **instruction** = what to do or avoid (rules, constraints, checklists).",
    "",
    "`sourceRefs` are checked against git: when a referenced file changes after `lastReviewed`, the record is reported as stale.",
    "",
    "`sourceRefs` are portable: write `<root>:<path>`, never an absolute path. `workspace` is this checkout, `canonical` is the canonical checkout, and a package directory beside the canonical checkout also resolves by name (an `opencode-` prefix is optional).",
    rootLine(input.roots),
    "",
    "### Operations",
    "",
    "**Share after a job (create / update / delete records)**",
    "1. Read the source (code, doc, or external article) and decide what teammates should reuse after this job.",
    "2. Classify it: `knowledge`, `skill`, or `instruction`.",
    "3. Create or update the record with `wiki_ingest`: pass `kind`, `title`, `summary`, portable `sourceRefs`, and a concise body. Use `mode: \"update\"` to preserve omitted fields and `expectedRev` when editing a record you did not just read.",
    "4. Link related records with `[[id]]` cross-references or `linkFrom`; link records instead of duplicating them.",
    "5. Delete obsolete records with `wiki_delete` (`expectedRev`, optional `dryRun`) rather than leaving contradictions behind.",
    "6. Never edit `index.md` or `log.md`; the tools write each log entry as its own file under `log/`.",
    "",
    "**Query** (when the user asks a question or before a non-trivial edit)",
    "1. Call `wiki_context` with the files you are about to touch and the task (optionally a `kind` filter); read the linked records.",
    "2. Use `wiki_search` for a narrower lookup and `wiki_graph` for links/backlinks.",
    "3. Fall back to general code search when the wiki is insufficient.",
    "4. Cite record ids in the answer where possible.",
    fileBack,
    "",
    "**Lint** (periodically, or when `/wiki lint` is invoked)",
    `${tools ? "Run `wiki_lint` first" : "Check the records manually"}: it computes orphans, stale sourceRefs (git versus lastReviewed), dead refs, unresolved roots, non-portable absolute refs, dangling links, frontmatter issues, record kinds/summaries, and catalog coverage. Then do the judgment checks it cannot: contradictions between records and important concepts lacking a record.`,
    "Rewrite absolute `sourceRefs` as portable `root:path` while fixing.",
    lintFix,
    "",
    "**Seed** (when `/wiki seed` is invoked and this session may edit the wiki)",
    "Generate initial records from existing sources:",
    "1. Read README and top-level docs for the project overview.",
    "2. Inspect the file structure and major modules for entity records.",
    "3. Identify conventions and decisions from code patterns for concept, skill, and instruction records.",
    "4. Create each record with `kind`, `summary`, portable `sourceRefs`, and today's `lastReviewed`; add cross-references.",
    "5. Do not hand-write `index.md` or `log.md`: the catalog derives from record frontmatter and log entries are separate files.",
    "6. Keep records focused: one concept per record, short prose.",
    "",
    "If the wiki does not exist yet, continue normal work unless the user asks to seed it. Do not create empty scaffolding speculatively.",
    "",
    "### Principles",
    "",
    principle,
    "- Share reusable learnings after each job so teammates inherit knowledge, skills, and instructions.",
    "- One concept per record, cross-referenced rather than duplicated; update and delete obsolete records.",
    "- Records and log entries are separate files by design; never batch edits through shared `index.md`/`log.md`.",
    input.role === "external"
      ? `- The wiki is outside this checkout at \`${dir}\`; it is not versioned with the repository, so keep edits deliberate and reviewable.`
      : `- The wiki is git-trackable under \`${dir}\`; every edit is a diff.`,
    "",
    "### Tools",
    "",
    tools,
  ].join("\n")
}

/** Render the reserved and explicitly configured logical roots. */
function rootLine(roots: readonly string[] | undefined): string {
  const reserved = ["workspace", "canonical"]
  const extra = (roots ?? reserved).filter((root) => !reserved.includes(root))
  const line = `Reserved roots: ${reserved.map((root) => `\`${root}\``).join(", ")}`
  return extra.length > 0
    ? `${line}; configured roots: ${extra.map((root) => `\`${root}\``).join(", ")}.`
    : `${line}.`
}

/** A short protocol for a checkout that has not created its wiki yet. */
function missingWikiProtocol(input: WikiPromptInput): string {
  return [
    "## Project wiki",
    "",
    `No project wiki exists at \`${input.displayDir}\` for this checkout. Continue normal work.`,
    "Do not create empty scaffolding or seed pages speculatively; only do so when the user asks (`/wiki seed`).",
    "When you learn something durable, offer to seed the wiki instead of silently starting one.",
    "",
    "If the user asks about wiki state, `wiki_status` reports that the directory is missing; `wiki_graph` and `wiki_lint` have nothing to scan.",
    "",
    rootLine(input.roots),
  ].join("\n")
}

/** A shorter protocol for readers and low-context sessions. */
function compactProtocol(input: WikiPromptInput): string {
  const dir = input.displayDir
  const tools = input.tools
    ? "Use `wiki_context` before a code change, `wiki_search` (query/paths/tags/kind) for a topic, `wiki_ingest` to create/update a typed record, `wiki_delete` for obsolete records, `wiki_log` for history, and `wiki_lint` for git staleness. Never grep the wiki for `[[links]]`."
    : "Wiki tools are disabled; read the files directly."
  const edit =
    input.role === "reader"
      ? "Do not edit the wiki; report findings."
      : input.role === "shared"
        ? "Edit only when this session holds the writer role; otherwise report findings."
        : input.role === "external"
          ? "Re-read before editing; the external wiki is shared and has no writer lock."
          : "You may edit and commit this checkout's wiki."

  return [
    "## Project wiki",
    "",
    `This checkout keeps a persistent, interlinked team wiki at \`${dir}\` (self-contained markdown records). Treat it as durable project memory.`,
    "",
    "### Layout and frontmatter",
    "",
    "- Records live under `concepts/`, `entities/`, `skills/`, `instructions/`, and `sources/`.",
    "- Every record starts with `title`, `kind`, `summary`, `tags`, `sourceRefs`, and `lastReviewed`.",
    "- `kind` is `knowledge` (facts/decisions/invariants/gotchas), `skill` (runbooks/procedures), or `instruction` (rules/constraints).",
    "- `sourceRefs` are portable `root:path` values; never absolute paths.",
    "- The catalog is derived from record frontmatter; never edit legacy `index.md` or `log.md`. Log entries are separate files under `log/`, so branches merge cleanly.",
    rootLine(input.roots),
    "",
    "### Operations",
    "",
    "**Share after a job**: classify the lesson as knowledge/skill/instruction, create or update a record with `wiki_ingest` (`kind`, `title`, `summary`, `sourceRefs`, body), cross-reference related records, and delete obsolete ones with `wiki_delete`.",
    "**Query**: call `wiki_context` with paths and task (optionally `kind`), then `wiki_search`; fall back to code search and cite records.",
    "**Lint**: run `wiki_lint` when asked; fix what this session may edit, then record a summary with `wiki_log`.",
    "**Seed**: only when `/wiki seed` is invoked; build typed records from README/docs; do not hand-write `index.md` or `log.md`.",
    "",
    "### Principles",
    "",
    `- ${edit}`,
    "- One concept per record, cross-referenced rather than duplicated; update or delete stale records.",
    "- Share reusable learnings after each job so teammates inherit knowledge, skills, and instructions.",
    "",
    tools,
  ].join("\n")
}

/**
 * The agent-first card. It names the loop and trusts `wiki_help` for detail.
 * Keep this small: it is injected once per session and cached by the host.
 */
function minimalProtocol(input: WikiPromptInput): string {
  const dir = input.displayDir
  const tools = input.tools
    ? [
        "Before edits, call `wiki_context` with files and task; read linked records. Use `wiki_search` (query/paths/tags/kind), `wiki_log`, `wiki_lint`, `wiki_help`.",
        "After each job, share reusable learnings with `wiki_ingest`: `kind` = knowledge (facts/decisions/gotchas/invariants), skill (runbooks/procedures), or instruction (rules/constraints), plus `summary`, portable `sourceRefs`, concise body. Use `mode:\"update\"`/`append`; remove obsolete records with `wiki_delete`. Skip changelogs/release timelines.",
        "Keep records focused (<12 KB); `index.md`/`log.md` are never rewritten (log entries are separate files), so branches merge without conflicts.",
      ].join(" ")
    : "Wiki tools are disabled; read the wiki files directly."

  return [
    "## Project wiki",
    "",
    `Durable team memory at \`${dir}\` (markdown records).`,
    tools,
    "Never grep `[[links]]`; use `wiki_search`/`wiki_graph`. Portable `<root>:<path>` sourceRefs; one concept per record.",
  ].join("\n")
}

/** Build the full system prompt, including the role-specific access rules. */
export function buildWikiSystemPrompt(input: WikiPromptInput): string {
  const custom = input.custom?.trim()
  if (custom) return `${custom}\n\n${ACCESS_RULES(input.role)}`
  const protocol =
    input.wikiExists === false
      ? missingWikiProtocol(input)
      : input.protocol === "minimal"
        ? minimalProtocol(input)
        : input.protocol === "compact"
          ? compactProtocol(input)
          : builtinProtocol(input)
  return `${protocol}\n\n${ACCESS_RULES(input.role)}`
}

/** Inputs for the text a `/wiki` command submits. */
export interface WikiCommandInput extends WikiPromptInput {
  action: WikiAction
  status?: WikiStatusReport
  lint?: WikiLintReport
  /** Pre-rendered lint report, when the command computed one. */
  lintText?: string
  /** Page argument for `/wiki review`. */
  page?: string
  /** Focused lint result for `/wiki review`. */
  review?: WikiLintReport
  /** Pre-rendered focused report for `/wiki review`. */
  reviewText?: string
  /** Query for `/wiki find` or `/wiki context`. */
  query?: string
  /** Pre-rendered search results for `/wiki find`. */
  searchText?: string
  /** Pre-rendered brief for `/wiki context`. */
  briefText?: string
  /** Pre-rendered help for `/wiki help`. */
  helpText?: string
  /** Pre-rendered worktree/canonical comparison for `/wiki sync`. */
  syncText?: string
}

/** Build the instructions submitted for `/wiki`, `/wiki lint`, or `/wiki seed`. */
export function buildWikiCommandInstructions(input: WikiCommandInput): string {
  const dir = input.displayDir
  const mode = writeMode(input.role)
  const canEdit = mode === "edit"
  const role =
    input.role === "writer"
      ? "This session is the writer, so you may edit the wiki."
      : input.role === "external"
        ? "This wiki is an external directory shared by every session and worktree. There is no one-writer lock for it: if a `writer` tool is available, claim it before editing; in a worktree there is none. Edit only when the user asked for wiki changes, re-read before editing, and do not commit the external wiki."
        : input.role === "isolated"
          ? "This session runs in an isolated worktree, so you may edit this checkout's wiki; commit changes in the worktree. The `writer` tool is not available here."
          : input.role === "shared"
            ? "This checkout may have a one-writer guard. If a `writer` tool is available, call it with action \"status\" first; when you are not the writer and the user asked for wiki changes, claim it before editing. If no `writer` tool is available, you may edit directly."
            : "This session is read-only. Do not edit the wiki; if the user explicitly asked for changes, call the `writer` tool with action \"claim\" first."

  if (input.action === "sync") {
    const comparison = input.syncText?.trim()
    const intro = comparison
      ? `Sync the project wiki at \`${dir}\` with the canonical checkout.\n\nComparison: ${comparison}`
      : `Sync the project wiki at \`${dir}\` with the canonical checkout.`
    if (mode === "read") {
      return [
        intro,
        "This session is read-only. Do not edit the wiki or run git commands for it; report the drift to the user and ask the writer to sync.",
        "",
        role,
      ].join("\n")
    }
    if (input.role === "external") {
      return [
        intro,
        "This external wiki is shared across checkouts, so worktree-to-canonical cherry-picks do not apply. Reconcile differences directly only when the user asks, re-read before editing, do not commit the external wiki, then run `wiki_lint`.",
        "",
        role,
      ].join("\n")
    }
    if (input.role === "isolated") {
      return [
        intro,
        "1. Review the diverged and local-only records; keep durable findings current and move dated timelines to separate `log/` entry files.",
        `2. Commit the worktree wiki changes: \`git add ${dir} && git commit -m "docs(wiki): sync from worktree"\`.`,
        "3. In the canonical checkout, merge or cherry-pick that commit; records and per-entry log files merge cleanly because shared `index.md`/`log.md` are not rewritten.",
        "4. Run `wiki_lint` after merging and fix any stale or orphaned records.",
        "",
        role,
      ].join("\n")
    }
    return [
      intro,
      "When this checkout is canonical, commit wiki changes here and pull or cherry-pick wiki commits from worktrees; when running in a worktree, commit the worktree wiki first, then cherry-pick or merge that commit into the canonical checkout.",
      "Record files and per-entry log files are separate, so merges should not conflict on shared catalogs; still review semantic overlap, run `wiki_lint`, and fix any stale or orphaned records.",
      "",
      role,
    ].join("\n")
  }

  if (input.action === "review") {
    const page = input.page?.trim()
    const today = new Date().toISOString().slice(0, 10)
    if (!page) {
      return [
        `Review one wiki page at \`${dir}\`.`,
        "The page argument is missing. Run `/wiki review <page>` with a page id or unique basename (for example `/wiki review entities/config-system`).",
        "",
        role,
      ].join("\n")
    }
    const report =
      input.reviewText ?? (input.review ? formatLintReport(input.review) : undefined)
    const reportBlock = report ? ["", "Focused report:", "", report, ""].join("\n") : ""
    if (mode === "read") {
      return [
        `Review the wiki record \`${page}\` at \`${dir}\` and report the changed sourceRefs to the user. Do not edit the wiki.`,
        reportBlock,
        role,
      ].join("\n")
    }
    return [
      `Review the wiki record \`${page}\` at \`${dir}\`.`,
      "1. Read the record and the sourceRefs listed in the focused report.",
      `2. If it is still accurate, set \`lastReviewed\` to ${today}.`,
      "3. If it is not accurate, update the record first (keep its `kind` and `summary` current), then set `lastReviewed` to the date of the review.",
      "4. Never change `lastReviewed` without actually reviewing the referenced sources.",
      `5. Record the review with \`wiki_log\` (one immutable entry file; never edit \`log.md\`).`,
      reportBlock,
      role,
    ].join("\n")
  }

  if (input.action === "find") {
    const query = input.query?.trim()
    if (!query) {
      return [
        `Find pages in the wiki at \`${dir}\` for a query.`,
        "The query is missing. Run `/wiki find <query>` or `wiki_search`.",
        "",
        role,
      ].join("\n")
    }
    return [
      `Find wiki pages relevant to: ${query}`,
      input.searchText
        ? ["Pre-computed results:", "", input.searchText, ""].join("\n")
        : "Call `wiki_search` with the query and report the best pages and sections.",
      "Use `wiki_context` when you need a task brief rather than a list of hits.",
      "",
      role,
    ].join("\n")
  }

  if (input.action === "context") {
    const query = input.query?.trim()
    if (!query) {
      return [
        `Build a wiki brief for the task at \`${dir}\`.`,
        "The query is missing. Run `/wiki context <task>` or call `wiki_context` with paths and a query.",
        "",
        role,
      ].join("\n")
    }
    return [
      `Build a wiki brief for: ${query}`,
      input.briefText
        ? ["Pre-computed brief:", "", input.briefText, ""].join("\n")
        : "Call `wiki_context` with the task query and the files you expect to touch.",
      "Read the linked pages before relying on them.",
      "",
      role,
    ].join("\n")
  }

  if (input.action === "help") {
    return [
      input.helpText ?? "Call `wiki_help` for the topic you need.",
      "",
      role,
    ].join("\n")
  }

  if (input.action === "status") {
    const status = input.status
      ? formatWikiStatus(input.status, dir)
      : `Inspect the wiki at \`${dir}\` and report its structure and health.`
    return [
      "Report the project wiki status to the user. Do not edit the wiki for a status request.",
      "",
      status,
      "",
      role,
    ].join("\n")
  }

  if (input.action === "lint") {
    const lintText = input.lintText ?? (input.lint ? formatLintReport(input.lint) : undefined)
    const report = lintText ? ["", "Deterministic report:", "", lintText, ""].join("\n") : ""
    if (mode === "read") {
      return [
        `Lint the project wiki at \`${dir}\` and report the findings to the user. Do not edit the wiki.`,
        input.tools
          ? "Run `wiki_lint` first, then do the judgment checks: contradictions between records and important concepts that lack a record."
          : "Inspect the records directly for stale sourceRefs, orphans, dangling links, missing frontmatter, and catalog coverage, then do the judgment checks.",
        report,
        role,
      ].join("\n")
    }
    if (mode === "conditional") {
      return [
        `Lint the project wiki at \`${dir}\`.`,
        input.tools
          ? "Run `wiki_lint` first. If this session holds the writer role, fix the deterministic findings you can, then do the judgment checks: contradictions between records and important concepts that lack a record."
          : "Inspect the records directly for stale sourceRefs, orphans, dangling links, missing frontmatter, and catalog coverage. If this session holds the writer role, fix what you can, then do the judgment checks.",
        "If this session may edit the wiki, append a short summary of findings and fixes to the log with `wiki_log` (`action: \"append\"`; one entry file, never edit `log.md`); otherwise report the findings without editing.",
        report,
        role,
      ].join("\n")
    }
    return [
      `Lint the project wiki at \`${dir}\`.`,
      input.tools
        ? "Run `wiki_lint` first, fix the deterministic findings you can, then do the judgment checks: contradictions between records and important concepts that lack a record."
        : "Inspect the records directly for stale sourceRefs, orphans, dangling links, missing frontmatter, and catalog coverage, then do the judgment checks.",
      "Append a short summary of findings and fixes to the log with `wiki_log` (`action: \"append\"`; one entry file, never edit `log.md`).",
      report,
      role,
    ].join("\n")
  }

  if (mode === "read") {
    return [
      `The user asked to seed the project wiki at \`${dir}\`, but this session cannot edit it.`,
      "Do not create or edit wiki records. If the user explicitly asked for changes, call the `writer` tool with action \"claim\" first, then rerun `/wiki seed`.",
      "",
      role,
    ].join("\n")
  }

  if (mode === "conditional") {
    return [
      `Seed the project wiki at \`${dir}\` from the existing project sources, if this session may edit it.`,
      "If a `writer` tool is available, claim the writer role first when you are not the writer; if no guard is active, proceed.",
      "Read the README and top-level docs for the overview, inspect the file structure for entity records, and identify conventions for concept, skill, and instruction records.",
      "Create typed records with `kind`, `summary`, portable `sourceRefs`, and today's `lastReviewed`; keep one concept per record and add cross-references.",
      "Do not hand-write `index.md` or `log.md`: the catalog derives from record frontmatter and log entries are separate files. If the wiki already exists, extend it rather than overwriting existing knowledge.",
      "",
      role,
    ].join("\n")
  }

  return [
    `Seed the project wiki at \`${dir}\` from the existing project sources.`,
    "Read the README and top-level docs for the overview, inspect the file structure for entity records, and identify conventions for concept, skill, and instruction records.",
    "Create typed records with `kind`, `summary`, portable `sourceRefs`, and today's `lastReviewed`; keep one concept per record and add cross-references.",
    "Do not hand-write `index.md` or `log.md`: the catalog derives from record frontmatter and log entries are separate files. If the wiki already exists, extend it rather than overwriting existing knowledge.",
    "",
    role,
  ].join("\n")
}
