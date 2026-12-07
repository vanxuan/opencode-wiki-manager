/** `wiki_help`: on-demand protocol and workflow guidance. */
import type { ToolInfo } from "../context.js"
import { buildWikiHelp, type WikiHelpTopic } from "../wiki/help.js"
import { inputRecord, stringValue, type WikiToolsConfig } from "./common.js"

export const WIKI_HELP_TOOL = "wiki_help"

const TOPICS: readonly WikiHelpTopic[] = ["overview", "protocol", "search", "ingest", "health", "roles", "worktree"]

export function helpTool(config: WikiToolsConfig): ToolInfo {
  const tool: ToolInfo = {
    name: WIKI_HELP_TOOL,
    description:
      "Return wiki workflow guidance on demand. Use `protocol` for the full wiki protocol, " +
      "`search`/`ingest` for tool fields, `health` for lint/status, `roles` for shared/isolated/reader behavior, " +
      "or `worktree` for local-versus-canonical drift.",
    input: {
      type: "object",
      properties: {
        topic: {
          type: "string",
          enum: [...TOPICS],
          description: "Help topic (default overview).",
        },
      },
      additionalProperties: false,
    },
    async execute(input) {
      const topicValue = stringValue(inputRecord(input).topic) as WikiHelpTopic | undefined
      const topic = topicValue && TOPICS.includes(topicValue) ? topicValue : "overview"
      const text = buildWikiHelp(topic, {
        displayDir: config.displayDir,
        role: config.role ?? "isolated",
        tools: true,
        roots: [],
        protocol: "full",
      })
      return {
        content: text,
        metadata: { topic, chars: text.length },
      }
    },
  }
  return tool
}
