import { loadAgents } from "../agent/agent-def.ts"
import { configFiles, type Config } from "../config/config.ts"
import { trustNotice } from "../config/discover.ts"
import { listThemes } from "../config/theme.ts"
import { loadCommands } from "../extend/command.ts"
import { loadExtensions } from "../extend/extensions.ts"

/** `jarvis config` and `/config`: which files loaded, and what they added. Warnings ride along. */
export async function configReport(config: Config, cwd: string): Promise<{ text: string; errors: string[] }> {
  const files = configFiles(cwd)
  const extensions = await loadExtensions(config, cwd)
  const notice = trustNotice(cwd)
  const text = [
    files.length ? `config files:\n${files.map((f) => `  ${f}`).join("\n")}` : "no config files found",
    ...(notice ? [notice] : []),
    "",
    `agents:   ${Object.keys(loadAgents(config, cwd)).join(", ")}`,
    `commands: ${loadCommands(cwd).map((c) => `/${c.name}`).join(" ")}`,
    `tools:    ${Object.keys(extensions.tools).join(", ") || "none"}`,
    `skills:   ${extensions.skills.map((s) => s.name).join(", ") || "none"}`,
    `plugins:  ${extensions.plugins.hooks.length}`,
    `themes:   ${listThemes(cwd).join(", ")}`,
  ].join("\n")
  return { text, errors: extensions.errors }
}
