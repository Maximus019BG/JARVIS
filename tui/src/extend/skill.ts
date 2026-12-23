import { existsSync, readFileSync, readdirSync } from "node:fs"
import { basename, join, relative, resolve, sep } from "node:path"
import matter from "gray-matter"
import { resourceDirs, within } from "../config/discover.ts"
import { ToolError, clip, realPath } from "../tools/context.ts"

const MAX_FILE = 60_000

export type Skill = {
  name: string
  description: string
  /** The SKILL.md body, without frontmatter. */
  body: string
  /** Directory holding SKILL.md and any supporting files. */
  dir: string
}

export type Skills = { skills: Skill[]; errors: string[] }

/** opencode's rule: 1–64 chars, lowercase alphanumeric with single hyphens. */
const NAME = /^[a-z0-9]+(-[a-z0-9]+)*$/

/**
 * Every `<jarvis dir>/skills/<name>/SKILL.md`. The nearest definition of a name wins,
 * so a project skill can shadow a global one.
 */
export function loadSkills(cwd = process.cwd()): Skills {
  const found = new Map<string, Skill>()
  const errors: string[] = []

  for (const dir of resourceDirs(cwd, "skills")) {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (!entry.isDirectory() || entry.name.startsWith("_") || entry.name.startsWith(".")) continue
      const skillDir = join(dir, entry.name)
      const file = join(skillDir, "SKILL.md")
      if (!existsSync(file)) continue

      const parsed = matter(readFileSync(file, "utf8"))
      const data = parsed.data as { name?: unknown; description?: unknown }
      const name = typeof data.name === "string" ? data.name : entry.name
      if (name.length > 64 || !NAME.test(name)) {
        errors.push(`${file}: name "${name}" must be lowercase alphanumeric with single hyphens, 1-64 chars`)
        continue
      }
      if (name !== entry.name) {
        errors.push(`${file}: name "${name}" must match its directory "${entry.name}"`)
        continue
      }
      if (typeof data.description !== "string" || !data.description.trim()) {
        errors.push(`${file}: frontmatter needs a description`)
        continue
      }
      found.set(name, { name, description: data.description.trim(), body: parsed.content.trim(), dir: skillDir })
    }
  }
  return { skills: [...found.values()].sort((a, b) => a.name.localeCompare(b.name)), errors }
}

/** Supporting files next to SKILL.md, so the model knows what it can read. */
export function skillFiles(skill: Skill, limit = 40): string[] {
  const files: string[] = []
  const walk = (dir: string) => {
    for (const entry of readdirSync(dir, { withFileTypes: true })) {
      if (files.length >= limit || entry.name.startsWith(".")) continue
      const path = join(dir, entry.name)
      if (entry.isDirectory()) walk(path)
      else if (basename(path) !== "SKILL.md") files.push(relative(skill.dir, path))
    }
  }
  walk(skill.dir)
  return files.sort()
}

/**
 * One supporting file, read-only. Global skills live next to the secrets in the config
 * directory, so the path is compared after resolving symlinks and must stay under the
 * skill's own directory. Hidden files (a script's `.env`) are refused, as `skillFiles`
 * never lists them.
 */
export async function readSkillFile(skill: Skill, path: string): Promise<string> {
  const root = realPath(skill.dir)
  const target = realPath(resolve(skill.dir, path))
  if (!within(root, target) || relative(root, target).split(sep).some((part) => part.startsWith("."))) {
    throw new ToolError(`not a file of skill "${skill.name}": ${path}`)
  }
  const file = Bun.file(target)
  if (!(await file.exists())) throw new ToolError(`file not found in skill "${skill.name}": ${path}`)
  // ponytail: no paging, the tail of a file over 60k is unreachable; add offset/limit like `read` if one ships.
  return clip(await file.text(), MAX_FILE)
}
