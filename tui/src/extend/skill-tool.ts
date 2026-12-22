import { tool } from "ai"
import { z } from "zod"
import { readSkillFile, skillFiles, type Skill } from "./skill.ts"
import { ToolError, type ToolContext } from "../tools/context.ts"

/**
 * One tool for every skill, so the context window only carries names and one-line
 * descriptions until the model actually asks for a skill's instructions.
 */
export const skillTool = (ctx: ToolContext, skills: Skill[]) =>
  tool({
    description: [
      "Load the full instructions for a skill. Call this before doing the kind of work a skill covers.",
      "A skill may point at supporting files, like `references/x.md`: open those with this tool too, by passing `file`.",
      "Available skills:",
      ...skills.map((skill) => `- ${skill.name}: ${skill.description}`),
    ].join("\n"),
    inputSchema: z.object({
      name: z.string().describe("Name of the skill to load"),
      file: z.string().optional().describe("Supporting file to read instead, relative to the skill's directory"),
    }),
    execute: async ({ name, file }) => {
      const skill = skills.find((entry) => entry.name === name)
      if (!skill) throw new ToolError(`unknown skill "${name}" (available: ${skills.map((s) => s.name).join(", ")})`)

      const title = file ? `read ${file} from skill ${name}` : `load skill ${name}`
      await ctx.gate.check({ tool: "skill", title, detail: skill.description, subject: name })
      if (file) return readSkillFile(skill, file)

      const files = skillFiles(skill)
      if (files.length === 0) return skill.body
      return [
        skill.body,
        "",
        `Files in ${skill.dir} (open one by calling \`skill\` again with \`file\`, not with \`read\`):`,
        ...files.map((entry) => `- ${entry}`),
      ].join("\n")
    },
  })
