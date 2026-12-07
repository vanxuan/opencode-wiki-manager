import { readFileSync } from "node:fs"
import { dirname, join } from "node:path"
import { fileURLToPath } from "node:url"

/**
 * Package version, read once at module load.
 *
 * The package ships `src` next to `package.json`, so this works both from a
 * checkout and from an installed dependency.
 */
function readPluginVersion(): string {
  try {
    const packagePath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json")
    const parsed = JSON.parse(readFileSync(packagePath, "utf8")) as { version?: unknown }
    return typeof parsed.version === "string" ? parsed.version : "unknown"
  } catch {
    return "unknown"
  }
}

export const PLUGIN_VERSION = readPluginVersion()
