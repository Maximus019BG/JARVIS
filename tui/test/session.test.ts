import { describe, expect, test } from "bun:test"
import { utimesSync } from "node:fs"
import { join } from "node:path"
import { appendMessages, createSession, deriveTitle, listSessions, loadSession, openSession } from "../src/agent/session.ts"
import { sessionDir } from "../src/config/paths.ts"

const cwd = `/tmp/jarvis-session-test-${Math.random().toString(36).slice(2)}`

describe("sessions", () => {
  test("round-trip through the JSONL file", () => {
    const session = createSession(cwd)
    appendMessages(session, [
      { role: "user", content: "first line\nsecond line" },
      { role: "assistant", content: "ok" },
    ])
    const loaded = loadSession(session.id)
    expect(loaded.messages).toHaveLength(2)
    expect(loaded.cwd).toBe(cwd)
    expect(loaded.title).toBe("first line")
  })

  test("lists newest first and filters by directory", () => {
    const a = createSession(cwd)
    const b = createSession(cwd)
    createSession(`${cwd}-other`)
    const ids = listSessions(cwd).map((s) => s.id)
    expect(ids).toContain(a.id)
    expect(ids[0]).toBe(b.id)
    expect(listSessions(`${cwd}-other`).map((s) => s.id)).not.toContain(a.id)
  })

  test("sessions whose files share a timestamp still list newest first", () => {
    const dir = `${cwd}-tie`
    const made = Array.from({ length: 20 }, () => createSession(dir).id)
    for (const id of made) utimesSync(join(sessionDir, `${id}.jsonl`), 1, 1)
    expect(listSessions(dir).map((s) => s.id)).toEqual(made.reverse())
  })

  test("--continue reuses the newest session, otherwise a fresh one is made", () => {
    const existing = createSession(cwd)
    expect(openSession(cwd, { resume: true }).id).toBe(existing.id)
    expect(openSession(cwd, {}).id).not.toBe(existing.id)
    expect(openSession(cwd, { id: existing.id }).id).toBe(existing.id)
  })

  test("titles come from the first user message, structured or not", () => {
    expect(deriveTitle([{ role: "assistant", content: "hi" }])).toBe("untitled")
    expect(deriveTitle([{ role: "user", content: [{ type: "text", text: "  do the thing  " }] }])).toBe("do the thing")
    expect(deriveTitle([{ role: "user", content: "x".repeat(100) }])).toHaveLength(72)
  })
})
